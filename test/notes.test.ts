import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { closeNote, listNotes, saveNote, updateNote } from "../src/actions/notes.js";
import { connect } from "../src/db/client.js";
import { appUser } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";

const owner = connect(inject("databaseUrl"));
const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });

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
  me = await newUser("Notes test");
  someoneElse = await newUser("Notes test, someone else");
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
    today: () => "2026-12-03",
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

describe("what the owner told their agent", () => {
  it("is saved from a chat, so a later run works on it and says what it did", async () => {
    // In the owner's chat with their agent.
    const chat = await agentOf(me);
    await expect(chat("save_owner_note", { text: "   " })).rejects.toThrow(/what the owner said/);
    await expect(
      chat("save_owner_note", { text: "Pay rent from account 12345678" }),
    ).rejects.toThrow(/six or more/);
    const rent = await chat("save_owner_note", { text: "My rent goes up to $2,100 in March." });
    expect(rent).toMatchObject({
      saved_by: "mcp:claude-code",
      text: "My rent goes up to $2,100 in March.",
      updates: [],
      done: false,
      open: true,
    });
    const car = await chat("save_owner_note", { text: "Can I afford a car next year?" });

    // The next day's check-in is a fresh session: it finds them.
    const checkIn = await agentOf(me);
    const listed = await checkIn("owner_notes");
    expect(listed.open).toBe(2);
    expect(listed.notes.map((n: { id: number }) => n.id)).toEqual([car.id, rent.id]);

    // An update keeps it open; done settles it.
    const looked = await checkIn("update_owner_note", {
      id: car.id,
      text: "A used car fits if you keep part of each paycheck aside from now. I'll check again in a month.",
    });
    expect(looked).toMatchObject({ id: car.id, open: true, done: false });
    const settled = await checkIn("update_owner_note", {
      id: rent.id,
      text: "Your buffer covers it. I proposed raising the monthly savings transfer from March.",
      done: true,
    });
    expect(settled).toMatchObject({ open: false, done: true });
    // How things stand goes out of date in a sentence: the pages show the figures.
    await expect(
      checkIn("update_owner_note", { id: car.id, text: "It costs about $400 a month." }),
    ).rejects.toThrow(/Leave out dollar amounts and percents/);
    await expect(checkIn("update_owner_note", { id: rent.id, text: "More." })).rejects.toThrow(
      /That note is done/,
    );
    await expect(checkIn("update_owner_note", { id: 987654321, text: "Hi." })).rejects.toThrow(
      /No note/,
    );
    await expect(
      checkIn("update_owner_note", { id: car.id, text: "Card 4111111111111111 is fine." }),
    ).rejects.toThrow(/six or more/);

    const notes = await listNotes(me.agentDb);
    expect(notes.find((n) => n.id === car.id)?.updates).toMatchObject([
      { actor: "mcp:claude-code", done: false, text: expect.stringMatching(/used car/) },
    ]);
    expect((await checkIn("owner_notes")).open).toBe(1);

    // The owner marks one done on the Agent page: it leaves the agent's list.
    expect(await closeNote(owner.db, me.id, car.id)).toBe(true);
    expect((await checkIn("owner_notes")).open).toBe(0);

    // Someone else's agent sees none of it, and can't touch it.
    expect(await listNotes(someoneElse.agentDb)).toEqual([]);
    expect(await closeNote(owner.db, someoneElse.id, rent.id)).toBe(false);
    await expect(
      updateNote(someoneElse.agentDb, someoneElse.proposer, { id: car.id, text: "Hi." }, "mcp:x"),
    ).rejects.toThrow(/No note/);
    const theirs = await saveNote(
      someoneElse.agentDb,
      someoneElse.proposer,
      { text: "Saving for a wedding." },
      "mcp:x",
    );
    expect((await listNotes(me.agentDb)).map((n) => n.id)).not.toContain(theirs.id);
  });
});
