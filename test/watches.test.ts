import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { agentLog } from "../src/actions/agentLog.js";
import { agentPrompt } from "../src/actions/schedule.js";
import {
  addWatch,
  checkWatch,
  listWatches,
  stopWatch,
  tellWatches,
} from "../src/actions/watches.js";
import { connect } from "../src/db/client.js";
import { appUser } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";

const owner = connect(inject("databaseUrl"));
const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });
const today = () => new Date().toISOString().slice(0, 10);

// Users of their own: audit events can't be deleted.
async function newUser(name: string) {
  const [u] = await owner.db
    .insert(appUser)
    .values({ displayName: name })
    .returning({ id: appUser.id });
  if (!u) throw new Error("no user");
  await activatePolicy(owner.db, u.id, policy);
  return {
    id: u.id,
    agentDb: connectAgent(inject("databaseUrl"), u.id),
    proposer: connectProposer(inject("databaseUrl"), u.id),
  };
}
type User = Awaited<ReturnType<typeof newUser>>;

const users: User[] = [];
const clients: Client[] = [];
let me: User;
let someoneElse: User;

beforeAll(async () => {
  me = await newUser("Watches test");
  someoneElse = await newUser("Watches test, someone else");
  users.push(me, someoneElse);
});

afterAll(async () => {
  for (const c of clients) await c.close();
  for (const u of users) {
    await u.agentDb.end();
    await u.proposer.end();
  }
  await owner.close();
});

async function agentOf(u: User, name = "claude-code") {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(u.agentDb, {
    proposer: u.proposer,
    loadPolicy: async () => policy,
    today,
  }).connect(serverSide);
  const client = new Client({ name, version: "0" });
  await client.connect(clientSide);
  clients.push(client);
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const [first] = res.content as { type: string; text: string }[];
    if (res.isError) throw new Error(first?.text);
    return JSON.parse(first?.text ?? "null");
  };
}

const PROVIDER = "My 401(k) provider's site and sign-in are back after its outage";

describe("watches", () => {
  it("are started from a chat, looked at once a day, and tell the owner when it happens", async () => {
    // In the owner's chat: "check every day whether they're back up".
    const chat = await agentOf(me);
    await expect(chat("add_watch", { what: " ", how: "Open the status page." })).rejects.toThrow(
      /what the owner is waiting for/,
    );
    const back = await chat("add_watch", {
      what: PROVIDER,
      how: "Open the provider's service update page and its sign-in page; back means the sign-in page loads.",
      afterwards: "Tell me to reconnect it on the Accounts page.",
    });
    expect(back).toMatchObject({
      started_by: "mcp:claude-code",
      what: PROVIDER,
      afterwards: "Tell me to reconnect it on the Accounts page.",
      state: "watching",
      checks: [],
      last_checked: null,
      due: true,
    });
    // The same thing twice is refused, whatever the spacing or case.
    await expect(chat("add_watch", { what: PROVIDER.toUpperCase(), how: "Look." })).rejects.toThrow(
      /already watching/,
    );
    const card = await chat("add_watch", {
      what: "The travel card takes applications again",
      how: "Open the issuer's card page.",
    });

    // The daily check-in, a fresh session, finds both due and looks once.
    const checkIn = await agentOf(me);
    const listed = await checkIn("list_watches");
    expect(listed.due).toEqual([card.id, back.id]);
    const quiet = await checkIn("check_watch", {
      id: back.id,
      text: "The status page still says systems come back in stages; the sign-in page doesn't load.",
      happened: false,
    });
    expect(quiet).toMatchObject({ state: "watching", checks_total: 1, due: false });
    // Due again the next morning, 20 hours on, whatever the time zone.
    const later = (h: number) => new Date(Date.parse(quiet.last_checked) + h * 3_600_000);
    const at = async (h: number) =>
      (await listWatches(me.agentDb, { now: later(h) })).find((w) => w.id === back.id)?.due;
    expect(await at(19)).toBe(false);
    expect(await at(20)).toBe(true);
    expect((await checkIn("list_watches")).due).toEqual([card.id]);
    await expect(
      checkIn("check_watch", { id: back.id, text: "Card 4111111111111111.", happened: false }),
    ).rejects.toThrow(/six or more/);
    await expect(
      checkIn("check_watch", { id: 987654321, text: "Hi.", happened: false }),
    ).rejects.toThrow(/No watch/);

    // Nothing happened yet: nothing to tell.
    const told: [string, string][] = [];
    const notify = async (title: string, body: string) => {
      told.push([title, body]);
    };
    expect(await tellWatches(owner.db, me.id, notify)).toEqual([]);

    // The look that finds it happened ends it, and the hourly pass tells the owner once.
    const happened = await checkIn("check_watch", {
      id: back.id,
      text: "The provider's site and sign-in are back: reconnect it on the Accounts page.",
      happened: true,
    });
    expect(happened).toMatchObject({ state: "happened", checks_total: 2 });
    expect(happened.ended_at).toBeTruthy();
    await expect(
      checkIn("check_watch", { id: back.id, text: "Still back.", happened: true }),
    ).rejects.toThrow(/has ended/);
    expect(await tellWatches(owner.db, me.id, notify)).toEqual([back.id]);
    expect(await tellWatches(owner.db, me.id, notify)).toEqual([]);
    expect(told).toEqual([
      [
        "Tidysum: what you were waiting for",
        "The provider's site and sign-in are back: reconnect it on the Accounts page.",
      ],
    ]);
    expect((await listWatches(me.agentDb)).find((w) => w.id === back.id)?.told).toBe(true);
    // An ended watch isn't due any more, and the owner can't stop it.
    expect((await checkIn("list_watches")).due).toEqual([card.id]);
    expect(await stopWatch(owner.db, me.id, back.id)).toBe(false);

    // The owner stops the other one on the Agent page; the agent can't look at it again.
    expect(await stopWatch(owner.db, me.id, card.id)).toBe(true);
    expect(await stopWatch(owner.db, me.id, card.id)).toBe(false);
    const stopped = (await listWatches(me.agentDb)).find((w) => w.id === card.id);
    expect(stopped).toMatchObject({ state: "stopped", stopped: { by: "admin", why: null } });
    await expect(
      checkIn("check_watch", { id: card.id, text: "Open now.", happened: true }),
    ).rejects.toThrow(/was stopped/);

    // An agent stops one with why.
    const third = await chat("add_watch", { what: "The bank's bonus offer returns", how: "Look." });
    const byAgent = await chat("stop_watch", {
      id: third.id,
      why: "You said you no longer want it.",
    });
    expect(byAgent).toMatchObject({ state: "stopped", stopped: { by: "mcp:claude-code" } });

    // The history on the Agent page names each watch.
    const log = await agentLog(me.agentDb, { everyone: true });
    const ofBack = log.events.filter((e) => e.event.startsWith("watch.") && e.title === PROVIDER);
    expect(ofBack.map((e) => e.event).sort()).toEqual([
      "watch.added",
      "watch.checked",
      "watch.checked",
      "watch.told",
    ]);

    // Someone else's agent sees none of it, and can't touch it.
    expect(await listWatches(someoneElse.agentDb)).toEqual([]);
    expect(await stopWatch(owner.db, someoneElse.id, third.id)).toBe(false);
    await expect(
      checkWatch(
        someoneElse.agentDb,
        someoneElse.proposer,
        { id: back.id, text: "Hi.", happened: false },
        "mcp:x",
      ),
    ).rejects.toThrow(/No watch/);
    expect(await tellWatches(owner.db, someoneElse.id, notify)).toEqual([]);
    const theirs = await addWatch(
      someoneElse.agentDb,
      someoneElse.proposer,
      { what: PROVIDER, how: "Look." },
      "mcp:x",
    );
    expect((await listWatches(me.agentDb)).map((w) => w.id)).not.toContain(theirs.id);
  });

  it("are part of every daily check-in", () => {
    expect(agentPrompt([])).toMatch(/list_watches.*check_watch/s);
  });
});

describe("telling the owner", () => {
  it("skips a watch stopped before the look, and one that happened long ago", async () => {
    const u = await newUser("Watches test, telling");
    users.push(u);
    const agent = await agentOf(u);
    const told: string[] = [];
    const notify = async (_title: string, body: string) => {
      told.push(body);
    };
    const old = await agent("add_watch", { what: "An old wait", how: "Look." });
    await agent("check_watch", { id: old.id, text: "It happened.", happened: true });
    // Notifications turned on a month later: that one is old news.
    const monthOn = new Date(Date.now() + 30 * 86_400_000);
    expect(await tellWatches(owner.db, u.id, notify, monthOn)).toEqual([]);

    // A stop and a look that meet: the stop came first, so it stays stopped and isn't told.
    const raced = await agent("add_watch", { what: "A raced wait", how: "Look." });
    expect(await stopWatch(owner.db, u.id, raced.id)).toBe(true);
    await u.proposer.query(
      `insert into audit_event (user_id, actor, event, proposal_id, data)
       values (tidysum_session_user(), 'mcp:x', 'watch.checked', null, $1)`,
      [{ id: raced.id, text: "It happened.", happened: true }],
    );
    const w = (await listWatches(u.agentDb)).find((x) => x.id === raced.id);
    expect(w).toMatchObject({ state: "stopped", due: false, stopped: { by: "admin" } });
    expect(await tellWatches(owner.db, u.id, notify)).toEqual([old.id]);
    expect(told).toEqual(["It happened."]);
  });
});
