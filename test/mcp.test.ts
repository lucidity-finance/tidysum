import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Big from "big.js";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { listActions, plainAccount } from "../src/actions/actions.js";
import { listNotes } from "../src/actions/notes.js";
import { dropSoldSales, readSoldSales } from "../src/actions/ownSuggestion.js";
import { TokenCipher } from "../src/crypto/tokenCipher.js";
import { connect } from "../src/db/client.js";
import {
  account,
  appUser,
  balanceSnapshot,
  holding,
  item,
  itemSecret,
  liability,
  security,
  transaction,
} from "../src/db/schema.js";
import { readIdeaActions } from "../src/ideas/ideas.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { PlaidWebhookVerifier } from "../src/plaid/webhookVerifier.js";
import { parsePolicy } from "../src/policy/policy.js";
import { approveProposal, createProposal } from "../src/policy/proposals.js";
import { readSnapshot } from "../src/policy/snapshot.js";
import { activatePolicy } from "../src/policy/store.js";
import { readAllocation, showsInvestmentAmounts } from "../src/portfolio/allocation.js";
import {
  listManualHoldings,
  removeManualHolding,
  setManualHolding,
} from "../src/portfolio/manualHoldings.js";
import { loadSecurityCatalogFile } from "../src/portfolio/securityCatalog.js";
import { type AppDeps, createApp } from "../src/server/app.js";
import { SyncScheduler } from "../src/sync/scheduler.js";
import { createUser, setShowInvestmentAmounts } from "../src/users.js";
import { FakePlaid } from "./fakePlaid.js";
import { ownerUserId } from "./users.js";

const owner = connect(inject("databaseUrl"));
const userId = await ownerUserId(owner.db);
const agentDb = connectAgent(inject("databaseUrl"), userId);
const proposer = connectProposer(inject("databaseUrl"), userId);
const policy = parsePolicy({
  version: 1,
  cash: { buffer: { amount: "500" }, tolerance: "100" },
  limits: { max_action_amount: "5000" },
});
let client: Client;
const ids = { checking: "", card: "", brokerage: "" };

async function seed() {
  const { db } = owner;
  await db.execute(sql`TRUNCATE item, security CASCADE`);
  const [it] = await db
    .insert(item)
    .values({
      userId,
      source: "plaid",
      plaidItemId: "plaid-item-1",
      institutionName: "First Platypus Bank",
      transactionsCursor: "secret-cursor",
    })
    .returning();
  if (!it) throw new Error("no item");
  await db.insert(itemSecret).values({
    itemId: it.id,
    accessTokenCiphertext: Buffer.from("ciphertext"),
    keyVersion: 1,
  });
  const accounts = await db
    .insert(account)
    .values([
      {
        userId,
        itemId: it.id,
        name: "Checking",
        type: "depository",
        subtype: "checking",
        mask: "0000",
      },
      { userId, itemId: it.id, name: "Card", type: "credit", subtype: "credit card", mask: "3333" },
      { userId, itemId: it.id, name: "Brokerage", type: "investment", subtype: "brokerage" },
    ])
    .returning();
  const [checking, card, brokerage] = accounts.map((a) => a.id) as [string, string, string];
  Object.assign(ids, { checking, card, brokerage });

  const at = (s: string) => new Date(s);
  await db.insert(balanceSnapshot).values([
    {
      userId,
      accountId: checking,
      current: "1000.00",
      currency: "USD",
      asOf: at("2026-01-15T12:00:00Z"),
    },
    {
      userId,
      accountId: checking,
      current: "1500.00",
      currency: "USD",
      asOf: at("2026-02-15T12:00:00Z"),
    },
    {
      userId,
      accountId: card,
      current: "200.00",
      currency: "USD",
      asOf: at("2026-01-15T12:00:00Z"),
    },
    {
      userId,
      accountId: brokerage,
      current: "5000.00",
      currency: "USD",
      asOf: at("2026-02-01T12:00:00Z"),
    },
  ]);

  const t = (
    accountId: string,
    id: string,
    date: string,
    amount: string,
    name: string,
    categoryPrimary: string,
    extra: Partial<typeof transaction.$inferInsert> = {},
  ) => ({
    userId,
    accountId,
    plaidTransactionId: id,
    date,
    amount,
    currency: "USD",
    name,
    categoryPrimary,
    pending: false,
    ...extra,
  });
  await db.insert(transaction).values([
    t(checking, "t1", "2026-01-10", "-2000.00", "PAYROLL ACME", "INCOME"),
    t(checking, "t2", "2026-01-12", "45.50", "Blue Bottle", "FOOD_AND_DRINK", {
      merchantName: "Blue Bottle Coffee",
    }),
    t(card, "t3", "2026-01-20", "80.10", "Target", "GENERAL_MERCHANDISE"),
    t(checking, "t4", "2026-02-03", "300.00", "CARD PAYMENT", "LOAN_PAYMENTS", {
      categoryDetailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
    }),
    t(card, "t5", "2026-02-04", "-300.00", "Payment thank you", "TRANSFER_IN"),
    t(checking, "t6", "2026-02-05", "12.25", "Blue Bottle pending", "FOOD_AND_DRINK", {
      pending: true,
    }),
    t(checking, "t7", "2026-02-06", "99.99", "Removed", "FOOD_AND_DRINK", {
      removedAt: at("2026-02-07T00:00:00Z"),
    }),
  ]);

  await db.insert(security).values({ id: "sec-vti", name: "Vanguard Total", tickerSymbol: "VTI" });
  await db.insert(holding).values({
    userId,
    accountId: brokerage,
    securityId: "sec-vti",
    quantity: "10.5",
    institutionPrice: "300.00",
    institutionValue: "3150.00",
    costBasis: "2500.00",
    currency: "USD",
    asOf: at("2026-02-01T12:00:00Z"),
  });
  await db.insert(liability).values({
    userId,
    accountId: card,
    kind: "credit",
    aprPercentage: "24.99",
    lastStatementBalance: "180.00",
    minimumPayment: "25.00",
    nextPaymentDueDate: "2026-03-01",
    isOverdue: false,
    lastStatementIssueDate: "2026-01-25",
    lastPaymentDate: "2026-01-30",
    lastPaymentAmount: "180.00",
    asOf: at("2026-02-01T12:00:00Z"),
  });
  await activatePolicy(db, userId, policy);
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const [first] = res.content as { type: string; text: string }[];
  if (res.isError) throw new Error(first?.text);
  return JSON.parse(first?.text ?? "null");
}

beforeAll(async () => {
  await seed();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(agentDb, {
    proposer,
    loadPolicy: async () => policy,
    today: () => "2026-03-01",
  }).connect(serverTransport);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await agentDb.end();
  await proposer.end();
  await owner.close();
});

describe("agent database session", () => {
  it("runs as tidysum_agent, read-only", async () => {
    const { rows } = await agentDb.query(
      "select current_user as role, current_setting('transaction_read_only') as ro",
    );
    expect(rows[0]).toEqual({ role: "tidysum_agent", ro: "on" });
  });

  it("cannot read Plaid secrets or cursors", async () => {
    await expect(agentDb.query("select * from item_secret")).rejects.toThrow(/permission denied/);
    await expect(agentDb.query("select transactions_cursor from item")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("cannot read the user's phone number", async () => {
    await expect(agentDb.query("select phone_number from app_user")).rejects.toThrow(
      /permission denied/,
    );
    const { rows } = await agentDb.query("select investing_enabled from app_user");
    expect(rows).toHaveLength(1);
  });

  it("cannot write", async () => {
    await expect(
      agentDb.query("update transaction set amount = 0 where plaid_transaction_id = 't1'"),
    ).rejects.toThrow(/read-only transaction|permission denied/);
  });
});

describe("MCP tools", () => {
  it("lists read-only tools, plus proposals and reports on approved actions as the writes", async () => {
    const writes = [
      "create_proposal",
      "finish_action",
      "report_step",
      "schedule_action",
      "start_action",
      "stop_action",
      "pause_action",
      "order_actions",
      "owner_did_action",
      "reword_action",
      "revise_action",
      "withdraw_action",
      "set_account_job",
      "save_owner_note",
      "update_owner_note",
      "log_work",
      "report_tools",
      "start_check_in",
      "finish_check_in",
      "add_upcoming_money",
      "remove_upcoming_money",
      "add_watch",
      "check_watch",
      "stop_watch",
      "record_decision",
      "note_on_action",
      "add_reminder",
      "update_reminder",
      "add_account",
      "update_account",
      "remove_account",
      "import_transactions",
      "undo_import",
    ];
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_account",
      "add_reminder",
      "add_upcoming_money",
      "add_watch",
      "cash_flow_summary",
      "catch_up",
      "check_policy",
      "check_watch",
      "create_proposal",
      "finish_action",
      "finish_check_in",
      "get_action",
      "get_holdings",
      "get_instructions",
      "get_liabilities",
      "get_policy",
      "get_upcoming_money",
      "import_transactions",
      "list_accounts",
      "list_actions",
      "list_proposals",
      "list_styles",
      "list_watches",
      "log_work",
      "net_worth_history",
      "note_on_action",
      "order_actions",
      "owner_did_action",
      "owner_notes",
      "pause_action",
      "query_transactions",
      "record_decision",
      "remove_account",
      "remove_upcoming_money",
      "report_step",
      "report_tools",
      "revise_action",
      "reword_action",
      "save_owner_note",
      "schedule_action",
      "set_account_job",
      "start_action",
      "start_check_in",
      "stop_action",
      "stop_watch",
      "todays_work",
      "undo_import",
      "update_account",
      "update_owner_note",
      "update_reminder",
      "withdraw_action",
    ]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(!writes.includes(t.name));
    }
  });

  it("list_accounts returns each account's latest balance", async () => {
    const { accounts } = await call("list_accounts");
    const checking = accounts.find((a: { name: string }) => a.name === "Checking");
    expect(checking).toMatchObject({
      institution_name: "First Platypus Bank",
      item_status: "active",
      current_balance: "1500.0000",
      mask: "0000",
      job: null,
      job_by: null,
      keep: null,
    });
    expect(checking.balance_as_of).toMatch(/^2026-02-15 12:00:00/);
    expect(JSON.stringify(accounts)).not.toContain("secret-cursor");
  });

  it("the agent fills in account jobs, but never over the owner's words", async () => {
    const before = await call("todays_work");
    const ids = (before.account_jobs ?? []).map((a: { id: string }) => a.id);
    const { accounts } = await call("list_accounts");
    const checking = accounts.find((a: { name: string }) => a.name === "Checking");
    expect(ids).toContain(checking.id);

    expect(
      await call("set_account_job", { account_id: checking.id, job: " Bills  and paycheck " }),
    ).toEqual({ saved: true, account_id: checking.id, job: "Bills and paycheck", keep: null });
    // An everyday account kept open on purpose keeps a floor; leaving keep out keeps it.
    expect(
      await call("set_account_job", {
        account_id: checking.id,
        job: "Bills and paycheck; keeps what the bank needs to charge no fee",
        keep: "1500",
      }),
    ).toMatchObject({ saved: true, keep: "1500.00" });
    expect(
      await call("set_account_job", { account_id: checking.id, job: "Bills and paycheck" }),
    ).toMatchObject({ saved: true, keep: "1500.00" });
    // A figure in the job would go out of date: the page shows keep itself.
    await expect(
      call("set_account_job", { account_id: checking.id, job: "Keeps $1,500 for the fee" }),
    ).rejects.toThrow(/Leave out dollar amounts and percents/);
    const mine = (await call("list_accounts")).accounts.find(
      (a: { id: string }) => a.id === checking.id,
    );
    expect(mine).toMatchObject({ job: "Bills and paycheck", job_by: "agent" });
    expect(new Big(mine.keep).toFixed(2)).toBe("1500.00");
    expect(
      await call("set_account_job", {
        account_id: checking.id,
        job: "Bills and paycheck",
        keep: null,
      }),
    ).toMatchObject({ saved: true, keep: null });
    // A floor needs a job: clearing the job clears it too.
    await call("set_account_job", { account_id: checking.id, job: "Bills", keep: "200" });
    await call("set_account_job", { account_id: checking.id, job: null });
    const [cleared] = await owner.db.select().from(account).where(eq(account.id, checking.id));
    expect(cleared).toMatchObject({ job: null, keep: null });
    await call("set_account_job", { account_id: checking.id, job: "Bills and paycheck" });
    expect((await call("todays_work")).account_jobs ?? []).not.toContainEqual(
      expect.objectContaining({ id: checking.id }),
    );

    // The owner rewrites it: from then on it is theirs, and the database keeps the agent off it.
    await owner.db
      .update(account)
      .set({ job: "My bills", jobBy: "owner" })
      .where(eq(account.id, checking.id));
    const refused = await call("set_account_job", { account_id: checking.id, job: "Other" });
    expect(refused).toMatchObject({ saved: false });
    await expect(
      proposer.query("update account set job = 'x', job_by = 'agent' where id = $1", [checking.id]),
    ).resolves.toMatchObject({ rowCount: 0 });
    await expect(
      proposer.query("update account set name = 'x' where id = $1", [checking.id]),
    ).rejects.toThrow(/permission denied/);
    const [row] = await owner.db.select().from(account).where(eq(account.id, checking.id));
    expect(row).toMatchObject({ job: "My bills", jobBy: "owner" });

    await owner.db
      .update(account)
      .set({ job: null, jobBy: null })
      .where(eq(account.id, checking.id));
  });

  it("writes down an account the owner told the agent about, and keeps it up to date", async () => {
    const { account_id } = await call("add_account", {
      kind: "auto_loan",
      where: "Car Finance",
      balance: "9000",
      as_of: "2026-02-20",
      interest_rate: "7.5",
    });
    const mine = async () =>
      (await call("list_accounts")).accounts.find((a: { id: string }) => a.id === account_id);
    expect(await mine()).toMatchObject({ name: "Car loan", source: "csv", type: "loan" });
    await call("update_account", { account_id, interest_rate: "", minimum_payment: "300" });
    const [owed] = (await call("get_liabilities")).liabilities.filter(
      (l: { account_id: string }) => l.account_id === account_id,
    );
    expect(owed).toMatchObject({ apr_percentage: null, minimum_payment: "300.0000" });
    await call("update_account", { account_id, balance: "8700" });
    expect((await mine()).balance_as_of).toMatch(/^2026-03-01/);
    await expect(
      call("update_account", { account_id, balance: "1", as_of: "2026-01-01" }),
    ).rejects.toThrow(/newer/);
    await expect(
      call("add_account", { kind: "auto_loan", where: "car finance", balance: "9000" }),
    ).rejects.toThrow(/already added/);
    // A statement's date with no balance would make an old balance look new.
    await expect(
      call("update_account", { account_id, as_of: "2026-03-01", interest_rate: "7" }),
    ).rejects.toThrow(/give the balance too/);
    const { accounts } = await call("list_accounts");
    const linked = accounts.find((a: { source: string }) => a.source !== "csv");
    await expect(call("update_account", { account_id: linked.id, balance: "1" })).rejects.toThrow(
      /keeps this one up to date/,
    );
    await owner.db.delete(account).where(eq(account.id, account_id));
    await owner.db.delete(item).where(eq(item.institutionName, "Car Finance"));
  });

  it("adds a bank's file of transactions, asking only when something isn't clear", async () => {
    const { account_id } = await call("add_account", {
      kind: "credit_card",
      where: "Store Bank",
      balance: "50",
    });
    const dir = await mkdtemp(join(tmpdir(), "bank-file-"));
    const file = join(dir, "activity.csv");
    await writeFile(file, "Date,Description,Amount\n2026-02-01,SHOP,5.00\n2026-02-02,CAFE,-3.00");
    // One each way: which is the purchase?
    const asked = await call("import_transactions", { account_id, file });
    expect(asked).toMatchObject({ saved: false, rows_read: 2 });
    expect(asked.check).toMatch(/which way/);
    const said = await call("import_transactions", {
      account_id,
      file,
      amounts: "out_is_positive",
    });
    expect(said).toMatchObject({
      saved: true,
      added: 2,
      money_out: "5.00",
      from: "2026-02-01",
      to: "2026-02-02",
    });
    expect(said.first_rows).toHaveLength(2);
    // Turned around without taking the first back, they'd all be there twice.
    const turned = { account_id, file, amounts: "out_is_negative" };
    expect((await call("import_transactions", turned)).check).toMatch(/undo_import it/);
    expect(await call("undo_import", { account_id })).toMatchObject({ undone: true, removed: 2 });

    // Rows read off a PDF say which way each went.
    const rows =
      "date,description,money_out,money_in\n2026-02-01,SHOP,5.00,\n2026-02-02,REFUND,,3.00";
    const typed = await call("import_transactions", { account_id, csv: rows });
    expect(typed).toMatchObject({ saved: true, added: 2, money_out: "5.00", money_in: "3.00" });
    expect(typed.first_rows[1]).toEqual({
      date: "2026-02-02",
      description: "REFUND",
      money_in: "3.00",
    });

    // None of it is what the linked account shows for those days: another account's file?
    const [linked] = (await call("list_accounts")).accounts.filter(
      (a: { source: string; name: string }) => a.source !== "csv" && a.name === "Checking",
    );
    const txns = (await call("query_transactions", { account_ids: [linked.id] })).transactions;
    const day = txns[0].date;
    const other = ["Date,Description,Amount", ...[1, 2, 3].map((n) => `${day},X${n},-77.0${n}`)];
    const held = await call("import_transactions", {
      account_id: linked.id,
      csv: other.join("\n"),
    });
    expect(held).toMatchObject({ saved: false });
    expect(held.check).toMatch(/right account/);
    await expect(
      call("import_transactions", { account_id, csv: rows, amounts: "out_is_negative" }),
    ).rejects.toThrow(/by itself/);
    await expect(call("import_transactions", { account_id })).rejects.toThrow(/Give file or csv/);
    expect(await call("remove_account", { account_id })).toMatchObject({ removed: true });
  });

  it("query_transactions filters, hides removed rows and pages", async () => {
    const all = await call("query_transactions", {});
    expect(all.transactions.map((t: { name: string }) => t.name)).not.toContain("Removed");
    expect(all.transactions).toHaveLength(6);

    const coffee = await call("query_transactions", { search: "bottle", include_pending: false });
    expect(coffee.transactions).toEqual([
      expect.objectContaining({ date: "2026-01-12", amount: "45.5000", account_name: "Checking" }),
    ]);

    const jan = await call("query_transactions", { from: "2026-01-01", to: "2026-01-31" });
    expect(jan.transactions.map((t: { date: string }) => t.date)).toEqual([
      "2026-01-20",
      "2026-01-12",
      "2026-01-10",
    ]);

    const big = await call("query_transactions", {
      min_amount: "100",
      account_ids: [ids.checking],
    });
    expect(big.transactions.map((t: { name: string }) => t.name)).toEqual(["CARD PAYMENT"]);

    const p1 = await call("query_transactions", { limit: 4 });
    expect(p1.transactions).toHaveLength(4);
    expect(p1.next_offset).toBe(4);
    const p2 = await call("query_transactions", { limit: 4, offset: 4 });
    expect(p2.transactions).toHaveLength(2);
    expect(p2.next_offset).toBeNull();
  });

  it("treats search text as a literal, not a LIKE pattern", async () => {
    const r = await call("query_transactions", { search: "%" });
    expect(r.transactions).toHaveLength(0);
  });

  it("rejects malformed amounts and dates", async () => {
    await expect(call("query_transactions", { min_amount: "1e3" })).rejects.toThrow();
    await expect(call("query_transactions", { from: "Jan 1" })).rejects.toThrow();
  });

  it("cash_flow_summary leaves out transfers, card payments, pending and removed rows", async () => {
    const r = await call("cash_flow_summary", { from: "2026-01-01", to: "2026-02-28" });
    expect(r.groups).toEqual([
      {
        key: "2026-01",
        currency: "USD",
        inflow: "2000.0000",
        outflow: "125.6000",
        net: "1874.4000",
        transaction_count: 3,
      },
    ]);
    expect(r.totals).toEqual([expect.objectContaining({ net: "1874.4000" })]);

    const withTransfers = await call("cash_flow_summary", {
      from: "2026-02-01",
      to: "2026-02-28",
      exclude_transfers: false,
    });
    expect(withTransfers.groups).toEqual([
      expect.objectContaining({ key: "2026-02", inflow: "300.0000", outflow: "300.0000" }),
    ]);

    const byCategory = await call("cash_flow_summary", {
      from: "2026-01-01",
      to: "2026-02-28",
      group_by: "category",
    });
    expect(byCategory.groups.map((g: { key: string }) => g.key)).toEqual([
      "FOOD_AND_DRINK",
      "GENERAL_MERCHANDISE",
      "INCOME",
    ]);
  });

  it("net_worth_history uses the latest snapshot on or before each date", async () => {
    const r = await call("net_worth_history", { from: "2026-01-01", to: "2026-03-01" });
    expect(r.points).toEqual([
      {
        on_date: "2026-02-01",
        currency: "USD",
        assets: "6000.0000",
        liabilities: "200.0000",
        net_worth: "5800.0000",
        account_count: 3,
      },
      {
        on_date: "2026-03-01",
        currency: "USD",
        assets: "6500.0000",
        liabilities: "200.0000",
        net_worth: "6300.0000",
        account_count: 3,
      },
    ]);
  });

  it("net_worth_history caps daily ranges", async () => {
    await expect(
      call("net_worth_history", { from: "2020-01-01", to: "2026-01-01", interval: "day" }),
    ).rejects.toThrow(/limited/);
  });

  it("get_holdings and get_liabilities", async () => {
    const h = await call("get_holdings");
    expect(h.holdings).toEqual([
      expect.objectContaining({ ticker_symbol: "VTI", quantity: "10.5000000000" }),
    ]);
    expect(h.totals).toEqual([
      expect.objectContaining({ account_name: "Brokerage", total_value: "3150.0000" }),
    ]);
    const l = await call("get_liabilities");
    expect(l.liabilities).toEqual([
      expect.objectContaining({
        account_name: "Card",
        apr_percentage: "24.9900",
        current_balance: "200.0000",
        next_payment_due_date: "2026-03-01",
        last_statement_issue_date: "2026-01-25",
        last_payment_date: "2026-01-30",
        last_payment_amount: "180.0000",
      }),
    ]);
  });
});

describe("policy and proposals", () => {
  it("check_policy reports cash above the buffer from synced balances", async () => {
    const r = await call("check_policy");
    expect(r.policy_version).toBe(policy.versionId);
    const cash = r.findings.find((f: { check: string }) => f.check === "cash_buffer");
    // Above the 500 buffer both today (1,500) and on average over 90 days, read from the same
    // daily balances the Cash page averages.
    expect(cash.numbers).toMatchObject({ liquid: "1500.00", buffer: "500.00" });
    const average = new Big(cash.numbers.average);
    expect(average.lte("1500")).toBe(true);
    expect(cash).toMatchObject({ status: "action", amount: average.minus(500).toFixed(2) });
    expect(cash.numbers.cash_accounts).toEqual([
      expect.objectContaining({ id: ids.checking, spendable: "1500.00" }),
    ]);
  });

  it("the snapshot counts card interest actually charged over the last year", async () => {
    const charge = (id: string, date: string) => ({
      userId,
      accountId: ids.card,
      plaidTransactionId: id,
      date,
      amount: "4.12",
      name: "INTEREST CHARGE",
      categoryPrimary: "BANK_FEES",
      categoryDetailed: "BANK_FEES_INTEREST_CHARGE",
      pending: false,
    });
    await owner.db
      .insert(transaction)
      .values([charge("i1", "2026-02-10"), charge("i2", "2024-12-01")]);
    try {
      const s = await readSnapshot(agentDb, "2026-03-01");
      expect(s.liabilities[0]?.interest_charged_365d).toBe("4.1200");
      expect(s.investing_enabled).toBe(true);
    } finally {
      await owner.db
        .update(transaction)
        .set({ removedAt: new Date() })
        .where(sql`plaid_transaction_id in ('i1', 'i2')`);
    }
  });

  it("reads the allocation through the agent role, in percentages", async () => {
    const s = await readSnapshot(agentDb, "2026-03-01");
    expect(s.holdings[0]).toMatchObject({ security_id: "sec-vti", cost_basis: "2500.0000" });
    // The test policy has no target allocation.
    expect(await readAllocation(agentDb, undefined, "2026-03-01")).toEqual({
      state: "no_target",
      as_of: "2026-03-01",
      show_amounts: false,
    });
  });

  it("lets the agent read whether the user turned investment amounts on", async () => {
    await setShowInvestmentAmounts(owner.db, userId, true);
    try {
      expect(await readAllocation(agentDb, undefined, "2026-03-01")).toMatchObject({
        show_amounts: true,
      });
    } finally {
      await setShowInvestmentAmounts(owner.db, userId, false);
    }
    expect(await showsInvestmentAmounts(agentDb)).toBe(false);
  });

  it("keeps hand-entered holdings per user, readable by the agent", async () => {
    const catalog = await loadSecurityCatalogFile("catalog/securities.json");
    const t = {
      name: "TreasuryDirect",
      assetClass: "bonds",
      value: "30000.00",
      asOf: "2026-03-01",
    };
    await expect(
      setManualHolding(owner.db, catalog, userId, { ...t, assetClass: "beans" }),
    ).rejects.toThrow(/unknown asset class/);
    await expect(
      setManualHolding(owner.db, catalog, userId, { ...t, value: "30,000" }),
    ).rejects.toThrow(/decimal/);
    await setManualHolding(owner.db, catalog, userId, t);
    // Setting it again updates the one row.
    await setManualHolding(owner.db, catalog, userId, { ...t, value: "30100.50" });
    try {
      const s = await readSnapshot(agentDb, "2026-03-01");
      expect(s.manual_holdings).toEqual([
        expect.objectContaining({
          name: "TreasuryDirect",
          asset_class: "bonds",
          value: "30100.5000",
          as_of: "2026-03-01",
        }),
      ]);
      expect(await listManualHoldings(owner.db, userId)).toEqual([
        { name: "TreasuryDirect", assetClass: "bonds", asOf: "2026-03-01" },
      ]);
      await expect(agentDb.query("delete from manual_holding")).rejects.toThrow(
        /read-only transaction|permission denied/,
      );
    } finally {
      expect(await removeManualHolding(owner.db, userId, "TreasuryDirect")).toBe(true);
    }
    expect(await removeManualHolding(owner.db, userId, "TreasuryDirect")).toBe(false);
  });

  it("stores a valid proposal with its actions and an audit event", async () => {
    const created = await call("create_proposal", {
      title: "Pay the card",
      rationale: "Card statement is due; cash is 1000 above the buffer.",
      expected_annual_value: "49.98",
      finding_key: "card_statement:x",
      actions: [
        {
          kind: "payment",
          from_account_id: ids.checking,
          to_account_id: ids.card,
          amount: "200.00",
        },
      ],
    });
    expect(created).toMatchObject({
      state: "proposed",
      category: "card",
      validation: { violations: [] },
    });

    const { proposals } = await call("list_proposals", {});
    const p = proposals.find((x: { id: string }) => x.id === created.proposal_id);
    expect(p).toMatchObject({
      title: "Pay the card",
      source: "mcp:test",
      policy_version_id: policy.versionId,
      category: "card",
      expected_annual_value: "49.9800",
      finding_key: "card_statement:x",
    });
    expect(p.actions).toEqual([
      expect.objectContaining({
        kind: "payment",
        from_account: "Checking",
        to_account: "Card",
        amount: "200.0000",
      }),
    ]);
    const audit = await owner.db.execute(
      sql`select actor, event from audit_event where proposal_id = ${created.proposal_id}`,
    );
    expect(audit.rows).toEqual([{ actor: "mcp:test", event: "proposal.created" }]);
    const evidence = await owner.db.execute(
      sql`select data->'evidence' as e from audit_event where proposal_id = ${created.proposal_id}`,
    );
    const e = evidence.rows[0]?.e as { accounts: { id: string }[]; today: string };
    expect(e.today).toBe("2026-03-01");
    expect(e.accounts.map((a) => a.id)).toContain(ids.checking);
  });

  it("stores a proposal that breaks the buffer as blocked, with the reason", async () => {
    const created = await call("create_proposal", {
      title: "Sweep everything",
      rationale: "Move all checking into the brokerage.",
      actions: [
        {
          kind: "transfer",
          from_account_id: ids.checking,
          to_account_id: ids.brokerage,
          amount: "1200",
        },
      ],
    });
    expect(created.state).toBe("blocked");
    expect(created.validation.violations).toEqual([
      expect.stringMatching(/below the 500.00 buffer/),
    ]);
  });

  it("raises no warning about where a trade can run: the owner presses Submit anywhere", async () => {
    const created = await call("create_proposal", {
      title: "Sell a loser",
      rationale: "Book the loss.",
      actions: [
        {
          kind: "trade",
          from_account_id: ids.brokerage,
          side: "sell",
          symbol: "XYZ",
          amount: "10",
        },
      ],
    });
    expect(created.validation.warnings).toEqual([]);
  });

  it("says a sale of the whole position as all shares at today's value", async () => {
    const sell = (amount: string) =>
      call("create_proposal", {
        title: `Sell VTI ${amount}`,
        rationale: "Book the loss.",
        actions: [
          { kind: "trade", from_account_id: ids.brokerage, side: "sell", symbol: "VTI", amount },
        ],
      });
    // Written when VTI was worth more: today it's $3,150, so the sale is all of it.
    const all = await sell("4000");
    const part = await sell("1000");
    // Said outright: all of it, whatever the price does after.
    const whole = await call("create_proposal", {
      title: "Drop VTI",
      rationale: "Book the loss.",
      actions: [
        {
          kind: "trade",
          from_account_id: ids.brokerage,
          side: "sell",
          symbol: "VTI",
          amount: "2000",
          sell_all: true,
        },
      ],
    });
    // A price that rose a little since: the sale still means all of it.
    const scrap = await sell("3145");
    const { rows } = await agentDb.query<{
      name: string;
      mask: string | null;
      institution: string | null;
    }>(
      `select a.name, a.mask, i.institution_name as institution
         from account a join item i on i.id = a.item_id where a.id = $1`,
      [ids.brokerage],
    );
    const at = rows[0];
    // Named the way people say it: no owner's name or mask decoration, the bank and last digits.
    const where = at ? plainAccount(at.name, at.mask, at.institution) : "";
    expect(where).not.toContain(" - ");
    const listed = await listActions(agentDb, "2026-03-01");
    const steps = (id: string) =>
      [...listed.queue, ...listed.in_progress, ...listed.scheduled]
        .find((a) => a.id === id)
        ?.steps.map((x) => x.text);
    expect(steps(all.proposal_id)).toEqual([
      `Sell all shares of VTI in ${where} (about $3,150 today)`,
    ]);
    expect(steps(scrap.proposal_id)).toEqual([
      `Sell all shares of VTI in ${where} (about $3,150 today)`,
    ]);
    expect(steps(whole.proposal_id)).toEqual([
      `Sell all shares of VTI in ${where} (about $3,150 today)`,
    ]);
    expect(steps(part.proposal_id)).toEqual([`Sell $1,000 of VTI in ${where}`]);
    await owner.db.execute(
      sql`update proposal set state = 'dismissed' where id in (${all.proposal_id}, ${part.proposal_id}, ${scrap.proposal_id}, ${whole.proposal_id})`,
    );
  });

  it("lets the agent reword its own waiting action, and nothing else", async () => {
    const created = await call("create_proposal", {
      title: "Pay the card early",
      rationale: "Per rule 3, requested in chat on Nov 17, the owner should pay the card.",
      actions: [
        { kind: "payment", from_account_id: ids.checking, to_account_id: ids.card, amount: "50" },
      ],
    });
    const id = created.proposal_id;
    const reworded = await call("reword_action", {
      id,
      rationale: "Pay the card now so you owe no interest.\n\nIt saves about $1 a month.",
    });
    expect(reworded).toMatchObject({ title: "Pay the card early" });
    const row = await owner.db.execute(
      sql`select title, rationale, state from proposal where id = ${id}`,
    );
    expect(row.rows[0]).toEqual({
      title: "Pay the card early",
      rationale: "Pay the card now so you owe no interest.\n\nIt saves about $1 a month.",
      state: "proposed",
    });
    const audit = await owner.db.execute(
      sql`select data from audit_event where proposal_id = ${id} and event = 'action.reworded'`,
    );
    expect(audit.rows[0]?.data).toMatchObject({
      before: { rationale: expect.stringContaining("rule 3") },
      after: { rationale: expect.stringContaining("owe no interest") },
    });
    // Never the owner's yes, its days or a decided action, whatever it asks the database.
    for (const state of ["approved", "done", "confirmed"]) {
      await expect(proposer.query("update proposal set state = $1", [state])).rejects.toThrow(
        /row-level security/,
      );
    }
    await expect(proposer.query("update proposal set due_by = null")).rejects.toThrow(
      /permission denied/,
    );
    await owner.db.execute(sql`update proposal set state = 'dismissed' where id = ${id}`);
    await expect(call("reword_action", { id, title: "Something else" })).rejects.toThrow(
      /already decided/,
    );
    const { rowCount } = await proposer.query("update proposal set title = 'x' where id = $1", [
      id,
    ]);
    expect(rowCount).toBe(0);
  });

  it("lets the agent change what its waiting action does, or take it back, saying why", async () => {
    const pay = (amount: string) => ({
      kind: "payment",
      from_account_id: ids.checking,
      to_account_id: ids.card,
      amount,
    });
    const { proposal_id: id } = await call("create_proposal", {
      title: "Pay the card twice",
      rationale: "Two payments this week.",
      expected_annual_value: "20.00",
      actions: [pay("50"), pay("60")],
    });
    const find = async () =>
      (await listActions(agentDb, "2026-03-01")).queue.find((a) => a.id === id);
    expect((await find())?.change).toBeNull();
    const revised = await call("revise_action", {
      id,
      reason: "You already made the second payment.",
      title: "Pay the card",
      expected_annual_value: "10.00",
      actions: [pay("50")],
    });
    expect(revised).toMatchObject({ state: "proposed", title: "Pay the card" });
    const now = await find();
    expect(now?.steps.map((s) => s.text)).toEqual([expect.stringMatching(/^Pay \$50 from /)]);
    expect(now).toMatchObject({
      expected_annual_value: "10.00",
      change: {
        kind: "revised",
        actor: "mcp:test",
        note: "You already made the second payment.",
        settled: true,
      },
    });
    // The owner's page still showed the two payments: that yes isn't for this one.
    const yes = (seen?: number | null) =>
      approveProposal(owner.db, agentDb, userId, id, "2026-03-01", "admin", seen);
    expect(await yes(null)).toEqual({ approved: false, reason: "changed" });

    // Checked against the rules like a new one.
    const big = await call("revise_action", {
      id,
      reason: "Pay more.",
      actions: [pay("1400")],
    });
    expect(big.state).toBe("blocked");
    expect(big.validation.violations.length).toBeGreaterThan(0);
    await call("revise_action", { id, reason: "Back to fifty.", actions: [pay("50")] });

    await expect(call("revise_action", { id, reason: "Words only." })).rejects.toThrow(
      /all of this action's actions/,
    );
    await expect(
      call("revise_action", { id, reason: "x 123456789", actions: [pay("50")] }),
    ).rejects.toThrow(/account numbers/);

    expect(await call("withdraw_action", { id, reason: "You paid it yourself." })).toMatchObject({
      withdrawn: true,
    });
    expect(await find()).toBeUndefined();
    const { rows } = await owner.db.execute(
      sql`select actor, data from audit_event
           where proposal_id = ${id} and event = 'proposal.withdrawn'`,
    );
    expect(rows).toEqual([
      { actor: "mcp:test", data: { note: "You paid it yourself.", by_agent: true } },
    ]);
    await expect(call("withdraw_action", { id, reason: "Again." })).rejects.toThrow(
      /already decided/,
    );
    // Taking back an idea isn't the owner's no to it.
    const idea = await call("create_proposal", {
      title: "Pay the card, an idea",
      rationale: "One payment this week.",
      finding_key: "idea:test",
      actions: [pay("50")],
    });
    const state = async () => (await readIdeaActions(agentDb)).get("idea:test")?.state;
    expect(await state()).toBe("proposed");
    await call("withdraw_action", { id: idea.proposal_id, reason: "Not now." });
    expect(await state()).toBeUndefined();
  });

  it("leaves the owner's, Tidysum's and approved actions as they are", async () => {
    const { proposal_id: id } = await call("create_proposal", {
      title: "Pay the card again",
      rationale: "One payment this week.",
      actions: [
        { kind: "payment", from_account_id: ids.checking, to_account_id: ids.card, amount: "50" },
      ],
    });
    const tries = async (why: RegExp) => {
      await expect(call("withdraw_action", { id, reason: "Not needed." })).rejects.toThrow(why);
      await expect(
        call("revise_action", {
          id,
          reason: "Another amount.",
          actions: [
            {
              kind: "payment",
              from_account_id: ids.checking,
              to_account_id: ids.card,
              amount: "40",
            },
          ],
        }),
      ).rejects.toThrow(why);
      // Nor straight through the database.
      const gone = await proposer.query("delete from proposal_action where proposal_id = $1", [id]);
      expect(gone.rowCount).toBe(0);
      const taken = await proposer.query(
        "update proposal set state = 'dismissed', decided_at = now() where id = $1",
        [id],
      );
      expect(taken.rowCount).toBe(0);
      await expect(
        proposer.query(
          `insert into proposal_action (user_id, proposal_id, seq, kind, from_account_id,
             to_account_id, amount)
           values (tidysum_session_user(), $1, 9, 'transfer', $2, $3, 1)`,
          [id, ids.checking, ids.brokerage],
        ),
      ).rejects.toThrow(/row-level security/);
    };
    await owner.db.execute(sql`update proposal set source = 'owner' where id = ${id}`);
    await tries(/owner wrote/);
    await owner.db.execute(sql`update proposal set source = 'tidysum' where id = ${id}`);
    await tries(/Tidysum drafted/);
    await owner.db.execute(
      sql`update proposal set source = 'mcp:test', state = 'approved' where id = ${id}`,
    );
    await tries(/approved this action as it stands/);
    await owner.db.execute(sql`update proposal set state = 'dismissed' where id = ${id}`);
  });

  it("changes the steps of one it scheduled", async () => {
    const { id } = await call("schedule_action", {
      title: "Check the paycheck landed",
      rationale: "The paycheck should be in checking by now.",
      category: "cash",
      steps: [
        { text: "Look for the paycheck", by: "agent" },
        { text: "Move the rest to savings", by: "agent" },
      ],
      due_by: "2026-04-01",
    });
    await expect(
      call("revise_action", {
        id,
        reason: "Wrong list.",
        actions: [
          { kind: "payment", from_account_id: ids.checking, to_account_id: ids.card, amount: "5" },
        ],
      }),
    ).rejects.toThrow(/all of this action's steps/);
    await call("revise_action", {
      id,
      reason: "You moved the rest already.",
      steps: [{ text: "Look for the paycheck", by: "agent" }],
    });
    const listed = await listActions(agentDb, "2026-03-01");
    expect(listed.queue.find((a) => a.id === id)?.steps.map((s) => s.text)).toEqual([
      "Look for the paycheck",
    ]);
    await call("withdraw_action", { id, reason: "Done with it." });
  });

  it("takes a sale off a waiting action once the position is gone", async () => {
    const [sold] = await owner.db
      .insert(security)
      .values({ id: "sec-gone", name: "Gone Inc", tickerSymbol: "GONE" })
      .returning();
    const position = {
      userId,
      accountId: ids.brokerage,
      securityId: sold?.id ?? "",
      quantity: "3",
      institutionPrice: "3.00",
      institutionValue: "9.00",
      currency: "USD",
      asOf: new Date(),
    };
    await owner.db.insert(holding).values(position);
    const sell = (symbol: string) => ({
      kind: "trade",
      from_account_id: ids.brokerage,
      side: "sell",
      symbol,
      amount: "9",
      sell_all: true,
    });
    const make = async (title: string, symbols: string[]) =>
      (
        await call("create_proposal", {
          title,
          rationale: "Book the losses.",
          actions: symbols.map(sell),
        })
      ).proposal_id as string;
    const both = await make("Sell two losers", ["VTI", "GONE"]);
    const one = await make("Sell one loser", ["GONE"]);
    // Never seen held here: nothing says it was sold.
    const unseen = await make("Sell something else", ["ELSE"]);
    const hours = (n: number) => new Date(Date.now() + n * 3_600_000);
    const pass = (at: number) => dropSoldSales(owner.db, agentDb, userId, "2026-03-01", hours(at));
    const [from] = await owner.db
      .select({ itemId: account.itemId })
      .from(account)
      .where(eq(account.id, ids.brokerage));
    const bank = eq(item.id, from?.itemId ?? "");
    const [before] = await owner.db.select().from(item).where(bank);
    const synced = (at: number) =>
      owner.db
        .update(item)
        .set({ source: "plaid", lastSyncedAt: hours(at) })
        .where(bank);
    // A sync, then the pass after it.
    const drop = async (at: number) => {
      await synced(at);
      return pass(at);
    };
    expect(await drop(0)).toBe(0);
    const gone = async () => (await readSoldSales(agentDb)).map((s) => [s.proposal_id, s.symbol]);
    expect(await gone()).toEqual([]);

    // Its ticker missing from one sync: still the same holding.
    const ticker = (tickerSymbol: string | null) =>
      owner.db.update(security).set({ tickerSymbol }).where(eq(security.id, "sec-gone"));
    await ticker(null);
    expect(await gone()).toEqual([]);
    await ticker("GONE");

    // Missing from a sync and back in the next: nothing comes off, however long after.
    const remove = () => owner.db.delete(holding).where(eq(holding.securityId, "sec-gone"));
    await remove();
    expect(await gone()).toEqual([
      [both, "GONE"],
      [one, "GONE"],
    ]);
    expect(await drop(1)).toBe(0);
    await owner.db.insert(holding).values(position);
    expect(await drop(2)).toBe(0);
    await remove();
    expect(await drop(26)).toBe(0);
    expect(await drop(49)).toBe(0);
    // Its bank stopped syncing: the days since say nothing.
    expect(await pass(200)).toBe(0);
    // Revised while it's missing, the sale still in it.
    await call("revise_action", {
      id: one,
      reason: "Clearer steps.",
      actions: [sell("GONE")],
    });
    // Gone for a day of syncs: sold.
    expect(await drop(51)).toBe(2);
    expect(await drop(52)).toBe(0);
    const { queue } = await listActions(agentDb, "2026-03-01");
    const left = queue.find((a) => a.id === both);
    expect(left?.actions.map((a) => a.symbol)).toEqual(["VTI"]);
    expect(left?.change).toMatchObject({
      kind: "sale_dropped",
      actor: "tidysum",
      note: "You no longer hold GONE in Brokerage, so that sale came off.",
      settled: false,
    });
    expect(queue.some((a) => a.id === one)).toBe(false);
    expect(queue.find((a) => a.id === unseen)?.actions).toHaveLength(1);
    // Its agent goes over its words.
    await call("reword_action", { id: both, title: "Sell one loser of two" });
    const after = await listActions(agentDb, "2026-03-01");
    expect(after.queue.find((a) => a.id === both)?.change?.settled).toBe(true);

    // A sync that missed the whole account's holdings isn't a sale.
    const kept = await owner.db
      .delete(holding)
      .where(eq(holding.accountId, ids.brokerage))
      .returning();
    expect(await readSoldSales(agentDb)).toEqual([]);
    await owner.db.insert(holding).values(kept);
    for (const id of [both, unseen]) await call("withdraw_action", { id, reason: "Test over." });
    await owner.db
      .update(item)
      .set({ source: before?.source, lastSyncedAt: before?.lastSyncedAt })
      .where(bank);
  });

  it("rejects malformed actions before they reach the database", async () => {
    await expect(
      call("create_proposal", {
        title: "Bad",
        rationale: "Trade without a symbol.",
        actions: [{ kind: "trade", from_account_id: ids.brokerage, side: "buy", amount: "10" }],
      }),
    ).rejects.toThrow(/side and symbol/);
    await expect(
      call("create_proposal", {
        title: "Bad",
        rationale: "Negative amount here.",
        actions: [
          { kind: "payment", from_account_id: ids.checking, to_account_id: ids.card, amount: "-5" },
        ],
      }),
    ).rejects.toThrow();
  });

  it("the proposer role can insert but never change what was decided or delete one", async () => {
    // Only its own waiting suggestions, and only with the day it took one back.
    await expect(proposer.query("update proposal set state = 'dismissed'")).rejects.toThrow(
      /row-level security/,
    );
    await expect(proposer.query("delete from audit_event")).rejects.toThrow(/permission denied/);
    await expect(proposer.query("update item set status = 'active'")).rejects.toThrow(
      /permission denied/,
    );
    await expect(proposer.query("select * from item_secret")).rejects.toThrow(/permission denied/);
    await expect(
      agentDb.query("insert into audit_event (actor, event, data) values ('x', 'y', '{}')"),
    ).rejects.toThrow(/read-only|permission denied/);
  });

  it("the audit log is append-only even for the owner", async () => {
    await expect(owner.db.execute(sql`update audit_event set actor = 'x'`)).rejects.toThrow();
    await expect(owner.db.execute(sql`delete from audit_event`)).rejects.toThrow();
  });
});

describe("tenant isolation", () => {
  const tables = [
    "item",
    "account",
    "balance_snapshot",
    "transaction",
    "holding",
    "liability",
    "sync_run",
    "policy_version",
    "proposal",
    "proposal_action",
    "audit_event",
    "card_assignment",
    "added_card",
    "removed_card",
    "deposit_choice",
    "action_order",
    "misallocation",
    "manual_holding",
    "financial_plan",
    "ira_year",
  ];

  async function withOtherUser(fn: (other: string) => Promise<void>) {
    const other = await createUser(owner.db, "Someone else");
    try {
      await fn(other);
    } finally {
      await owner.db.delete(appUser).where(eq(appUser.id, other));
    }
  }

  it("this user's data is there to see", async () => {
    const { rows } = await agentDb.query("select count(*)::int as n from account");
    expect(rows[0]).toEqual({ n: 3 });
  });

  it("another user's agent session sees none of it", async () => {
    await withOtherUser(async (other) => {
      const otherDb = connectAgent(inject("databaseUrl"), other);
      try {
        for (const table of tables) {
          const { rows } = await otherDb.query(`select count(*)::int as n from ${table}`);
          expect(rows[0], table).toEqual({ n: 0 });
        }
        const users = await otherDb.query("select id from app_user");
        expect(users.rows).toEqual([{ id: other }]);
      } finally {
        await otherDb.end();
      }
    });
  });

  it("a session without a user sees nothing", async () => {
    const url = new URL(inject("databaseUrl"));
    url.searchParams.set("options", "-c role=tidysum_agent");
    const anon = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      for (const table of tables) {
        const { rows } = await anon.query(`select count(*)::int as n from ${table}`);
        expect(rows[0], table).toEqual({ n: 0 });
      }
    } finally {
      await anon.end();
    }
  });

  it("another user can't propose moving this user's money", async () => {
    await withOtherUser(async (other) => {
      await activatePolicy(owner.db, other, policy);
      const otherProposer = connectProposer(inject("databaseUrl"), other);
      try {
        await expect(
          createProposal(
            otherProposer,
            policy,
            {
              title: "Take it",
              rationale: "Not my account.",
              actions: [
                {
                  kind: "transfer",
                  from_account_id: ids.checking,
                  to_account_id: ids.brokerage,
                  amount: "10",
                },
              ],
            },
            "mcp:other",
            "2026-03-01",
          ),
        ).rejects.toThrow(/foreign key/);
        await expect(
          otherProposer.query(
            `insert into audit_event (user_id, actor, event, data) values ($1, 'x', 'y', '{}')`,
            [userId],
          ),
        ).rejects.toThrow(/row-level security/);
      } finally {
        await otherProposer.end();
      }
    });
  });

  it("user ids in the connection options are validated", () => {
    expect(() => connectAgent(inject("databaseUrl"), "x -c role=postgres")).toThrow(
      /not a user id/,
    );
  });
});

describe("HTTP /mcp", () => {
  const ADMIN = "admin password that is long enough 0123";
  const MCP = "agent token that is long enough 0123456";
  const plaid = new FakePlaid();
  const cipher = new TokenCipher(randomBytes(32).toString("base64"));
  const app = createApp({
    db: owner.db,
    plaid,
    cipher,
    scheduler: new SyncScheduler(owner.db, plaid, cipher),
    verifier: new PlaidWebhookVerifier(plaid),
    adminToken: ADMIN,
    daysRequested: 730,
    userId,
    agentDb,
    mcp: { token: MCP },
  });
  const rpc = (body: unknown, authorization?: string) =>
    app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify(body),
    });
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  it("needs the MCP token, and the admin password doesn't work", async () => {
    expect((await rpc(listTools)).status).toBe(401);
    expect((await rpc(listTools, "Bearer wrong")).status).toBe(401);
    const basic = `Basic ${Buffer.from(`owner:${ADMIN}`).toString("base64")}`;
    expect((await rpc(listTools, basic)).status).toBe(401);
  });

  it("the MCP token doesn't open the admin API", async () => {
    const res = await app.request("/api/items", { headers: { Authorization: `Bearer ${MCP}` } });
    expect(res.status).toBe(401);
  });

  it("offers investment-miner's research only when the owner runs it", async () => {
    const toolsWith = async (research: AppDeps["research"]) => {
      const withProducts = createApp({
        db: owner.db,
        plaid,
        cipher,
        scheduler: new SyncScheduler(owner.db, plaid, cipher),
        verifier: new PlaidWebhookVerifier(plaid),
        adminToken: ADMIN,
        daysRequested: 730,
        userId,
        agentDb,
        mcp: { token: MCP, products: { loadCatalog: async () => ({ version: 1, products: [] }) } },
        ...(research ? { research } : {}),
      });
      const res = await withProducts.request("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${MCP}`,
        },
        body: JSON.stringify(listTools),
      });
      const body = (await res.json()) as { result: { tools: { name: string }[] } };
      return body.result.tools.map((t) => t.name);
    };
    const miner = {
      status: async () => ({ state: "idle" as const, last: null }),
      start: async () => ({ state: "running" as const }),
    } as unknown as NonNullable<AppDeps["research"]>;
    const without = await toolsWith(undefined);
    expect(without).toContain("compare_products");
    expect(without).not.toContain("get_research_candidates");
    expect(await toolsWith(miner)).toContain("get_research_candidates");
  });

  it("serves tools to an authenticated agent", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_accounts", arguments: {} },
      },
      `Bearer ${MCP}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { content: { text: string }[] } };
    const { accounts } = JSON.parse(body.result.content[0]?.text ?? "{}");
    expect(accounts).toHaveLength(3);
  });

  it("lists proposals on the admin API and dismisses one, with an audit event", async () => {
    const basic = `Basic ${Buffer.from(`owner:${ADMIN}`).toString("base64")}`;
    const list = await app.request("/api/proposals", { headers: { Authorization: basic } });
    const { proposals } = (await list.json()) as { proposals: { id: string; state: string }[] };
    const open = proposals.find((p) => p.state === "proposed");
    if (!open) throw new Error("no open proposal");
    const post = (path: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Authorization: basic,
          Origin: "http://localhost",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
    expect((await post(`/api/proposals/${open.id}/dismiss`)).status).toBe(200);
    expect((await post(`/api/proposals/${open.id}/dismiss`)).status).toBe(404);
    const audit = await owner.db.execute(
      sql`select actor, event from audit_event where proposal_id = ${open.id} order by id`,
    );
    expect(audit.rows.map((r) => r.event)).toEqual(["proposal.created", "proposal.dismissed"]);
  });

  it("No thanks with a reason tells the owner's agent why; Not now is gone", async () => {
    const basic = `Basic ${Buffer.from(`owner:${ADMIN}`).toString("base64")}`;
    const list = await app.request("/api/proposals", { headers: { Authorization: basic } });
    const { proposals } = (await list.json()) as {
      proposals: { id: string; state: string; title: string }[];
    };
    const open = proposals.find((p) => p.state === "proposed");
    if (!open) throw new Error("no open proposal");
    const post = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: {
          Authorization: basic,
          Origin: "http://localhost",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    expect((await post(`/api/proposals/${open.id}/snooze`, {})).status).toBe(404);
    // Account numbers and codes never go into a note.
    expect(
      (await post(`/api/proposals/${open.id}/dismiss`, { reason: "card 4111111111111111" })).status,
    ).toBe(409);
    expect(
      (await post(`/api/proposals/${open.id}/dismiss`, { reason: "x".repeat(301) })).status,
    ).toBe(400);
    const res = await post(`/api/proposals/${open.id}/dismiss`, {
      reason: "  I'm closing that account soon ",
    });
    expect(res.status).toBe(200);
    const audit = await owner.db.execute(
      sql`select actor, event, data from audit_event where proposal_id = ${open.id} order by id`,
    );
    expect(audit.rows.map((r) => r.event)).toEqual([
      "proposal.created",
      "proposal.dismissed",
      "owner.note",
    ]);
    expect(audit.rows[1]?.data).toEqual({ reason: "I'm closing that account soon" });
    const notes = await listNotes(agentDb);
    expect(notes[0]).toMatchObject({
      saved_by: "admin",
      open: true,
      text: `Said no to "${open.title}" (action ${open.id}) on the Actions page. Why: I'm closing that account soon`,
    });
  });

  describe("approving a proposal on the admin API", () => {
    const basic = `Basic ${Buffer.from(`owner:${ADMIN}`).toString("base64")}`;
    const post = (path: string, body: object = {}) =>
      app.request(path, {
        method: "POST",
        headers: {
          Authorization: basic,
          Origin: "http://localhost",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const propose = (amount: string) =>
      call("create_proposal", {
        title: "Move cash above the buffer",
        rationale: "Checking holds 1000 above the 500 buffer.",
        actions: [
          {
            kind: "transfer",
            from_account_id: ids.checking,
            to_account_id: ids.brokerage,
            amount,
          },
        ],
      });
    const events = async (id: string) =>
      (
        await owner.db.execute(
          sql`select event from audit_event where proposal_id = ${id} order by id`,
        )
      ).rows.map((r) => r.event);

    it("only counts for the version the page showed", async () => {
      const { proposal_id: id } = await propose("400");
      const { actions } = (
        await owner.db.execute(
          sql`select data->'actions' as actions from audit_event where proposal_id = ${id}`,
        )
      ).rows[0] as { actions: { amount: string }[] };
      await call("revise_action", {
        id,
        reason: "A bit less.",
        actions: actions.map((a) => ({ ...a, amount: "300" })),
      });
      const stale = await post(`/api/proposals/${id}/approve`, { change: null });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: expect.stringMatching(/just changed/) });
      const listed = await listActions(agentDb, "2026-03-01");
      const change = listed.queue.find((a) => a.id === id)?.change?.id;
      expect((await post(`/api/proposals/${id}/approve`, { change })).status).toBe(200);
      await owner.db.execute(sql`update proposal set state = 'dismissed' where id = ${id}`);
    });

    it("re-checks it, records the approval with evidence, and moves nothing", async () => {
      const { proposal_id: id } = await propose("400");
      const res = await post(`/api/proposals/${id}/approve`);
      expect(res.status).toBe(200);
      expect((await post(`/api/proposals/${id}/approve`)).status).toBe(404);
      const [row] = (
        await owner.db.execute(sql`select state, decided_at from proposal where id = ${id}`)
      ).rows;
      expect(row?.state).toBe("approved");
      expect(row?.decided_at).not.toBeNull();
      expect(await events(id)).toEqual(["proposal.created", "proposal.approved"]);
      const [ev] = (
        await owner.db.execute(
          sql`select data from audit_event where proposal_id = ${id} and event = 'proposal.approved'`,
        )
      ).rows as { data: { policy_version: string; evidence: { accounts: unknown[] } } }[];
      expect(ev?.data.policy_version).toBe(policy.versionId);
      expect(ev?.data.evidence.accounts.length).toBeGreaterThan(0);
      // Taking it back is a dismissal.
      expect((await post(`/api/proposals/${id}/dismiss`)).status).toBe(200);
    });

    it("withdrawing an approval puts the action back to approve, run reset, finding kept", async () => {
      const { proposal_id: id } = await propose("400");
      // Nothing to withdraw before a yes.
      expect((await post(`/api/proposals/${id}/unapprove`)).status).toBe(404);
      expect((await post(`/api/proposals/${id}/approve`)).status).toBe(200);
      expect((await post(`/api/proposals/${id}/unapprove`)).status).toBe(200);
      expect((await post(`/api/proposals/${id}/unapprove`)).status).toBe(404);
      const [row] = (
        await owner.db.execute(sql`select state, decided_at from proposal where id = ${id}`)
      ).rows;
      expect(row?.state).toBe("proposed");
      expect(row?.decided_at).toBeNull();
      expect(await events(id)).toEqual([
        "proposal.created",
        "proposal.approved",
        "proposal.unapproved",
        "action.revised",
      ]);
      // It can be approved again.
      expect((await post(`/api/proposals/${id}/approve`)).status).toBe(200);
    });

    it("refuses a blocked proposal", async () => {
      const { proposal_id: id, state } = await propose("1200");
      expect(state).toBe("blocked");
      expect((await post(`/api/proposals/${id}/approve`)).status).toBe(404);
    });

    it("refuses one the rules block now, and keeps it open", async () => {
      const { proposal_id: id, state } = await propose("900");
      expect(state).toBe("proposed");
      // Checking drops after the proposal was made: 900 would now cut into the buffer.
      const [b] = await owner.db
        .insert(balanceSnapshot)
        .values({
          userId,
          accountId: ids.checking,
          current: "1000.00",
          currency: "USD",
          asOf: new Date("2026-02-20T12:00:00Z"),
        })
        .returning();
      try {
        const res = await post(`/api/proposals/${id}/approve`);
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toMatch(/buffer/);
        const [row] = (await owner.db.execute(sql`select state from proposal where id = ${id}`))
          .rows;
        expect(row?.state).toBe("proposed");
        expect(await events(id)).toEqual(["proposal.created", "proposal.approval_refused"]);
      } finally {
        if (b) await owner.db.delete(balanceSnapshot).where(eq(balanceSnapshot.id, b.id));
      }
    });
  });

  it("is off unless configured", async () => {
    const off = createApp({
      db: owner.db,
      plaid,
      cipher,
      scheduler: new SyncScheduler(owner.db, plaid, cipher),
      verifier: new PlaidWebhookVerifier(plaid),
      adminToken: ADMIN,
      daysRequested: 730,
      userId,
      agentDb,
    });
    const res = await off.request("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${MCP}` },
    });
    expect(res.status).toBe(401);
  });
});
