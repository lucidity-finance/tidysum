import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import {
  account,
  appUser,
  auditEvent,
  balanceSnapshot,
  item,
  proposal,
  transaction,
} from "../src/db/schema.js";
import { connectAgent } from "../src/mcp/agentDb.js";
import { findArrivals, type Look } from "../src/policy/arrivals.js";
import { readOnItsWay } from "../src/policy/onItsWay.js";
import { loadPolicyFile } from "../src/policy/policy.js";
import { readSnapshot } from "../src/policy/snapshot.js";
import { activatePolicy, loadActivePolicy } from "../src/policy/store.js";
import { readCashAccounts } from "../src/products/compare.js";

// A whole balance the owner moved themselves: the brokerage shows it, the bank doesn't show it
// leaving yet.
const now = new Date("2031-05-20T12:00:00Z");
const day = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString();

type Row = [days: number, current: string, available: string | null];
const looks = (id: string, type: string, rows: Row[]): Look[] =>
  rows.map(([at, current, available]) => ({
    account_id: id,
    name: id,
    type,
    at: day(at),
    current,
    available,
  }));
const broker = (...rows: Row[]) => looks("broker", "investment", rows);
const bank = (cash: string, id = "bank", at = -1.5) =>
  looks(id, "depository", [
    [-9, cash, cash],
    [at, cash, null],
  ]);
const found = (...all: Look[][]) =>
  findArrivals(all.flat(), now).map((a) => [a.account_id, a.amount.toFixed(2), a.to]);

const grew = broker([-2, "50000.00", "10.00"], [-1, "52345.67", "2355.67"]);
const it2345 = [["bank", "2345.67", "broker"]];

describe("a brokerage's cash rising", () => {
  it("left the bank account that held exactly it, and nothing else", () => {
    expect(found(grew, bank("2345.67"))).toEqual(it2345);
    // With another account beside it, before and after the bank shows it leaving: always that one.
    expect(found(grew, bank("2345.67"), bank("9000.00", "other"))).toEqual(it2345);
    const posted = looks("bank", "depository", [[-0.5, "0.00", "0.00"]]);
    expect(found(grew, [...bank("2345.67"), ...posted], bank("9000.00", "other"))).toEqual(it2345);
    // A part of a balance, or a cent off: not known where it came from.
    expect(found(grew, bank("9000.00"))).toEqual([]);
    expect(found(grew, bank("2345.68"))).toEqual([]);
    // Two accounts held it.
    expect(found(grew, bank("2345.67"), bank("2345.67", "twin"))).toEqual([]);
    // The bank's balance is from too long before.
    expect(found(grew, looks("bank", "depository", [[-7, "2345.67", null]]))).toEqual([]);
    // What a pending charge holds can't be moved.
    expect(found(grew, looks("bank", "depository", [[-1.5, "2400.00", "2345.67"]]))).toEqual(
      it2345,
    );
  });

  it("is known by the total alone, when the connection gives no cash", () => {
    const totals = broker([-2, "50000.00", null], [-1, "52345.67", null]);
    expect(found(totals, bank("2345.67"))).toEqual(it2345);
    expect(found(totals, bank("2300.00"))).toEqual([]);
  });

  it("is known through fractions of a cent", () => {
    const odd = broker([-2, "50000.00", "10.00"], [-1, "52345.67", "2355.6699"]);
    expect(found(odd, bank("2345.67"))).toEqual(it2345);
  });

  it("isn't a sale, however the market moves meanwhile", () => {
    const sale = broker([-2, "50000.00", "10.00"], [-1, "50300.00", "2355.67"]);
    expect(found(sale, bank("2345.67"))).toEqual([]);
    const busy = broker([-2, "50000.00", "10.00"], [-1, "51800.00", "2355.67"]);
    expect(found(busy, bank("2345.67"))).toEqual(it2345);
  });

  it("says nothing of a round amount, which could come from any account", () => {
    const round = broker([-2, "50000.00", "10.00"], [-1, "52000.00", "2010.00"]);
    expect(found(round, bank("2000.00"))).toEqual([]);
    const small = broker([-2, "50000.00", "10.00"], [-1, "50250.00", "260.00"]);
    expect(found(small, bank("250.00"))).toEqual([]);
  });

  it("isn't money from the bank when it was there before, went back or came from a broker", () => {
    const back = broker(
      [-3, "52345.67", "2355.67"],
      [-2, "50000.00", "10.00"],
      [-1, "52345.67", "2355.67"],
    );
    expect(found(back, bank("2345.67"))).toEqual([]);
    const returned = [...grew, ...broker([-0.5, "50400.00", "10.00"])];
    expect(found(returned, bank("2345.67"))).toEqual([]);
    // The market taking about as much isn't it going back.
    const fell = looks("401k", "investment", [
      [-5, "90000.00", null],
      [-4, "87640.00", null],
    ]);
    expect(found(fell, grew, bank("2345.67"))).toEqual(it2345);
    // It left the other brokerage longer ago than an arrival counts.
    const ira = looks("ira", "investment", [
      [-9, "7345.67", "2345.67"],
      [-8, "5000.00", "0.00"],
    ]);
    expect(found(ira, grew, bank("2345.67"))).toEqual([]);
  });

  it("is one arrival at a brokerage linked twice", () => {
    const again = grew.map((l) => ({ ...l, account_id: "again", name: "again" }));
    expect(found(grew, again, bank("2345.67"))).toHaveLength(1);
  });

  it("says nothing once it's old, small, or between looks far apart", () => {
    const rows = (a: number, b: number) =>
      broker([a, "50000.00", "10.00"], [b, "52345.67", "2355.67"]);
    expect(found(rows(-9, -8), bank("2345.67", "bank", -8.5))).toEqual([]);
    expect(found(rows(-7, -1), bank("2345.67"))).toEqual([]);
    const small = broker([-2, "50000.00", "10.00"], [-1, "50060.55", "70.55"]);
    expect(found(small, bank("60.55"))).toEqual([]);
  });
});

describe("money the owner moved to a brokerage themselves", () => {
  const owner = connect(inject("databaseUrl"));
  let userId = "";
  let agentDb: ReturnType<typeof connectAgent>;
  const ids = { savings: "", checking: "", broker: "" };
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
  const today = new Date().toISOString().slice(0, 10);
  const look = (accountId: string, at: Date, current: string, available: string) =>
    owner.db.insert(balanceSnapshot).values({ userId, accountId, current, available, asOf: at });

  beforeAll(async () => {
    const [u] = await owner.db
      .insert(appUser)
      .values({ displayName: "Arrivals test" })
      .returning({ id: appUser.id });
    userId = u?.id ?? "";
    agentDb = connectAgent(inject("databaseUrl"), userId);
    await activatePolicy(owner.db, userId, await loadPolicyFile("policy.example.json"));
    const items = await owner.db
      .insert(item)
      .values([
        { userId, source: "plaid", plaidItemId: "arr-bank", institutionName: "Big Bank" },
        { userId, source: "plaid", plaidItemId: "arr-broker", institutionName: "Fidelity" },
      ])
      .returning();
    const accounts = await owner.db
      .insert(account)
      .values([
        {
          userId,
          itemId: items[0]?.id ?? "",
          name: "Savings",
          type: "depository",
          subtype: "savings",
        },
        {
          userId,
          itemId: items[1]?.id ?? "",
          name: "Individual",
          type: "investment",
          subtype: "brokerage",
        },
        {
          userId,
          itemId: items[0]?.id ?? "",
          name: "Checking",
          type: "depository",
          subtype: "checking",
        },
      ])
      .returning();
    ids.savings = accounts[0]?.id ?? "";
    ids.broker = accounts[1]?.id ?? "";
    ids.checking = accounts[2]?.id ?? "";
    // Another account at the bank, which has sent this broker money before.
    for (const d of [12, 3, 2, 1]) await look(ids.checking, ago(d), "9000.00", "9000.00");
    await owner.db.insert(transaction).values({
      userId,
      accountId: ids.checking,
      plaidTransactionId: "arr-0",
      date: ago(50).toISOString().slice(0, 10),
      amount: "300.00",
      name: "Fidelity",
      pending: false,
    });
    for (const d of [12, 3, 2, 1]) await look(ids.savings, ago(d), "2400.50", "2400.50");
    await look(ids.broker, ago(3), "40000.00", "10.00");
    await look(ids.broker, ago(2), "42400.50", "2410.50");
  });

  afterAll(async () => {
    await agentDb.end();
    await owner.close();
  });

  const debit = (id: string, accountId: string, amount: string) =>
    owner.db.insert(transaction).values({
      userId,
      accountId,
      plaidTransactionId: id,
      date: today,
      amount,
      name: "Fidelity",
      pending: true,
    });
  const gone = (id: string) =>
    owner.db
      .update(transaction)
      .set({ removedAt: new Date() })
      .where(eq(transaction.plaidTransactionId, id));

  it("is off the bank it left on every page", async () => {
    expect(await readOnItsWay(agentDb)).toMatchObject([
      { account_id: ids.savings, amount: "2400.50", to: "Individual", action_id: null },
    ]);
    const snap = await readSnapshot(agentDb, today);
    expect(snap.accounts.find((a) => a.id === ids.savings)).toMatchObject({
      current: "0.00",
      on_its_way: "2400.50",
    });
    const cash = await readCashAccounts(agentDb, today);
    expect(cash.find((a) => a.id === ids.savings)).toMatchObject({
      today_balance: "0.00",
      on_its_way: "2400.50",
    });
    expect(cash.find((a) => a.id === ids.checking)).toMatchObject({ today_balance: "9000.0000" });
  });

  it("isn't when another account shows paying it", async () => {
    await debit("arr-1", ids.checking, "2400.50");
    expect(await readOnItsWay(agentDb)).toEqual([]);
    await gone("arr-1");
    // Rent for about as much isn't it.
    await debit("arr-1b", ids.checking, "2430.00");
    expect(await readOnItsWay(agentDb)).toHaveLength(1);
  });

  it("is counted once when an action reports it too", async () => {
    const { versionId } = await loadActivePolicy(agentDb);
    const id = crypto.randomUUID();
    await owner.db.insert(proposal).values({
      id,
      userId,
      policyVersionId: versionId,
      source: "tidysum",
      title: "t",
      rationale: "r",
      state: "done",
      category: "cash",
      validation: { violations: [], warnings: [], numbers: {} },
      decidedAt: ago(2.5),
      findingKey: "spare_cash",
      steps: [{ text: "Move about $2,400 from Savings to Individual", by: "agent" }],
      draftedFrom: {
        action: "move",
        inputs: {
          from: [{ account_id: ids.savings, amount: "2400.00" }],
          to: { name: "Individual" },
        },
      } as never,
    });
    const say = (event: string) =>
      owner.db
        .insert(auditEvent)
        .values({ userId, actor: "owner", event, proposalId: id, data: { step: 1 } });
    await say("action.step_done");
    expect(await readOnItsWay(agentDb)).toMatchObject([{ amount: "2400.00", action_id: id }]);
    await say("action.step_undone");
    expect(await readOnItsWay(agentDb)).toMatchObject([{ amount: "2400.50", action_id: null }]);
  });

  it("is over once the bank shows it leaving, by its balance or a transaction", async () => {
    // Something else left: the transfer is still to come.
    await debit("arr-2", ids.savings, "50.00");
    await look(ids.savings, ago(0.6), "2350.50", "2350.50");
    expect(await readOnItsWay(agentDb)).toHaveLength(1);
    await look(ids.savings, ago(0.5), "-50.00", "-50.00");
    // Not from the other account either, which could have sent it.
    expect(await readOnItsWay(agentDb)).toEqual([]);
    // Filled again since, with nothing listed for it: still over.
    await look(ids.savings, ago(0.4), "2350.50", "2350.50");
    expect(await readOnItsWay(agentDb)).toEqual([]);
    await owner.db
      .delete(balanceSnapshot)
      .where(
        and(eq(balanceSnapshot.accountId, ids.savings), eq(balanceSnapshot.current, "-50.00")),
      );
    expect(await readOnItsWay(agentDb)).toHaveLength(1);
    await debit("arr-3", ids.savings, "2400.50");
    expect(await readOnItsWay(agentDb)).toEqual([]);
    await gone("arr-3");
  });

  it("is the bank's again when it never shows leaving", async () => {
    const later = new Date(Date.now() + 8 * 86_400_000);
    expect(await readOnItsWay(agentDb, later)).toEqual([]);
  });
});
