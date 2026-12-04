import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { agentLog, workReport } from "../src/actions/agentLog.js";
import { connect } from "../src/db/client.js";
import { account, appUser, auditEvent, item } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { argSummary } from "../src/mcp/callLog.js";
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
let checking: string;

beforeAll(async () => {
  me = await newUser("Agent log test");
  someoneElse = await newUser("Agent log test, someone else");
  users.push(me, someoneElse);
  const [it0] = await owner.db
    .insert(item)
    .values({
      userId: me.id,
      source: "csv",
      plaidItemId: `log-${me.id}`,
      institutionName: "Test Bank",
    })
    .returning({ id: item.id });
  const [acct] = await owner.db
    .insert(account)
    .values({
      userId: me.id,
      itemId: it0?.id ?? "",
      plaidAccountId: `log-acct-${me.id}`,
      name: "Everyday Checking",
      type: "depository",
      subtype: "checking",
    })
    .returning({ id: account.id });
  checking = acct?.id ?? "";
});

afterAll(async () => {
  for (const c of clients) await c.close();
  for (const u of users) {
    await u.agentDb.end();
    await u.proposer.end();
  }
  await owner.close();
});

async function agentOf(u: User, opts: { name?: string; proposals?: boolean } = {}) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(
    u.agentDb,
    { proposer: u.proposer, loadPolicy: async () => policy, today: () => "2026-12-03" },
    undefined,
    { proposals: opts.proposals },
  ).connect(serverSide);
  const client = new Client({ name: opts.name ?? "claude-code", version: "0" });
  await client.connect(clientSide);
  clients.push(client);
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const [first] = res.content as { type: string; text: string }[];
    if (res.isError) throw new Error(first?.text);
    return JSON.parse(first?.text ?? "null");
  };
}

describe("the agent's activity log", () => {
  it("takes a work report in plain words, never with codes", () => {
    expect(workReport({ text: "  Turned on autopay  ", where: "nespower.com" })).toEqual({
      note: "Turned on autopay",
      where: "nespower.com",
    });
    expect(() => workReport({ text: " " })).toThrow(/what you did/);
    expect(() => workReport({ text: "Card 4111 1111 1111 1111" })).toThrow(/codes/);
  });

  it("keeps what a call asked for short, with codes masked and ids and dates kept", () => {
    expect(
      argSummary({
        id: "7d9c4933-52e9-43d9-a540-971c71ea1aef",
        from: "2026-11-01",
        search: "transfer to 12345678",
        limit: 50,
        ids: ["a", "b"],
        many: [1, 2, 3, 4, 5, 6],
        nested: { x: 1 },
        skipped: undefined,
        long: "x".repeat(120),
      }),
    ).toEqual({
      id: "7d9c4933-52e9-43d9-a540-971c71ea1aef",
      from: "2026-11-01",
      search: "transfer to ••••",
      limit: 50,
      ids: ["a", "b"],
      many: "6 items",
      long: `${"x".repeat(80)}…`,
    });
    expect(argSummary(undefined)).toBeNull();
    expect(argSummary({})).toBeNull();
  });

  it("records every read, every refusal and every change, with the reason given", async () => {
    const agent = await agentOf(me);
    await agent("list_accounts");
    await agent("get_instructions");
    await expect(
      agent("start_action", { id: "00000000-0000-4000-8000-000000000000" }),
    ).rejects.toThrow(/No action/);
    await agent("set_account_job", { account_id: checking, job: "Paycheck lands here" });
    await agent("save_owner_note", { text: "My rent goes up in March." });

    const log = await agentLog(me.agentDb);
    const mine = log.events.filter((e) => e.actor === "mcp:claude-code").reverse();
    expect(mine.map((e) => e.event)).toEqual([
      "agent.looked",
      "agent.looked",
      "agent.refused",
      "account.job_set",
      "owner.note",
    ]);
    expect(mine[0]?.data).toEqual({ tool: "list_accounts", args: null });
    expect(mine[2]).toMatchObject({
      data: { tool: "start_action", args: { id: "00000000-0000-4000-8000-000000000000" } },
      note: expect.stringMatching(/No action/),
    });
    expect(mine[3]).toMatchObject({
      title: "Everyday Checking",
      data: { account_id: checking, job: "Paycheck lands here" },
    });
    expect(log.last_seen).toBe(mine[4]?.at);
    expect(log.more).toBe(false);

    // Another owner's log has none of it.
    const theirs = await agentLog(someoneElse.agentDb);
    expect(theirs.events).toEqual([]);
    expect(theirs.last_seen).toBeNull();
  });

  it("shows an order with the actions' titles, and check-ins Tidysum started", async () => {
    const agent = await agentOf(me, { name: "claude-code" });
    await owner.db.insert(auditEvent).values({
      userId: me.id,
      actor: "tidysum",
      event: "agent.woken",
      proposalId: null,
      data: { day: "2026-12-03", action_ids: [], by: "tidysum" },
    });
    await agent("todays_work");
    // As order_actions writes it; an id whose action is gone still shows as a line.
    await owner.db.insert(auditEvent).values({
      userId: me.id,
      actor: "mcp:claude-code",
      event: "actions.ordered",
      proposalId: null,
      data: { ids: ["00000000-0000-4000-8000-000000000001"], note: "Biggest saving first" },
    });
    await owner.db.insert(auditEvent).values({
      userId: me.id,
      actor: "tidysum",
      event: "agent.run_ended",
      proposalId: null,
      data: { seconds: 60, ok: true, output: "All done." },
    });
    // Tidysum's own changes only show in the full view.
    await owner.db.insert(auditEvent).values({
      userId: me.id,
      actor: "tidysum",
      event: "misallocation.found",
      proposalId: null,
      data: {},
    });

    const log = await agentLog(me.agentDb);
    expect(log.events.slice(0, 4).map((e) => e.event)).toEqual([
      "agent.run_ended",
      "actions.ordered",
      "agent.looked",
      "agent.woken",
    ]);
    expect(log.events[1]).toMatchObject({
      note: "Biggest saving first",
      ordered: ["An action no longer listed"],
    });
    const all = await agentLog(me.agentDb, { everyone: true });
    expect(all.events[0]?.event).toBe("misallocation.found");

    // Paging back from the oldest shown.
    const first = await agentLog(me.agentDb, { limit: 2 });
    expect(first.more).toBe(true);
    const next = await agentLog(me.agentDb, { limit: 2, before: first.events[1]?.id });
    expect(next.events[0]?.id).toBeLessThan(first.events[1]?.id ?? 0);
  });

  it("keeps work the agent did outside Tidysum, without codes", async () => {
    const agent = await agentOf(someoneElse, { name: "codex" });
    await agent("log_work", {
      text: "Checked the bank's fee schedule: no monthly fee while a direct deposit lands",
      where: "chase.com",
    });
    await expect(
      agent("log_work", { text: "Entered the code 4829175 to sign in" }),
    ).rejects.toThrow(/codes/);
    const log = await agentLog(someoneElse.agentDb);
    const worked = log.events.filter((e) => e.event === "agent.worked");
    expect(worked).toHaveLength(1);
    expect(worked[0]).toMatchObject({
      actor: "mcp:codex",
      note: "Checked the bank's fee schedule: no monthly fee while a direct deposit lands",
      data: { where: "chase.com" },
    });
    expect(log.last_seen).toBe(log.events[0]?.at);
  });

  it("takes a check-in the agent starts on its own schedule, and its summary", async () => {
    const u = await newUser("Agent log test, own schedule");
    users.push(u);
    const agent = await agentOf(u, { name: "claude-ai" });
    await expect(agent("finish_check_in", { summary: "Nothing to do." })).rejects.toThrow(
      /start_check_in first/,
    );
    const started = await agent("start_check_in");
    expect(started.action_ids).toEqual([]);
    expect(started.request).toContain("order_actions");
    expect(started.request).toContain("finish_check_in");
    // Another agent can't close it.
    const other = await agentOf(u, { name: "codex" });
    await expect(other("finish_check_in", { summary: "Done." })).rejects.toThrow(/start_check_in/);
    await agent("finish_check_in", {
      summary: "Put 2 actions in order. Card 1234567890 checked. Question: keep the gym?",
    });
    // Finished once: there's nothing open to finish again.
    await expect(agent("finish_check_in", { summary: "Again." })).rejects.toThrow(/start_check_in/);

    const log = await agentLog(u.agentDb);
    // Its refused finishes are kept as refusals; the check-in is one start and one end.
    expect(log.events.filter((e) => e.event === "agent.refused")).toHaveLength(3);
    const runs = log.events.filter(
      (e) => e.event === "agent.woken" || e.event === "agent.run_ended",
    );
    expect(runs.map((e) => [e.event, e.actor])).toEqual([
      ["agent.run_ended", "mcp:claude-ai"],
      ["agent.woken", "mcp:claude-ai"],
    ]);
    expect(runs[1]?.data).toMatchObject({ day: started.day, action_ids: [], by: "agent" });
    expect(runs[0]?.data).toMatchObject({ ok: true, timed_out: false, by: "agent" });
    expect(String(runs[0]?.data.output)).toBe(
      "Put 2 actions in order. Card •••• checked. Question: keep the gym?",
    );
  });

  it("isn't kept by a read-only server, which may not write at all", async () => {
    const before = (await agentLog(me.agentDb)).events.length;
    const reader = await agentOf(me, { name: "reader", proposals: false });
    await reader("list_accounts");
    expect((await agentLog(me.agentDb)).events.length).toBe(before);
  });
});
