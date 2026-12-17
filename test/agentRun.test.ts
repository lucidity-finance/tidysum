import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  carriedBy,
  decideAction,
  draftActions,
  endedWith,
  getAction,
  headlineOf,
  isoToday,
  listActions,
  settleFinished,
  stepHeadline,
} from "../src/actions/actions.js";
import {
  AGENT_RULES,
  cantFinish,
  checkNote,
  checkTurnUrl,
  sitesFor,
  tickStep,
} from "../src/actions/agentRun.js";
import { PAGE_ACTOR, type ProgressEvent, progressFrom } from "../src/actions/progress.js";
import { agentWork } from "../src/actions/schedule.js";
import { connect } from "../src/db/client.js";
import {
  type ActionStep,
  account,
  appUser,
  auditEvent,
  balanceSnapshot,
  financialPlan,
  item,
  misallocation,
  policyVersion,
  proposal,
} from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";

const TODAY = "2026-11-12";
const owner = connect(inject("databaseUrl"));
// A user of its own: audit events can't be deleted, and other files count the owner's.
const [agentUser] = await owner.db
  .insert(appUser)
  .values({ displayName: "Agent run test" })
  .returning({ id: appUser.id });
if (!agentUser) throw new Error("no user");
const userId = agentUser.id;
const agentDb = connectAgent(inject("databaseUrl"), userId);
const proposer = connectProposer(inject("databaseUrl"), userId);
const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });
let policyId = "";
const clients: Client[] = [];

/** An MCP client whose name becomes the agent's name in Tidysum's record. */
async function agent(name: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(agentDb, {
    proposer,
    loadPolicy: async () => policy,
    today: () => TODAY,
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

const STEPS: ActionStep[] = [
  { text: "Open a Better Bank HY Savings", by: "agent", needs_you: "Identity check and signature" },
  { text: "Link the new account on the Accounts page", by: "you" },
  { text: "Move about $9,000 from Checking into it", by: "agent", needs_you: "Two-factor code" },
];

async function action(over: Partial<typeof proposal.$inferInsert> = {}) {
  const [row] = await owner.db
    .insert(proposal)
    .values({
      id: crypto.randomUUID(),
      userId,
      policyVersionId: policyId,
      source: "tidysum",
      title: "Move idle cash to Better Bank",
      rationale: "Checking pays nothing.",
      state: "approved",
      category: "cash",
      expectedAnnualValue: "360.00",
      validation: { violations: [], warnings: [], numbers: {} },
      steps: STEPS,
      ...over,
    })
    .returning({ id: proposal.id });
  if (!row) throw new Error("no proposal");
  return row.id;
}

async function events(id: string) {
  const rows = await owner.db
    .select({ event: auditEvent.event, actor: auditEvent.actor })
    .from(auditEvent)
    .where(eq(auditEvent.proposalId, id))
    .orderBy(auditEvent.id);
  return rows.map((r) => `${r.actor} ${r.event}`);
}

beforeAll(async () => {
  await activatePolicy(owner.db, userId, policy);
  const [row] = await owner.db
    .select({ id: policyVersion.id })
    .from(policyVersion)
    .where(eq(policyVersion.userId, userId));
  policyId = row?.id ?? "";
});

afterAll(async () => {
  for (const c of clients) await c.close();
  await agentDb.end();
  await proposer.end();
  await owner.close();
});

describe("an agent carrying out an approved action", () => {
  it("starts it, reports steps, hands over to the owner, and finishes", async () => {
    const id = await action({ findingKey: "deposit_rate:test" });
    await owner.db.insert(misallocation).values({
      userId,
      key: "deposit_rate:test",
      detector: "deposit_rate",
      category: "cash",
      summary: "Checking pays nothing",
      action: "Move it",
      annualCost: "360.00",
      accountIds: [],
      inputs: {
        alternative: { provider: "Better Bank", source_url: "https://www.better.example/hy" },
      },
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    });
    const call = await agent("claude-code");

    const started = await call("start_action", { id });
    expect(started.steps.map((s: { step: number; by: string }) => [s.step, s.by])).toEqual([
      [1, "agent"],
      [2, "you"],
      [3, "agent"],
    ]);
    expect(started.sites).toEqual(["better.example"]);
    expect(started.rules).toEqual([...AGENT_RULES]);
    expect(started.progress).toMatchObject({ agent: "mcp:claude-code", status: "working" });

    await call("report_step", {
      id,
      step: 1,
      status: "your_turn",
      note: "Finish the identity check Better Bank opened in the browser",
    });
    let [shown] = (await listActions(agentDb, TODAY)).in_progress;
    expect(shown?.progress).toMatchObject({
      status: "your_turn",
      your_turn: { step: 1, note: "Finish the identity check Better Bank opened in the browser" },
    });

    await call("report_step", { id, step: 1, status: "done" });
    await call("report_step", { id, step: 3, status: "done", note: "Moved $9,000" });
    [shown] = (await listActions(agentDb, TODAY)).in_progress;
    expect(shown?.progress).toMatchObject({ status: "working", done: [1, 3], your_turn: null });

    const finished = await call("finish_action", { id, note: "Opened and funded" });
    expect(finished.progress).toMatchObject({ status: "finished", note: "Opened and funded" });

    // The agent can't write the proposal; the owner side marks it done on its next pass.
    expect((await getAction(agentDb, id))?.state).toBe("approved");
    await draftActions(owner.db, userId);
    expect((await getAction(agentDb, id))?.state).toBe("done");
    expect(await events(id)).toEqual([
      "mcp:claude-code action.started",
      "mcp:claude-code action.your_turn",
      "mcp:claude-code action.step_done",
      "mcp:claude-code action.step_done",
      "mcp:claude-code action.finished",
      "mcp:claude-code proposal.done",
    ]);
  });

  it("closes an action the owner did themselves, approved or not, on their word", async () => {
    const call = await agent("claude-code");
    const waiting = await action({ state: "proposed" });
    await expect(call("owner_did_action", { id: waiting, note: "  " })).rejects.toThrow();
    await expect(
      call("owner_did_action", { id: waiting, note: "Moved it, account 12345678" }),
    ).rejects.toThrow(/account numbers/);
    const closed = await call("owner_did_action", {
      id: waiting,
      note: "You verified the new bank in the app yourself",
    });
    expect(closed.next).toMatch(/marks it done/);
    // The agent only reports; the owner side marks it done at once.
    await settleFinished(owner.db, userId);
    expect((await getAction(agentDb, waiting))?.state).toBe("done");
    expect(await events(waiting)).toEqual([
      "mcp:claude-code action.owner_did",
      "mcp:claude-code proposal.done",
    ]);
    const [row] = await owner.db
      .select({ data: auditEvent.data })
      .from(auditEvent)
      .where(eq(auditEvent.proposalId, waiting))
      .orderBy(auditEvent.id)
      .offset(1);
    expect(row?.data).toEqual({
      by_owner: true,
      note: "You verified the new bank in the app yourself",
    });

    const started = await action();
    await call("start_action", { id: started });
    await call("owner_did_action", { id: started, note: "You did it before I got there" });
    await settleFinished(owner.db, userId);
    expect((await getAction(agentDb, started))?.state).toBe("done");

    for (const state of ["done", "dismissed"] as const) {
      const over = await action({ state });
      await expect(call("owner_did_action", { id: over, note: "Did it" })).rejects.toThrow(
        /nothing to close/,
      );
      expect(await events(over)).toEqual([]);
    }
  });

  it("refuses an action the owner hasn't approved, and investing with no steps for it", async () => {
    const call = await agent("claude-code");
    const waiting = await action({ state: "proposed" });
    await expect(call("start_action", { id: waiting })).rejects.toThrow(/hasn't approved/);
    const trade = await action({
      category: "securities",
      steps: [{ text: "Buy $500 of VTI", by: "you" }],
    });
    await expect(call("start_action", { id: trade })).rejects.toThrow(/no steps for an agent/);
    const done = await action({ state: "done" });
    await expect(call("start_action", { id: done })).rejects.toThrow(/nothing left/);
    expect(await events(waiting)).toEqual([]);
    expect(await events(trade)).toEqual([]);
  });

  it("lets the agent prepare a trade for the owner to submit", async () => {
    const call = await agent("claude-code");
    const id = await action({
      category: "securities",
      title: "Invest new money toward your target mix",
      steps: [
        { text: "Buy $500 of VTI", by: "agent", needs_you: "Review the order and press Submit" },
      ],
    });
    const started = (await call("start_action", { id })) as { rules: string[] };
    expect(started.rules.join(" ")).toMatch(/presses Submit themselves.*Never press the button/);
    await call("report_step", {
      id,
      step: 1,
      status: "your_turn",
      note: "The VTI order is on the review screen: press Submit.",
    });
    expect(await events(id)).toEqual([
      "mcp:claude-code action.started",
      "mcp:claude-code action.your_turn",
    ]);
  });

  it("lets the agent carry out a 401(k) election, which places no trade", async () => {
    expect(
      carriedBy({
        category: "securities",
        actions: [],
        steps: STEPS,
        finding: { detector: "retirement_rate" },
      }),
    ).toBe("agent");
    expect(
      carriedBy({
        category: "securities",
        actions: [],
        steps: STEPS,
        finding: { detector: "fund_fee" },
      }),
    ).toBe("agent");
    expect(carriedBy({ category: "securities", actions: [], steps: STEPS, finding: null })).toBe(
      "agent",
    );
    expect(
      carriedBy({
        category: "securities",
        actions: [],
        steps: [{ text: "Buy $500 of VTI", by: "you" }],
        finding: null,
      }),
    ).toBe("tidysum");
  });

  it("needs a start, the right agent, real steps, and every agent step before finishing", async () => {
    const id = await action();
    const claude = await agent("claude-code");
    await expect(claude("report_step", { id, step: 1, status: "done" })).rejects.toThrow(
      /start_action first/,
    );
    await claude("start_action", { id });
    await expect(claude("report_step", { id, step: 4, status: "done" })).rejects.toThrow(
      /steps 1 to 3/,
    );
    await expect(claude("report_step", { id, step: 1, status: "your_turn" })).rejects.toThrow(
      /what the owner needs/,
    );
    await claude("report_step", { id, step: 1, status: "done" });
    await expect(claude("finish_action", { id })).rejects.toThrow(/Steps 3 aren't reported/);

    const other = await agent("chatgpt");
    await expect(other("report_step", { id, step: 3, status: "done" })).rejects.toThrow(
      /Another agent \(claude-code\)/,
    );
    // Taking over starts afresh.
    const taken = await other("start_action", { id });
    expect(taken.progress).toMatchObject({ agent: "mcp:chatgpt", done: [] });
    await expect(claude("report_step", { id, step: 3, status: "done" })).rejects.toThrow(
      /Another agent \(chatgpt\)/,
    );
  });

  it("hands over with a page only on a site the action names", async () => {
    const sites = ["nb.fidelity.com", "fidelity.com"];
    for (const url of [
      "http://www.fidelity.com/",
      "https://user:pw@www.fidelity.com/",
      "javascript:alert(1)",
      "https://www.fidelity.com/account/12345678",
      "https://fidelity.com.verify-401k.io/",
      "https://notfidelity.com/",
      "https://10.0.0.1/",
      "https://fidelity.com:8443/",
      "not a url",
    ]) {
      expect(() => checkTurnUrl(url, sites), url).toThrow(/url|site/);
    }
    expect(checkTurnUrl("https://www.fidelity.com/messages", sites)).toBe(
      "https://www.fidelity.com/messages",
    );
    expect(checkTurnUrl("https://workplaceservices.fidelity.com/x", ["fidelity.com"])).toBe(
      "https://workplaceservices.fidelity.com/x",
    );
    expect(checkTurnUrl(undefined, sites)).toBeNull();

    // An action that names no site takes no url; without one, the hand-over is as before.
    const id = await action();
    const claude = await agent("claude-code");
    await claude("start_action", { id });
    const note = "Chase sent an agreement to sign in your account's messages. Sign it there.";
    await expect(
      claude("report_step", { id, step: 1, status: "your_turn", note, url: "https://chase.com/" }),
    ).rejects.toThrow(/names no website/);
    const r = await claude("report_step", { id, step: 1, status: "your_turn", note });
    expect(r.progress.your_turn).toMatchObject({ step: 1, note, url: null });
    expect(
      progressFrom([
        { at: "2026-12-01T10:00:00Z", actor: "mcp:a", event: "action.started", data: {} },
        {
          at: "2026-12-01T10:01:00Z",
          actor: "mcp:a",
          event: "action.your_turn",
          data: { step: 1, note, url: "https://www.chase.com/messages" },
        },
      ])?.your_turn,
    ).toMatchObject({ url: "https://www.chase.com/messages" });
  });

  it("stops with a reason, which the owner sees, and keeps the approval", async () => {
    const id = await action();
    const call = await agent("claude-code");
    await call("start_action", { id });
    await expect(call("stop_action", { id, note: " " })).rejects.toThrow(/why you stopped/);
    await call("stop_action", { id, note: "The rate on the site is 3.1%, not 4%" });
    const shown = (await listActions(agentDb, TODAY)).in_progress.find((a) => a.id === id);
    expect(shown?.progress).toMatchObject({
      status: "stopped",
      note: "The rate on the site is 3.1%, not 4%",
    });
    await expect(call("report_step", { id, step: 1, status: "done" })).rejects.toThrow(
      /start_action/,
    );
    await draftActions(owner.db, userId);
    expect((await getAction(agentDb, id))?.state).toBe("approved");
  });

  it("can't report on an action the owner withdrew", async () => {
    const id = await action();
    const call = await agent("claude-code");
    await call("start_action", { id });
    expect(await decideAction(owner.db, userId, id, "dismiss", "owner", TODAY)).toBe(true);
    await expect(call("report_step", { id, step: 1, status: "done" })).rejects.toThrow(
      /dismissed, so there is nothing left/,
    );
  });

  it("keeps codes, SSNs and account numbers out of notes", async () => {
    const id = await action();
    const call = await agent("claude-code");
    await call("start_action", { id });
    for (const note of ["Code was 482913", "SSN 123-45-6789", "Account 0001 2345 6789"]) {
      await expect(call("report_step", { id, step: 1, status: "done", note })).rejects.toThrow(
        /can't contain codes/,
      );
    }
    expect(checkNote("Moved $9,000 on 12 Nov")).toBe("Moved $9,000 on 12 Nov");
    expect(checkNote("  ")).toBeNull();
  });
});

const plus = (n: number) =>
  new Date(Date.parse(`${isoToday()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe("what the owner decided after approving", () => {
  it("comes with the action when it starts, so a step it changes isn't done as written", async () => {
    await owner.db.insert(financialPlan).values({
      userId,
      markdown: [
        "# My money",
        "",
        "## What I decided",
        "",
        "- 2026-11-01: Keep the brokerage for long-term money only.",
        "- 2026-11-20: Close the old checking account and keep nothing there.",
      ].join("\n"),
    });
    try {
      const id = await action({ decidedAt: new Date("2026-11-10T15:00:00Z") });
      const call = await agent("decided-since");
      const started = await call("start_action", { id });
      expect(started.decided_since).toEqual([
        { on: "2026-11-20", text: "Close the old checking account and keep nothing there." },
      ]);
      expect(started.rules).toContain(AGENT_RULES.find((r) => r.startsWith("decided_since")));
      // Approved late in the owner's evening, already the next day in UTC: what they decided
      // that evening, dated their own day, still comes with the action.
      const late = await action({ decidedAt: new Date("2026-11-21T01:00:00Z") });
      const lateStart = await call("start_action", { id: late });
      expect(lateStart.decided_since).toEqual([
        { on: "2026-11-20", text: "Close the old checking account and keep nothing there." },
      ]);
    } finally {
      await owner.db.delete(financialPlan).where(eq(financialPlan.userId, userId));
    }
  });
});

describe("an action paused part way", () => {
  const CARD: ActionStep[] = [
    {
      text: "Apply for the Gold Card",
      by: "agent",
      needs_you: "Credit check consent and signature",
    },
    { text: "Link it on the Accounts page when it arrives", by: "you" },
  ];

  it("waits under scheduled with its next step as the headline, then resumes with done steps kept", async () => {
    const id = await action({ title: "Get the Gold Card", category: "card", steps: CARD });
    const call = await agent("claude-code");
    await call("start_action", { id });

    // The day has to be ahead, within reach, and the next step said in a few words.
    for (const bad of [
      { until: isoToday(), next: "Check for an invite" },
      { until: plus(120), next: "Check for an invite" },
      { until: plus(14), next: "" },
    ]) {
      await expect(call("pause_action", { id, step: 1, ...bad })).rejects.toThrow();
    }
    const paused = await call("pause_action", {
      id,
      step: 1,
      until: plus(14),
      next: "Check for a Gold Card invite",
      note: "Joined the waitlist",
    });
    expect(paused.next).toContain(`Paused until ${plus(14)}`);
    expect(paused.next_step).toBe("Check for a Gold Card invite");

    const { in_progress, scheduled } = await listActions(agentDb, isoToday());
    expect(in_progress.map((a) => a.id)).not.toContain(id);
    const waiting = scheduled.find((a) => a.id === id);
    expect(waiting).toMatchObject({
      timing: "scheduled",
      starts_on: plus(14),
      headline: "Check for a Gold Card invite",
      progress: { status: "paused", note: "Joined the waitlist", paused: { step: 1 } },
    });

    // Nothing more until its day: no reports, no restart.
    await expect(call("report_step", { id, step: 1, status: "done" })).rejects.toThrow(
      /paused until/,
    );
    await expect(call("start_action", { id })).rejects.toThrow(/paused until/);

    // Its day: back in progress, and a start keeps what was done.
    const due = await listActions(agentDb, plus(14));
    expect(due.in_progress.find((a) => a.id === id)?.timing).toBe("due");
    expect(await events(id)).toEqual([
      "mcp:claude-code action.started",
      "mcp:claude-code action.paused",
    ]);
  });

  it("goes on the day a backdoor Roth's contribution and match land, not the day guessed", async () => {
    // Owner, 2026-12-10: the contribution landed in the traditional IRA days before the paused
    // day, and nothing said to convert it.
    const [inst] = await owner.db
      .insert(item)
      .values({ userId, source: "plaid", plaidItemId: "ira-item", institutionName: "Robinhood" })
      .returning();
    if (!inst) throw new Error("no item");
    const [ira] = await owner.db
      .insert(account)
      .values({
        userId,
        itemId: inst.id,
        name: "Traditional IRA",
        type: "investment",
        subtype: "ira",
      })
      .returning();
    if (!ira) throw new Error("no account");
    const key = "roth_ira:2026";
    await owner.db.insert(misallocation).values({
      userId,
      key,
      category: "securities",
      detector: "roth_ira",
      summary: "Your 2026 Roth IRA room of $7,500 is unused.",
      annualCost: "249.75",
      accountIds: [ira.id],
      action: "Do a $7,500 backdoor Roth IRA for 2026",
      inputs: {
        kind: "contribute",
        route: "backdoor",
        tax_year: 2026,
        amount: "7500",
        traditional_account: { id: ira.id, name: "Traditional IRA", institution: "Robinhood" },
        match: { provider: "Robinhood", rate: "0.03", amount: "225.00" },
      },
    });
    const id = await action({
      title: "Do a $7,500 backdoor Roth IRA for 2026",
      category: "securities",
      findingKey: key,
      steps: [
        {
          text: "Contribute $7,500 to Traditional IRA for 2026 from Checking",
          by: "agent",
          needs_you: "Two-factor code",
        },
        {
          text: "Once Robinhood's 3% match (about $225) arrives, usually within 7 days, convert everything in Traditional IRA to Roth IRA",
          by: "agent",
          needs_you: "Two-factor code",
        },
        { text: "Report it on Form 8606 with your taxes", by: "you" },
      ],
    });
    const call = await agent("claude-code");
    await call("start_action", { id });
    await call("report_step", { id, step: 1, status: "done" });
    await call("pause_action", {
      id,
      step: 2,
      until: plus(7),
      next: "Convert the traditional IRA once the deposit settles",
    });
    const where = async () => {
      const { in_progress, scheduled } = await listActions(agentDb, isoToday());
      return {
        in_progress: in_progress.find((a) => a.id === id),
        scheduled: scheduled.find((a) => a.id === id),
      };
    };
    const balance = (current: string, ms: number) =>
      owner.db
        .insert(balanceSnapshot)
        .values({ userId, accountId: ira.id, current, asOf: new Date(Date.now() + ms) });

    // Part of it shows: the contribution is still on its way, so it waits for its day.
    await balance("1225.00", 0);
    expect((await where()).scheduled?.starts_on).toBe(plus(7));
    await expect(call("start_action", { id })).rejects.toThrow(/paused until/);

    // All of it, match included: it goes on today, with the conversion as its headline.
    await balance("7725.00", 1000);
    const now = await where();
    expect(now.scheduled).toBeUndefined();
    expect(now.in_progress).toMatchObject({
      timing: "due",
      starts_on: isoToday(),
      headline: "Convert the traditional IRA once the deposit settles",
    });
    expect((await getAction(agentDb, id))?.timing).toBe("due");
    const resumed = await call("start_action", { id });
    expect(resumed.steps.map((x: { done: boolean }) => x.done)).toEqual([true, false, false]);

    // The conversion handed to the owner, and the finding gone before it's recorded (the bank
    // already shows it): the action isn't confirmed, so finishing it still records the conversion.
    await call("report_step", { id, step: 2, status: "your_turn", note: "Press Convert" });
    await owner.db
      .update(misallocation)
      .set({ state: "resolved", decidedAt: new Date() })
      .where(eq(misallocation.key, key));
    await draftActions(owner.db, userId, new Date());
    expect((await getAction(agentDb, id))?.state).toBe("approved");

    // Converted, and paused on a later step while the bank still shows the money: that pause
    // waits for its own day.
    await call("report_step", { id, step: 2, status: "done" });
    await call("pause_action", { id, step: 3, until: plus(7), next: "File Form 8606" });
    expect((await where()).scheduled?.starts_on).toBe(plus(7));
  });

  it("comes back for a backdoor Roth converted before it was next read", async () => {
    // Owner, 2026-12-10: the money landed at 14:39, the fix went live at 16:40 and the owner had
    // converted by then; the latest balance read $0 and the action stayed paused.
    const [inst] = await owner.db
      .insert(item)
      .values({ userId, source: "plaid", plaidItemId: "ira-item-2", institutionName: "Robinhood" })
      .returning();
    if (!inst) throw new Error("no item");
    const [ira] = await owner.db
      .insert(account)
      .values({
        userId,
        itemId: inst.id,
        name: "Traditional IRA",
        type: "investment",
        subtype: "ira",
      })
      .returning();
    if (!ira) throw new Error("no account");
    const key = "roth_ira:2027";
    await owner.db.insert(misallocation).values({
      userId,
      key,
      category: "securities",
      detector: "roth_ira",
      summary: "Your 2026 Roth IRA room of $7,500 is unused for 2027.",
      annualCost: "249.75",
      accountIds: [ira.id],
      action: "Do a $7,500 backdoor Roth IRA for 2027",
      inputs: {
        kind: "contribute",
        route: "backdoor",
        tax_year: 2027,
        amount: "7500",
        traditional_account: { id: ira.id, name: "Traditional IRA", institution: "Robinhood" },
        match: { provider: "Robinhood", rate: "0.03", amount: "225.00" },
      },
    });
    const id = await action({
      title: "Do a $7,500 backdoor Roth IRA for 2027",
      category: "securities",
      findingKey: key,
      steps: [
        { text: "Contribute $7,500 to Traditional IRA for 2027 from Checking", by: "agent" },
        { text: "Once the match arrives, convert everything to Roth IRA", by: "agent" },
        { text: "Report it on Form 8606 with your taxes", by: "you" },
      ],
    });
    const balance = (current: string, ms: number) =>
      owner.db
        .insert(balanceSnapshot)
        .values({ userId, accountId: ira.id, current, asOf: new Date(Date.now() + ms) });
    // A balance from before the pause is not this contribution landing.
    await balance("9000.00", -86_400_000);
    const call = await agent("claude-code");
    await call("start_action", { id });
    await call("report_step", { id, step: 1, status: "done" });
    await call("pause_action", { id, step: 2, until: plus(7), next: "Convert it" });
    const startsOn = async () => (await getAction(agentDb, id))?.starts_on;
    await balance("0.00", 1000);
    expect(await startsOn()).toBe(plus(7));

    // It landed, then was converted before anything read the action: it still comes back today.
    await balance("7725.00", 2000);
    await balance("0.00", 3000);
    expect(await startsOn()).toBe(isoToday());
    const resumed = await call("start_action", { id });
    expect(resumed.steps.map((x: { done: boolean }) => x.done)).toEqual([true, false, false]);
  });

  it("can't be paused past the action's last day", async () => {
    const id = await action({ steps: STEPS, dueBy: plus(10) });
    const call = await agent("claude-code");
    await call("start_action", { id });
    await expect(
      call("pause_action", { id, step: 1, until: plus(11), next: "Look again" }),
    ).rejects.toThrow(/last day/);
  });
});

describe("headline", () => {
  it("takes a step's first sentence, cut short at a word", () => {
    expect(
      stepHeadline(
        "Check that a paycheck has landed in Better Bank Savings (••1234). If the Nov 30 paycheck still went to Checking, wait for Dec 15",
      ),
    ).toBe("Check that a paycheck has landed in Better Bank Savings (••1234)");
    expect(stepHeadline("x ".repeat(60)).endsWith("…")).toBe(true);
  });

  it("ends a paused run with its action: a finished one leads with nothing still to do", () => {
    const paused = progressFrom([
      { at: "2026-12-04T21:00:00Z", actor: "mcp:a", event: "action.started", data: {} },
      { at: "2026-12-04T21:01:00Z", actor: "mcp:a", event: "action.step_done", data: { step: 1 } },
      {
        at: "2026-12-04T21:02:00Z",
        actor: "mcp:a",
        event: "action.paused",
        data: { step: 2, until: "2026-12-11", next: "Check the deposits landed, then invest" },
      },
    ]);
    expect(paused?.status).toBe("paused");
    // Still approved: the run goes on, and the card leads with what it waits for.
    expect(endedWith("approved", paused)).toBe(paused);
    const ended = endedWith("confirmed", paused);
    expect(ended).toMatchObject({ status: "stopped", paused: null, your_turn: null, done: [1] });
    const steps: ActionStep[] = [
      { text: "Move the cash to the broker", by: "agent" },
      { text: "Invest it", by: "agent" },
    ];
    expect(
      headlineOf({ state: "confirmed", steps, timing: null, progress: ended, finding: {} }),
    ).toBeNull();
    // A finished run stays as it was.
    const finished = progressFrom([
      { at: "2026-12-04T21:00:00Z", actor: "mcp:a", event: "action.started", data: {} },
      { at: "2026-12-04T21:01:00Z", actor: "mcp:a", event: "action.finished", data: {} },
    ]);
    expect(endedWith("done", finished)).toBe(finished);
  });

  it("leads a waiting or part-done finding's card with its next step, and leaves own titles", () => {
    const steps: ActionStep[] = [
      { text: "Check that the paycheck landed in Savings. If not, wait", by: "agent" },
      { text: "Move the bills to Savings", by: "agent" },
    ];
    const base = {
      state: "approved" as const,
      steps,
      timing: "scheduled" as const,
      progress: null,
      finding: {},
    };
    expect(headlineOf(base)).toBe("Check that the paycheck landed in Savings");
    // Not waiting and nothing done: the finding's title stays.
    expect(headlineOf({ ...base, timing: null })).toBeNull();
    // Part done: the next open step.
    expect(
      headlineOf({
        ...base,
        timing: null,
        progress: { status: "stopped", paused: null, done: [1] },
      }),
    ).toBe("Move the bills to Savings");
    // An action with its own title already says what to do, until part of it is done.
    expect(headlineOf({ ...base, finding: null })).toBeNull();
    expect(
      headlineOf({
        ...base,
        finding: null,
        timing: null,
        progress: { status: "working", paused: null, done: [1] },
      }),
    ).toBe("Move the bills to Savings");
    // Every step done but not finished: no step left to lead with.
    expect(
      headlineOf({ ...base, progress: { status: "working", paused: null, done: [1, 2] } }),
    ).toBeNull();
    // A step too long for a headline leaves the title.
    expect(headlineOf({ ...base, steps: [{ text: "word ".repeat(30), by: "agent" }] })).toBeNull();
    // Part done: the next step's whole first sentence, never one cut off mid-name.
    expect(
      headlineOf({
        ...base,
        timing: null,
        steps: [
          steps[0] as ActionStep,
          { text: `${"word ".repeat(30).trim()}. Then more`, by: "agent" },
        ],
        progress: { status: "working", paused: null, done: [1] },
      }),
    ).toBe("word ".repeat(30).trim());
  });
});

describe("carrying an action out on the Actions page", () => {
  const tick = (id: string, step: number, done = true) =>
    tickStep(owner.db, agentDb, userId, { id, step, done });
  const shown = async (id: string) =>
    (await listActions(agentDb, TODAY)).in_progress.find((a) => a.id === id);

  it("ticks steps with no start, as the owner, and an MCP agent carries on from them", async () => {
    const id = await action();
    await tick(id, 1);
    await tick(id, 1); // twice is once
    expect((await shown(id))?.progress).toMatchObject({
      agent: PAGE_ACTOR,
      status: "working",
      done: [1],
      ticked: [1],
    });
    expect(await events(id)).toEqual(["admin action.step_done"]);
    // Nobody is on it: it's ready for the owner's agent.
    const a = await shown(id);
    expect(a && agentWork({ in_progress: [a] }).map((x) => x.id)).toEqual([id]);

    const claude = await agent("claude-code");
    await expect(claude("report_step", { id, step: 2, status: "done" })).rejects.toThrow(
      /ticked on Tidysum's Actions page/,
    );
    const started = await claude("start_action", { id });
    expect(started.progress).toMatchObject({ agent: "mcp:claude-code", done: [1] });
    await claude("report_step", { id, step: 3, status: "done" });
    // The owner ticks their own step while the agent works; the agent's run goes on.
    await tick(id, 2);
    await claude("finish_action", { id, note: "Moved it" });
    await settleFinished(owner.db, userId);
    expect((await getAction(agentDb, id))?.state).toBe("done");
  });

  it("leads a finished action with what its agent did, when that isn't the title", async () => {
    const id = await action();
    await tick(id, 1);
    await tick(id, 2);
    const claude = await agent("claude-code");
    await claude("start_action", { id });
    await claude("report_step", { id, step: 3, status: "done" });
    await expect(
      claude("finish_action", { id, note: "Moved it", done_as: "x".repeat(121) }),
    ).rejects.toThrow(/120/);
    const finished = await claude("finish_action", {
      id,
      note: "Moved it to the other savings account",
      done_as: "Move your  bills to the other savings account",
    });
    expect(finished.progress).toMatchObject({
      status: "finished",
      done_as: "Move your bills to the other savings account",
    });
    // Still approved until Tidysum marks it done: nothing reads it as a step to take.
    expect((await shown(id))?.headline).toBeNull();
    await settleFinished(owner.db, userId);
    // Only the agent that did it says what it did.
    const other = await agent("chatgpt");
    await expect(other("finish_action", { id, done_as: "Something else" })).rejects.toThrow(
      /Another agent \(claude-code\) finished/,
    );
    // Done, and restated later: done_as alone, once it's finished.
    await expect(claude("finish_action", { id, note: "Again" })).rejects.toThrow(
      /already finished/,
    );
    await claude("finish_action", { id, done_as: "Move your bills to Harbor Savings" });
    const [done] = (await listActions(agentDb, TODAY)).finished.filter((a) => a.id === id);
    expect(done?.state).toBe("done");
    expect(done?.progress?.done_as).toBe("Move your bills to Harbor Savings");
    expect(done?.headline).toBe("Move your bills to Harbor Savings");
    expect((await events(id)).slice(-2)).toEqual([
      "mcp:claude-code proposal.done",
      "mcp:claude-code action.done_as",
    ]);
  });

  it("unticks only what was ticked here", async () => {
    const id = await action();
    const claude = await agent("claude-code");
    await claude("start_action", { id });
    await claude("report_step", { id, step: 1, status: "done" });
    await tick(id, 2);
    await expect(tick(id, 1, false)).rejects.toThrow(/claude-code reported step 1 done/);
    await tick(id, 2, false);
    expect((await shown(id))?.progress).toMatchObject({ done: [1], ticked: [] });
    await tick(id, 3, false); // not done: nothing to do
    await expect(tick(id, 4)).rejects.toThrow(/steps 1 to 3/);
  });

  it("keeps a recorded IRA contribution ticked", async () => {
    const id = await action({
      findingKey: "roth_ira:page-test",
      steps: [
        { text: "Contribute $7,000 to the traditional IRA", by: "agent" },
        { text: "Convert it to Roth", by: "agent" },
      ],
    });
    await tick(id, 1);
    await expect(tick(id, 1, false)).rejects.toThrow(/recorded your IRA contribution/);
  });

  it("says why it can't be finished, and stays approved", async () => {
    const id = await action();
    await expect(cantFinish(owner.db, agentDb, userId, { id, note: " " })).rejects.toThrow(
      /what's in the way/,
    );
    await expect(
      cantFinish(owner.db, agentDb, userId, { id, note: "Code 123456 didn't work" }),
    ).rejects.toThrow(/six or more digits/);
    await cantFinish(owner.db, agentDb, userId, {
      id,
      note: "The rate is lower than it says since 2026-11-01",
    });
    expect((await shown(id))?.progress).toMatchObject({
      agent: PAGE_ACTOR,
      status: "stopped",
      note: "The rate is lower than it says since 2026-11-01",
    });
    // Sorted out: ticking goes on from there.
    await tick(id, 1);
    expect((await shown(id))?.progress).toMatchObject({ status: "working", done: [1] });
  });

  it("leaves an action with every step ticked to the owner, not the agent", async () => {
    const id = await action();
    for (const n of [1, 2, 3]) await tick(id, n);
    const a = await shown(id);
    expect(a && agentWork({ in_progress: [a] })).toEqual([]);
  });

  it("only on an approved action that can start now", async () => {
    const asked = await action({ state: "proposed" });
    await expect(tick(asked, 1)).rejects.toThrow(/hasn't approved/);
    const later = await action({ notBefore: "2026-12-31" });
    await expect(tick(later, 1)).rejects.toThrow(/scheduled/);
    const done = await action({ state: "done" });
    await expect(tick(done, 1)).rejects.toThrow(/nothing left/);
  });
});

describe("progress", () => {
  const e = (event: ProgressEvent["event"], data: ProgressEvent["data"] = {}, actor = "mcp:a") => ({
    at: "2026-11-12T10:00:00Z",
    actor,
    event,
    data,
  });

  it("counts only what happened since the latest start", () => {
    expect(progressFrom(null)).toBeNull();
    expect(progressFrom([e("action.step_done", { step: 1 })])).toBeNull();
    expect(
      progressFrom([
        e("action.started"),
        e("action.step_done", { step: 1 }),
        e("action.stopped", { note: "blocked" }),
        e("action.started", {}, "mcp:b"),
        e("action.step_done", { step: 2 }, "mcp:b"),
      ]),
    ).toMatchObject({ agent: "mcp:b", status: "working", done: [2], note: null });
  });

  it("a start after a pause keeps the steps done before it", () => {
    expect(
      progressFrom([
        e("action.started"),
        e("action.step_done", { step: 1 }),
        e("action.paused", { step: 2, until: "2026-12-01", next: "Look again", note: "waitlist" }),
      ]),
    ).toMatchObject({
      status: "paused",
      done: [1],
      note: "waitlist",
      paused: { step: 2, until: "2026-12-01", next: "Look again" },
    });
    expect(
      progressFrom([
        e("action.started"),
        e("action.step_done", { step: 1 }),
        e("action.paused", { step: 2, until: "2026-12-01", next: "Look again" }),
        e("action.started"),
      ]),
    ).toMatchObject({ status: "working", done: [1], paused: null });
  });

  it("a later step done clears the owner's turn", () => {
    expect(
      progressFrom([
        e("action.started"),
        e("action.your_turn", { step: 1, note: "Enter the code" }),
        e("action.step_done", { step: 1 }),
      ]),
    ).toMatchObject({ status: "working", your_turn: null, done: [1] });
  });

  it("a tick on the page starts a run, and stays done whoever starts it next", () => {
    const page = (event: ProgressEvent["event"], data: ProgressEvent["data"] = {}) =>
      e(event, data, PAGE_ACTOR);
    expect(progressFrom([page("action.step_done", { step: 2 })])).toMatchObject({
      agent: PAGE_ACTOR,
      status: "working",
      done: [2],
      ticked: [2],
    });
    expect(
      progressFrom([
        page("action.step_done", { step: 2 }),
        e("action.started"),
        e("action.step_done", { step: 1 }),
        e("action.stopped", { note: "blocked" }),
        e("action.started", {}, "mcp:b"),
      ]),
    ).toMatchObject({ agent: "mcp:b", done: [2], ticked: [2] });
    expect(
      progressFrom([
        page("action.step_done", { step: 2 }),
        page("action.step_undone", { step: 2 }),
        e("action.started"),
      ]),
    ).toMatchObject({ done: [], ticked: [] });
    expect(
      progressFrom([
        page("action.step_done", { step: 2 }),
        e("action.revised"),
        e("action.started"),
      ]),
    ).toMatchObject({ done: [], ticked: [] });
  });

  it("the page takes over a run no agent is on, and a tick taken back is no run", () => {
    const page = (event: ProgressEvent["event"], data: ProgressEvent["data"] = {}) =>
      e(event, data, PAGE_ACTOR);
    // "Can't finish" while an agent works: the page's stop, not the agent's.
    expect(
      progressFrom([e("action.started"), page("action.stopped", { note: "Rate changed" })]),
    ).toMatchObject({ agent: PAGE_ACTOR, status: "stopped", note: "Rate changed" });
    // A tick on a paused run: nobody is on it but the page.
    expect(
      progressFrom([
        e("action.started"),
        e("action.step_done", { step: 1 }),
        e("action.paused", { step: 2, until: "2026-12-01", next: "Look again" }),
        page("action.step_done", { step: 2 }),
      ]),
    ).toMatchObject({ agent: PAGE_ACTOR, status: "working", paused: null, done: [1, 2] });
    // A tick while the agent works or waits on the owner leaves the run the agent's.
    expect(
      progressFrom([
        e("action.started"),
        e("action.your_turn", { step: 1, note: "Enter the code" }),
        page("action.step_done", { step: 1 }),
      ]),
    ).toMatchObject({ agent: "mcp:a", status: "working", done: [1] });
    expect(
      progressFrom([
        page("action.step_done", { step: 1 }),
        page("action.step_undone", { step: 1 }),
      ]),
    ).toBeNull();
    // The agent's own stop isn't wiped by a tick taken back.
    expect(
      progressFrom([
        e("action.started"),
        e("action.stopped", { note: "Site down" }),
        page("action.step_done", { step: 1 }),
        page("action.step_undone", { step: 1 }),
      ]),
    ).toMatchObject({ status: "working", done: [] });
    // An agent starting a run the page took over keeps the steps it did before.
    for (const end of [
      e("action.paused", { step: 2, until: "2026-12-01", next: "Look again" }),
      e("action.stopped", { note: "Site down" }),
    ]) {
      expect(
        progressFrom([
          e("action.started"),
          e("action.step_done", { step: 1 }),
          end,
          page("action.step_done", { step: 2 }),
          e("action.started", {}, "mcp:b"),
        ]),
      ).toMatchObject({ agent: "mcp:b", done: [1, 2], ticked: [2] });
    }
  });

  it("finds the sites on the finding it fixes", () => {
    const sites = sitesFor({
      finding: {
        inputs: { a: { source_url: "https://www.x.example/p" }, b: ["https://y.example"] },
      },
    } as never);
    expect(sites).toEqual(["x.example", "y.example"]);
  });
});

describe("the packaged skill", () => {
  it("carries every rule start_action returns", async () => {
    const skill = await readFile("skills/tidysum-actions/SKILL.md", "utf8");
    for (const rule of AGENT_RULES) expect(skill).toContain(rule);
    expect(skill).toMatch(/^---\nname: tidysum-actions\ndescription: /);
  });
});
