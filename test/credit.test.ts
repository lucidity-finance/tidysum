import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  agentCredit,
  type CreditReportInput,
  creditReportWaiting,
  ownerCredit,
  readCreditPicture,
  recordCreditReport,
} from "../src/credit/credit.js";
import { connect } from "../src/db/client.js";
import {
  account,
  balanceSnapshot,
  item,
  liability,
  policyVersion,
  proposal,
} from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";
import { createUser } from "../src/users.js";
import { ownerUserId } from "./users.js";

const TODAY = "2026-12-05";

const owner = connect(inject("databaseUrl"));
const userId = await ownerUserId(owner.db);
const agentDb = connectAgent(inject("databaseUrl"), userId);
const proposer = connectProposer(inject("databaseUrl"), userId);
const ids = { chase: "", capone: "" };

async function seed() {
  const { db } = owner;
  await db.execute(sql`TRUNCATE item, credit_report CASCADE`);
  const [chase, capone] = await db
    .insert(item)
    .values([
      { userId, source: "plaid", plaidItemId: "credit-chase", institutionName: "Chase" },
      { userId, source: "plaid", plaidItemId: "credit-capone", institutionName: "Capital One" },
    ])
    .returning();
  if (!chase || !capone) throw new Error("no items");
  const [c1, c2] = await db
    .insert(account)
    .values([
      {
        userId,
        itemId: chase.id,
        name: "CREDIT CARD",
        officialName: "Cash Card",
        type: "credit",
        subtype: "credit card",
        mask: "1234",
      },
      {
        userId,
        itemId: capone.id,
        name: "Rewards Card",
        type: "credit",
        subtype: "credit card",
        mask: "9876",
      },
    ])
    .returning();
  if (!c1 || !c2) throw new Error("no accounts");
  Object.assign(ids, { chase: c1.id, capone: c2.id });
  await db.insert(balanceSnapshot).values([
    {
      userId,
      accountId: c1.id,
      current: "800",
      creditLimit: "10000",
      asOf: new Date("2026-12-04"),
    },
    {
      userId,
      accountId: c2.id,
      current: "1000",
      creditLimit: "5000",
      asOf: new Date("2026-12-04"),
    },
  ]);
  // Chase reports a statement balance: that's what bureaus see, not today's 800.
  await db.insert(liability).values({
    userId,
    accountId: c1.id,
    kind: "credit",
    lastStatementBalance: "500",
    asOf: new Date("2026-12-04"),
  });
}

const report = (over: Partial<CreditReportInput> = {}): CreditReportInput => ({
  bureau: "experian",
  pulled_on: "2026-12-05",
  source: "experian.com free account",
  score: 781,
  score_model: "FICO 8",
  tradelines: [
    {
      creditor: "JPMCB CARD",
      kind: "card",
      status: "open",
      opened_on: "2015-03-01",
      credit_limit: "10000",
      balance: "450",
      account_mask: "XXXXXXXXXXXX1234",
    },
    {
      creditor: "CAPITAL ONE",
      kind: "card",
      status: "open",
      opened_on: "2025-08-01",
      credit_limit: "5000",
      balance: "990",
    },
    {
      creditor: "DISCOVER BANK",
      kind: "card",
      status: "open",
      opened_on: "2025-02-01",
      credit_limit: "5000",
      balance: "0",
    },
    {
      creditor: "AMEX",
      kind: "card",
      status: "closed",
      opened_on: "2012-01-01",
      closed_on: "2020-06-01",
      late_payments: 1,
    },
    { creditor: "TOYOTA MOTOR CREDIT", kind: "loan", status: "closed", opened_on: "2019-05-01" },
  ],
  inquiries: [
    { creditor: "DISCOVER", on: "2025-02-01" },
    { creditor: "CAPITAL ONE", on: "2026-03-01" },
    { creditor: "OLD BANK", on: "2024-01-01" },
  ],
  ...over,
});

let client: Client;

beforeAll(async () => {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(
    agentDb,
    {
      proposer,
      loadPolicy: async () => {
        throw new Error("not used");
      },
      today: () => TODAY,
    },
    {
      loadCatalog: async () => {
        throw new Error("not used");
      },
      today: () => TODAY,
    },
  ).connect(serverT);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
});

beforeEach(seed);

afterAll(async () => {
  await client.close();
  await agentDb.end();
  await proposer.end();
  await owner.close();
});

async function tool(name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const [first] = res.content as { text: string }[];
  if (res.isError) throw new Error(first?.text);
  return JSON.parse(first?.text ?? "null");
}

describe("credit", () => {
  it("counts linked limits with statement balances before any report, and asks for one", async () => {
    const p = await readCreditPicture(agentDb, TODAY);
    expect(p.report).toBeNull();
    expect(p.cards).toEqual([
      expect.objectContaining({
        account_id: ids.capone,
        credit_limit: "5000.00",
        balance: "1000.00",
        used_percent: "20.0",
        if_closed_percent: "15.0",
      }),
      expect.objectContaining({
        account_id: ids.chase,
        name: "Cash Card",
        credit_limit: "10000.00",
        balance: "500.00",
        used_percent: "5.0",
        if_closed_percent: "30.0",
      }),
    ]);
    expect(p.utilization).toEqual({ balance: "1500.00", limit: "15000.00", percent: "10.0" });
    expect(p.due).toEqual({ reason: "No credit report yet." });
  });

  it("records a report from the agent, ties accounts to linked ones, and adds what only it shows", async () => {
    const agent = await agentCredit(proposer, "mcp:test");
    const r = await recordCreditReport(agent, report(), TODAY);
    expect(r).toMatchObject({ accounts: 5, replaced: false, score: 781 });
    expect(r.matched).toEqual([
      { creditor: "JPMCB CARD", account_id: ids.chase, by: "mask" },
      { creditor: "CAPITAL ONE", account_id: ids.capone, by: "bank" },
    ]);
    const p = await readCreditPicture(agentDb, TODAY);
    expect(p.report).toMatchObject({ bureau: "experian", score: 781, recorded_by: "agent" });
    expect(p.due).toBeNull();
    expect(p.cards.map((c) => [c.name, c.source, c.opened_on, c.used_percent])).toEqual([
      ["Rewards Card", "linked", "2025-08-01", "20.0"],
      ["Cash Card", "linked", "2015-03-01", "5.0"],
      ["DISCOVER BANK", "report", "2025-02-01", "0.0"],
    ]);
    // The unlinked Discover card's limit counts: closing it would raise use from 7.5% to 10%.
    expect(p.utilization).toEqual({ balance: "1500.00", limit: "20000.00", percent: "7.5" });
    expect(p.cards[2]?.if_closed_percent).toBe("10.0");
    expect(p.history).toEqual({
      bureau: "experian",
      pulled_on: "2026-12-05",
      oldest_opened_on: "2012-01-01",
      average_age_years: expect.stringMatching(/^\d+\.\d$/),
      accounts_open: 3,
      accounts_closed: 2,
      cards_opened_last_24_months: 2,
      inquiries_last_12_months: 1,
      late_payments: 1,
    });
    expect(p.scores).toEqual([
      { bureau: "experian", score: 781, score_model: "FICO 8", pulled_on: "2026-12-05" },
    ]);
    const { rows } = await owner.db.$client.query(
      "select actor, data->>'bureau' as bureau from audit_event where event = 'credit.report_recorded'",
    );
    expect(rows).toEqual([{ actor: "mcp:test", bureau: "experian" }]);
  });

  it("replaces a report recorded again for the same day, and keeps only the last four digits", async () => {
    const agent = await agentCredit(proposer, "mcp:test");
    await recordCreditReport(agent, report(), TODAY);
    const again = await recordCreditReport(
      agent,
      report({
        score: 790,
        tradelines: [
          { creditor: "JPMCB CARD", kind: "card", status: "open", account_mask: "4111 1234" },
        ],
      }),
      TODAY,
    );
    expect(again).toMatchObject({ replaced: true, accounts: 1, score: 790 });
    const { rows } = await agentDb.query(
      "select count(*)::int as reports, (select account_mask from credit_tradeline) as mask from credit_report",
    );
    expect(rows).toEqual([{ reports: 1, mask: "1234" }]);
  });

  it("refuses bad reports, owner rows from the agent, and other users' accounts", async () => {
    const agent = await agentCredit(proposer, "mcp:test");
    await expect(
      recordCreditReport(agent, report({ pulled_on: "2026-12-06" }), TODAY),
    ).rejects.toThrow(/after today/);
    await expect(
      recordCreditReport(agent, report({ score: 781, score_model: undefined }), TODAY),
    ).rejects.toThrow(/score_model/);
    await expect(
      recordCreditReport(
        agent,
        report({ tradelines: [{ creditor: "X", kind: "card", status: "open", balance: "-5" }] }),
        TODAY,
      ),
    ).rejects.toThrow(/decimal/);
    await expect(
      proposer.query(
        `insert into credit_report (user_id, bureau, pulled_on, source, recorded_by)
         values (tidysum_session_user(), 'equifax', '2026-12-01', 'x', 'owner')`,
      ),
    ).rejects.toThrow(/row-level security/);
    // The owner's own report of that day stays theirs.
    await recordCreditReport(ownerCredit(owner.db, userId), report(), TODAY);
    await expect(recordCreditReport(agent, report(), TODAY)).rejects.toThrow(
      /only they can replace it/,
    );
    const other = await createUser(owner.db, "Credit stranger");
    const theirs = connectProposer(inject("databaseUrl"), other);
    try {
      const stranger = await agentCredit(theirs, "mcp:test");
      await expect(
        recordCreditReport(
          stranger,
          report({
            bureau: "equifax",
            tradelines: [{ creditor: "X", kind: "card", status: "open", account_id: ids.chase }],
          }),
          TODAY,
        ),
      ).rejects.toThrow(/no card or loan account/);
      const p = await readCreditPicture(connectAgent(inject("databaseUrl"), other), TODAY);
      expect(p.report).toBeNull();
      expect(p.cards).toEqual([]);
      expect(p.due).toBeNull();
    } finally {
      await theirs.end();
    }
  });

  it("asks again after three months, and holds off a few days when it waits on the owner", async () => {
    const agent = await agentCredit(proposer, "mcp:test");
    await recordCreditReport(agent, report({ pulled_on: "2026-08-01" }), TODAY);
    // Recorded today, an old report isn't asked for again at once: the site may only have that.
    expect((await readCreditPicture(agentDb, TODAY)).due).toBeNull();
    // Recorded 40 days before TODAY (not before the real date, which keeps moving).
    await owner.db.$client.query(
      "update credit_report set recorded_at = $1::date - interval '40 days'",
      [TODAY],
    );
    expect((await readCreditPicture(agentDb, TODAY)).due?.reason).toMatch(/2026-08-01, 126 days/);
    expect((await tool("todays_work")).credit_report).toEqual({
      reason: expect.stringMatching(/126 days ago/),
    });
    const realToday = new Date().toISOString().slice(0, 10);
    await creditReportWaiting(agent, "Sign in to experian.com in Chrome", realToday);
    const waiting = await readCreditPicture(agentDb, realToday);
    expect(waiting.waiting).toMatchObject({ needs: "Sign in to experian.com in Chrome" });
    // todays_work only asks again once the retry day comes.
    const work = await tool("todays_work");
    const retry = waiting.waiting?.retry_on ?? "";
    expect(work.credit_report === undefined).toBe(retry > TODAY);
    // A report recorded after it clears the wait.
    await recordCreditReport(agent, report({ pulled_on: "2026-12-04" }), TODAY);
    const after = await readCreditPicture(agentDb, TODAY);
    expect(after.waiting).toBeNull();
    expect(after.due).toBeNull();
  });

  it("keeps a notice for a later day off Your turn until that day, and asks again then", async () => {
    const agent = await agentCredit(proposer, "mcp:test");
    const realToday = new Date().toISOString().slice(0, 10);
    const day = (n: number) =>
      new Date(Date.parse(realToday) + n * 86_400_000).toISOString().slice(0, 10);
    const r = await creditReportWaiting(
      agent,
      "Open your free TransUnion report and save it as a PDF",
      realToday,
      day(4),
    );
    expect(r).toMatchObject({ shows_from: day(4), retry_on: day(4) });
    const before = await readCreditPicture(agentDb, realToday);
    expect(before.waiting).toBeNull();
    expect(before.due).toBeNull();
    const on = await readCreditPicture(agentDb, day(4));
    expect(on.waiting).toMatchObject({ since: day(4), retry_on: day(4) });
    expect(on.due?.reason).toMatch(/No credit report yet/);
    // A past or bad day: shown at once.
    await expect(creditReportWaiting(agent, "x", realToday, "Dec 14")).rejects.toThrow(/from/);
    await expect(creditReportWaiting(agent, "x", realToday, day(61))).rejects.toThrow(/60 days/);
    expect(await creditReportWaiting(agent, "Sign in", realToday, day(-2))).toMatchObject({
      shows_from: realToday,
    });
    expect((await readCreditPicture(agentDb, realToday)).waiting).toMatchObject({
      needs: "Sign in",
    });
  });

  it("leaves the report to an open action for it: no notice, and not due", async () => {
    const agent = await agentCredit(proposer, "mcp:test");
    const realToday = new Date().toISOString().slice(0, 10);
    await creditReportWaiting(agent, "Open your free TransUnion report", realToday);
    expect((await readCreditPicture(agentDb, realToday)).waiting).not.toBeNull();
    await activatePolicy(
      owner.db,
      userId,
      parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } }),
    );
    const [policy] = await owner.db
      .select({ id: policyVersion.id })
      .from(policyVersion)
      .where(eq(policyVersion.userId, userId))
      .orderBy(desc(policyVersion.activatedAt))
      .limit(1);
    if (!policy) throw new Error("no policy");
    const id = crypto.randomUUID();
    await owner.db.insert(proposal).values({
      id,
      userId,
      policyVersionId: policy.id,
      source: "mcp:test",
      title: "Get and review your credit report",
      rationale: "Read your free report.",
      state: "proposed",
      category: "card",
      findingKey: "credit_report:first",
      validation: { violations: [], warnings: [], numbers: {} },
      notBefore: "2099-12-14",
    });
    try {
      const p = await readCreditPicture(agentDb, realToday);
      expect(p.action).toMatchObject({ id, state: "proposed", not_before: "2099-12-14" });
      expect(p.waiting).toBeNull();
      expect(p.due).toBeNull();
      expect((await tool("todays_work")).credit_report).toBeUndefined();
      // A notice beside it would repeat it: the agent is pointed at the action instead.
      expect(await creditReportWaiting(agent, "Open your report", realToday)).toMatchObject({
        waiting: false,
        action: { id },
      });
      // Once it's done, the report is the agent's to ask for again.
      await owner.db.update(proposal).set({ state: "done" }).where(eq(proposal.id, id));
      const after = await readCreditPicture(agentDb, realToday);
      expect(after.action).toBeNull();
      expect(after.waiting).not.toBeNull();
    } finally {
      await owner.db.delete(proposal).where(eq(proposal.id, id));
    }
  });

  it("waits for limits a bank doesn't send, and needs to be told which card is which at one bank", async () => {
    // Like Capital One: two linked cards, neither with a limit from the bank.
    const [capItem] = await owner.db
      .execute<{ item_id: string }>(sql`select item_id from account where id = ${ids.capone}`)
      .then((r) => r.rows);
    const [venture] = await owner.db
      .insert(account)
      .values({
        userId,
        itemId: capItem?.item_id ?? "",
        name: "Travel Card",
        type: "credit",
        subtype: "credit card",
        mask: "4455",
      })
      .returning();
    if (!venture) throw new Error("no account");
    await owner.db.execute(
      sql`update balance_snapshot set credit_limit = null where account_id = ${ids.capone}`,
    );
    const before = await readCreditPicture(agentDb, TODAY);
    expect(before.utilization).toBeNull();
    expect(before.limits_missing).toEqual(["Rewards Card", "Travel Card"]);
    expect(before.cards.every((c) => c.if_closed_percent === null)).toBe(true);
    expect(before.due?.reason).toMatch(/no limit is known for Rewards Card, Travel Card/);

    const agent = await agentCredit(proposer, "mcp:test");
    const lines = (over: Record<string, unknown>[]) =>
      report({
        tradelines: [
          { creditor: "JPMCB CARD", kind: "card", status: "open", credit_limit: "10000" },
          {
            creditor: "CAPITAL ONE",
            kind: "card",
            status: "open",
            credit_limit: "8000",
            balance: "990",
            account_mask: "517805XXXXXX",
            ...over[0],
          },
          {
            creditor: "CAPITAL ONE",
            kind: "card",
            status: "open",
            credit_limit: "3000",
            ...over[1],
          },
        ],
      });
    // Leading digits say nothing about the last four, and two cards at one bank can't be told apart.
    await expect(recordCreditReport(agent, lines([{}, {}]), TODAY)).rejects.toThrow(
      /can't tell whether CAPITAL ONE, CAPITAL ONE are one of the linked cards/,
    );
    await recordCreditReport(
      agent,
      lines([{ account_id: ids.capone }, { account_id: venture.id }]),
      TODAY,
    );
    const after = await readCreditPicture(agentDb, TODAY);
    expect(after.limits_missing).toEqual([]);
    expect(after.cards.map((c) => [c.name, c.credit_limit, c.used_percent])).toEqual([
      ["Rewards Card", "8000.00", "12.5"],
      ["Travel Card", "3000.00", "0.0"],
      ["Cash Card", "10000.00", "5.0"],
    ]);
    expect(after.utilization).toEqual({ balance: "1500.00", limit: "21000.00", percent: "7.1" });
    // A card at that bank that isn't linked is said so, and then counts on its own.
    await recordCreditReport(
      agent,
      report({
        pulled_on: "2026-12-04",
        bureau: "equifax",
        tradelines: [
          { creditor: "JPMCB CARD", kind: "card", status: "open" },
          { creditor: "CAPITAL ONE", kind: "card", status: "open", account_id: ids.capone },
          { creditor: "CAPITAL ONE", kind: "card", status: "open", account_id: venture.id },
          { creditor: "CAPITAL ONE", kind: "card", status: "open", not_linked: true },
        ],
      }),
      TODAY,
    );
  });

  it("never counts a card twice or drops one, and keeps history from a full report", async () => {
    const agent = await agentCredit(proposer, "mcp:test");
    const store = {
      creditor: "SYNCB/STORE",
      kind: "card",
      status: "open",
      credit_limit: "2000",
    } as const;
    // A creditor Tidysum can't place, while linked cards are unmatched, could be one of them.
    await expect(recordCreditReport(agent, report({ tradelines: [store] }), TODAY)).rejects.toThrow(
      /can't tell whether SYNCB\/STORE is one of the linked cards \(2 not matched/,
    );
    await recordCreditReport(
      agent,
      report({
        tradelines: [
          { ...store, not_linked: true },
          {
            creditor: "AMEX",
            kind: "card",
            status: "open",
            balance: "200",
            no_limit: true,
            not_linked: true,
          },
        ],
      }),
      TODAY,
    );
    let p = await readCreditPicture(agentDb, TODAY);
    // The charge card has no limit and doesn't hold the total back; the store card counts.
    expect(p.limits_missing).toEqual([]);
    expect(p.utilization).toEqual({ balance: "1500.00", limit: "17000.00", percent: "8.8" });
    // Without no_limit, a card with no limit on the report leaves the total unknown.
    await recordCreditReport(
      agent,
      report({
        tradelines: [
          { ...store, not_linked: true },
          { creditor: "AMEX", kind: "card", status: "open", balance: "200", not_linked: true },
        ],
      }),
      TODAY,
    );
    p = await readCreditPicture(agentDb, TODAY);
    expect(p.limits_missing).toEqual(["AMEX"]);
    expect(p.utilization).toBeNull();

    // A full report, then a score-only one: the score is new, the accounts stay.
    await recordCreditReport(agent, report(), TODAY);
    await recordCreditReport(
      agent,
      report({ bureau: "equifax", score: 760, score_model: "VantageScore 3.0", tradelines: [] }),
      TODAY,
    );
    p = await readCreditPicture(agentDb, TODAY);
    expect(p.report).toMatchObject({ bureau: "equifax", score: 760 });
    expect(p.history).toMatchObject({ bureau: "experian", accounts_open: 3 });
    expect(p.scores.map((x) => x.bureau).sort()).toEqual(["equifax", "experian"]);

    // A card the owner removed is gone here too.
    await owner.db.$client.query(
      "insert into removed_card (account_id, user_id, removed_by) values ($1, $2, 'owner')",
      [ids.capone, userId],
    );
    p = await readCreditPicture(agentDb, TODAY);
    expect(p.cards.map((c) => c.name)).toEqual(["Cash Card", "DISCOVER BANK"]);
    await owner.db.$client.query("delete from removed_card");

    // Chase linked again (a new account id): its report line ties to the new one by its digits.
    const { rows } = await owner.db.$client.query<{ item_id: string }>(
      "select item_id from account where id = $1",
      [ids.chase],
    );
    await owner.db.$client.query("delete from account where id = $1", [ids.chase]);
    const [again] = await owner.db
      .insert(account)
      .values({
        userId,
        itemId: rows[0]?.item_id ?? "",
        name: "CREDIT CARD",
        type: "credit",
        subtype: "credit card",
        mask: "1234",
      })
      .returning();
    p = await readCreditPicture(agentDb, TODAY);
    expect(p.cards.map((c) => [c.account_id, c.source, c.opened_on])).toEqual([
      [ids.capone, "linked", "2025-08-01"],
      [again?.id, "linked", "2015-03-01"],
      [null, "report", "2025-02-01"],
    ]);
  });

  it("asks only owners in the US for a bureau report", async () => {
    await owner.db.$client.query("update app_user set country = 'CA' where id = $1", [userId]);
    try {
      expect((await readCreditPicture(agentDb, TODAY)).due).toBeNull();
    } finally {
      await owner.db.$client.query("update app_user set country = 'US' where id = $1", [userId]);
    }
  });

  it("the MCP tools read the picture and record a report", async () => {
    expect((await tool("get_credit")).due).toEqual({ reason: "No credit report yet." });
    const r = await tool("record_credit_report", report() as unknown as Record<string, unknown>);
    expect(r).toMatchObject({ bureau: "experian", accounts: 5 });
    const p = await tool("get_credit");
    expect(p.utilization.percent).toBe("7.5");
    expect((await tool("todays_work")).credit_report).toBeUndefined();
    const w = await tool("credit_report_waiting", { needs: "Answer Equifax's identity questions" });
    expect(w).toMatchObject({ waiting: true, retry_after_days: 3 });
  });
});
