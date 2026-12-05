import Big from "big.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import { account, appUser, balanceSnapshot, item, transaction } from "../src/db/schema.js";
import { connectAgent } from "../src/mcp/agentDb.js";
import { addDays, readAverageBalances, restartDay } from "../src/policy/balances.js";
import { readCashAccounts } from "../src/products/compare.js";

// The usual balance starts again once most of an account's money moves out in one transfer, so
// the Cash page doesn't keep pricing interest on money that's gone.
const owner = connect(inject("databaseUrl"));
const [u] = await owner.db
  .insert(appUser)
  .values({ displayName: "Usual balance test" })
  .returning({ id: appUser.id });
if (!u) throw new Error("no user");
const userId = u.id;
const agentDb = connectAgent(inject("databaseUrl"), userId);
const today = new Date().toISOString().slice(0, 10);
const ids = { posted: "", pending: "", steady: "" };

beforeAll(async () => {
  const [it] = await owner.db
    .insert(item)
    .values({ userId, source: "plaid", plaidItemId: "usual-item", institutionName: "Big Bank" })
    .returning();
  if (!it) throw new Error("no item");
  const rows = await owner.db
    .insert(account)
    .values(
      ["Posted", "Pending", "Steady"].map((name) => ({
        userId,
        itemId: it.id,
        name,
        type: "depository",
        subtype: "checking",
      })),
    )
    .returning();
  const [posted, pending, steady] = rows.map((r) => r.id) as [string, string, string];
  Object.assign(ids, { posted, pending, steady });
  await owner.db.insert(balanceSnapshot).values([
    // The transfer has posted: the bank shows what's left.
    { userId, accountId: posted, current: "100.00", available: "100.00", asOf: new Date() },
    // Still pending: the current balance leaves it out, the available one doesn't.
    { userId, accountId: pending, current: "8000.00", available: "100.00", asOf: new Date() },
    { userId, accountId: steady, current: "8000.00", available: "8000.00", asOf: new Date() },
  ]);
  let n = 0;
  const t = (
    accountId: string,
    date: string,
    amount: string,
    primary: string,
    pending = false,
  ) => ({
    userId,
    accountId,
    plaidTransactionId: `usual-${++n}`,
    date,
    amount,
    name: "x",
    categoryPrimary: primary,
    categoryDetailed: `${primary}_ACCOUNT_TRANSFER`,
    pending,
  });
  const old = addDays(today, -120);
  await owner.db.insert(transaction).values([
    // History older than the window, so every day is rebuilt from transactions.
    t(posted, old, "-10.00", "TRANSFER_IN"),
    t(pending, old, "-10.00", "TRANSFER_IN"),
    t(steady, old, "-10.00", "TRANSFER_IN"),
    t(posted, addDays(today, -1), "7900.00", "TRANSFER_OUT"),
    t(pending, today, "7900.00", "TRANSFER_OUT", true),
    // A big card payment isn't money moving away: the cycle goes on.
    t(steady, addDays(today, -1), "5000.00", "LOAN_PAYMENTS"),
  ]);
});

afterAll(async () => {
  await agentDb.end();
  await owner.close();
});

describe("usual balance", () => {
  it("finds the last transfer that took most of the balance", () => {
    const b = (v: string[]) =>
      new Map(v.map((x, i) => [addDays("2026-12-01", i), new Big(x)] as [string, Big]));
    const out = (day: string, amt: string) => new Map([[day, new Big(amt)]]);
    expect(restartDay(b(["8000", "100", "100"]), out("2026-12-02", "7900"))).toBe("2026-12-02");
    expect(restartDay(b(["8000", "5000", "5000"]), out("2026-12-02", "3000"))).toBeNull();
    // A paycheck lands and part of it is swept away the same day: what's left is more.
    expect(restartDay(b(["1000", "3000", "3000"]), out("2026-12-02", "2000"))).toBeNull();
    // A day without a closing balance reads the next one known.
    expect(restartDay(new Map([["2026-12-05", new Big("50")]]), out("2026-12-03", "6000"))).toBe(
      "2026-12-03",
    );
  });

  it("starts again after a transfer that took most of it, posted or pending", async () => {
    const avg = await readAverageBalances(agentDb, today, [ids.posted, ids.pending, ids.steady]);
    expect(avg.get(ids.posted)).toMatchObject({
      balance_since: addDays(today, -1),
      balance_days: 2,
    });
    expect(Number(avg.get(ids.posted)?.average_balance)).toBe(100);
    expect(avg.get(ids.pending)).toMatchObject({ balance_since: today, balance_days: 1 });
    expect(Number(avg.get(ids.pending)?.average_balance)).toBe(100);
    expect(avg.get(ids.steady)?.balance_since).toBeUndefined();
    expect(Number(avg.get(ids.steady)?.average_balance)).toBeGreaterThan(8000);
  });

  it("starts again on snapshots too, for an account linked recently", async () => {
    const [it] = await owner.db
      .insert(item)
      .values({ userId, source: "plaid", plaidItemId: "usual-new", institutionName: "New Bank" })
      .returning();
    if (!it) throw new Error("no item");
    const [acct] = await owner.db
      .insert(account)
      .values({ userId, itemId: it.id, name: "New", type: "depository", subtype: "savings" })
      .returning();
    if (!acct) throw new Error("no account");
    const day = (n: number) => new Date(Date.now() - n * 86_400_000);
    await owner.db.insert(balanceSnapshot).values([
      { userId, accountId: acct.id, current: "8000.00", asOf: day(3) },
      { userId, accountId: acct.id, current: "8000.00", asOf: day(2) },
      { userId, accountId: acct.id, current: "100.00", asOf: day(1) },
    ]);
    await owner.db.insert(transaction).values({
      userId,
      accountId: acct.id,
      plaidTransactionId: "usual-new-1",
      date: day(1).toISOString().slice(0, 10),
      amount: "7900.00",
      name: "x",
      categoryPrimary: "TRANSFER_OUT",
      categoryDetailed: "TRANSFER_OUT_ACCOUNT_TRANSFER",
      pending: false,
    });
    const avg = (await readAverageBalances(agentDb, today, [acct.id])).get(acct.id);
    expect(avg).toMatchObject({
      balance_since: day(1).toISOString().slice(0, 10),
      balance_days: 1,
    });
    expect(Number(avg?.average_balance)).toBe(100);
  });

  it("prices the Cash page on what's left", async () => {
    const cash = Object.fromEntries((await readCashAccounts(agentDb, today)).map((a) => [a.id, a]));
    expect(Number(cash[ids.pending]?.average_balance)).toBe(100);
    expect(cash[ids.pending]?.balance_since).toBe(today);
  });
});
