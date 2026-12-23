import Big from "big.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import {
  account,
  appUser,
  autopaySource,
  balanceSnapshot,
  item,
  transaction,
} from "../src/db/schema.js";
import { connectAgent } from "../src/mcp/agentDb.js";
import { statementDue, type UpcomingBill } from "../src/policy/bills.js";
import { readUnseenDrops, takeOffBills, type UnseenDrop } from "../src/policy/billsLeft.js";
import { readSnapshot } from "../src/policy/snapshot.js";

// A bank's balance falls the day an autopay goes out; the transaction comes in later. Until then
// the money is gone from the account and mustn't also be held for the bill.
const owner = connect(inject("databaseUrl"));
const [u] = await owner.db
  .insert(appUser)
  .values({ displayName: "Bills left test" })
  .returning({ id: appUser.id });
if (!u) throw new Error("no user");
const userId = u.id;
const agentDb = connectAgent(inject("databaseUrl"), userId);
const TODAY = "2031-05-23";
let checking = "";
let savings = "";
let n = 0;

const spent = (accountId: string, date: string, amount: string, name: string, over = {}) =>
  owner.db.insert(transaction).values({
    userId,
    accountId,
    plaidTransactionId: `left-${++n}`,
    date,
    amount,
    name,
    pending: false,
    ...over,
  });
const balance = (accountId: string, at: string, current: string) =>
  owner.db.insert(balanceSnapshot).values({ userId, accountId, current, asOf: new Date(at) });

beforeAll(async () => {
  const [it1] = await owner.db
    .insert(item)
    .values({ userId, source: "plaid", plaidItemId: "left-item", institutionName: "Big Bank" })
    .returning();
  if (!it1) throw new Error("no item");
  const rows = await owner.db
    .insert(account)
    .values([
      { userId, itemId: it1.id, name: "Checking", type: "depository", subtype: "checking" },
      { userId, itemId: it1.id, name: "Savings", type: "depository", subtype: "savings" },
    ])
    .returning();
  checking = rows.find((r) => r.name === "Checking")?.id ?? "";
  savings = rows.find((r) => r.name === "Savings")?.id ?? "";
  const card = {
    categoryPrimary: "LOAN_PAYMENTS",
    categoryDetailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
  };
  // A card's autopay, paid from checking until the agent moved it to savings.
  for (const m of ["01", "02", "03", "04"]) {
    await spent(checking, `2031-${m}-23`, "180.00", "Gemini CardPymt", card);
  }
  await owner.db.insert(autopaySource).values({
    userId,
    merchant: "gemini-cardpymt",
    accountId: savings,
    byHand: false,
    setBy: "agent",
    setAt: new Date("2031-05-02T12:00:00Z"),
  });
  await balance(savings, "2031-05-17T18:00:00Z", "2187.92");
});

afterAll(async () => {
  await agentDb.end();
  await owner.close();
});

const gemini = async () =>
  (await readSnapshot(agentDb, TODAY)).bills?.filter((b) => b.key === "gemini-cardpymt") ?? [];

describe("a bill whose money already left", () => {
  it("is held in full while the balance still has it", async () => {
    const [b] = await gemini();
    expect(b).toMatchObject({ amount: "180.00", account_id: savings });
    expect(b).not.toHaveProperty("already_left");
  });

  it("has what the account fell by taken off, before the transaction comes in", async () => {
    // A transfer the bank did send explains its own part of the fall.
    await spent(savings, "2031-05-22", "20.00", "To a friend", {
      categoryPrimary: "TRANSFER_OUT",
    });
    await balance(savings, "2031-05-22T22:00:00Z", "2083.06");
    const [b, next] = await gemini();
    expect(b).toMatchObject({ amount: "95.14", already_left: "84.86" });
    // The next month's is untouched.
    expect(next).toMatchObject({ amount: "180.00" });
    expect(next).not.toHaveProperty("already_left");
  });

  it("goes once the transaction is in, whatever its bank calls it", async () => {
    await spent(savings, "2031-05-22", "84.86", "Gemini", {
      categoryPrimary: "TRANSFER_OUT",
      categoryDetailed: "TRANSFER_OUT_ACCOUNT_TRANSFER",
    });
    const [b] = await gemini();
    expect(b?.date.slice(0, 7)).toBe("2031-06");
    expect(b).not.toHaveProperty("already_left");
  });
});

describe("what an account fell by that nothing explains", () => {
  const power = (over: Partial<UpcomingBill> = {}): UpcomingBill => ({
    key: "acme-power",
    payee: "Acme Power",
    kind: "bill",
    date: TODAY,
    amount: "100.00",
    account_id: checking,
    by_hand: false,
    ...over,
  });
  const read = async (
    bill = power(),
    moves: { dropped?: Map<string, Big>; waiting?: Set<string> } = {},
  ) => {
    const drops = await readUnseenDrops(agentDb, [bill], TODAY, {
      dropped: new Map(),
      waiting: new Set(),
      ...moves,
    });
    return drops.get(checking) ?? null;
  };

  it("is nothing for money coming in that the balance doesn't have yet", async () => {
    await balance(checking, "2031-05-20T12:00:00Z", "500.00");
    await balance(checking, "2031-05-22T12:00:00Z", "500.00");
    await spent(checking, "2031-05-22", "-100.00", "Check deposit", { pending: true });
    await spent(checking, "2031-05-21", "-100.00", "Another deposit");
    expect(await read()).toBeNull();
  });

  it("leaves out purchases and moves, and knows the bill's own pending charge", async () => {
    await balance(checking, "2031-05-22T18:00:00Z", "360.00");
    await spent(checking, "2031-05-21", "40.00", "Groceries", { pending: true });
    expect((await read())?.amount.toFixed(2)).toBe("100.00");
    // Groceries are bought from here, so a fall may be anything.
    expect(await read()).toMatchObject({ billsOnly: false });
    expect((await read())?.pending.size).toBe(0);
    await spent(checking, "2031-05-21", "100.00", "ACME POWER", { pending: true });
    expect((await read())?.pending.get("acme-power")?.toFixed(2)).toBe("100.00");
    expect(await read(power(), { dropped: new Map([[checking, new Big(100)]]) })).toBeNull();
    // An approved move from here may have just been made.
    expect(await read(power(), { waiting: new Set([checking]) })).toBeNull();
    // Not due for a while: nothing to look for.
    expect(await read(power({ date: "2031-05-26" }))).toBeNull();
  });

  it("is nothing when another of the owner's accounts rose by it", async () => {
    const [snap] = await owner.db
      .insert(balanceSnapshot)
      .values({
        userId,
        accountId: savings,
        current: "2287.92",
        asOf: new Date("2031-05-22T23:00:00Z"),
      })
      .returning({ id: balanceSnapshot.id });
    expect(await read()).toBeNull();
    // Also when that account then paid something out.
    await spent(savings, "2031-05-22", "60.00", "To a friend", { categoryPrimary: "TRANSFER_OUT" });
    await owner.db
      .update(balanceSnapshot)
      .set({ current: "2227.92" })
      .where(eq(balanceSnapshot.id, snap?.id ?? 0));
    expect(await read()).toBeNull();
    await owner.db.delete(balanceSnapshot).where(eq(balanceSnapshot.id, snap?.id ?? 0));
    expect(await read()).not.toBeNull();
  });
});

describe("taking what left off the bills", () => {
  const bill = (over: Partial<UpcomingBill>): UpcomingBill => ({
    key: "power",
    payee: "Power",
    kind: "bill",
    date: TODAY,
    amount: "100.00",
    account_id: "a",
    by_hand: false,
    ...over,
  });
  const fell = (amount: string, over: Partial<UnseenDrop> = {}) =>
    new Map([["a", { amount: new Big(amount), billsOnly: true, pending: new Map(), ...over }]]);
  const power = bill({});
  const water = bill({ key: "water", amount: "50.00", varies: true });
  const gas = bill({ key: "gas", account_id: "b" });

  it("drops the bill whose amount left, or all of them together", () => {
    const off = (amount: string) => takeOffBills([power, water, gas], [], fell(amount), TODAY);
    expect(off("99.50")).toEqual([water, gas]);
    expect(off("50.00")).toEqual([power, gas]);
    expect(off("150.00")).toEqual([gas]);
  });

  it("takes part of a bill that moves only from an account that pays nothing else", () => {
    const off = (amount: string, billsOnly: boolean) =>
      takeOffBills([power, water], [], fell(amount, { billsOnly }), TODAY);
    expect(off("30.00", true)).toEqual([
      power,
      { ...water, amount: "20.00", already_left: "30.00" },
    ]);
    expect(off("30.00", false)).toEqual([power, water]);
    // Too little or too much to be it, and never a bill with a fixed price.
    expect(off("10.00", true)).toEqual([power, water]);
    expect(off("900.00", true)).toEqual([power, water]);
    expect(takeOffBills([power], [], fell("80.00"), TODAY)).toEqual([power]);
  });

  it("drops a bill whose own charge is pending, whatever it came to", () => {
    const pending = new Map([["water", new Big(64)]]);
    const off = (amount: string) =>
      takeOffBills([power, water], [], fell(amount, { pending, billsOnly: false }), TODAY);
    expect(off("64.00")).toEqual([power]);
    // Far from the bill, or a price that doesn't move: the payee charged for something else.
    const other = (key: string, amount: number) =>
      takeOffBills(
        [power, water],
        [],
        fell(`${amount}.00`, { pending: new Map([[key, new Big(amount)]]), billsOnly: false }),
        TODAY,
      );
    expect(other("water", 8)).toEqual([power, water]);
    expect(other("power", 60)).toEqual([power, water]);
    // The bank hasn't taken it yet.
    expect(off("5.00")).toEqual([power, water]);
  });

  it("notes a linked card's payment for the buffer, and only there", () => {
    const card = (paid: string) => ({
      account_id: "c",
      name: "Venture",
      institution_name: "Capital One",
      kind: "credit",
      last_statement_balance: "900.00",
      current_balance: "1000.00",
      minimum_payment: "25.00",
      next_payment_due_date: TODAY,
      paid_since_statement: paid,
    });
    const pays = bill({ key: "cap", kind: "card_payment", issuer: "Capital One", varies: true });
    const c = card("0") as ReturnType<typeof card> & { unseen_payment?: string };
    expect(statementDue(c, TODAY, TODAY, true)).toMatchObject({ amount: "900.00" });
    expect(takeOffBills([pays], [c], fell("850.00"), TODAY)).toEqual([pays]);
    expect(c).toMatchObject({ paid_since_statement: "0", unseen_payment: "850.00" });
    expect(statementDue(c, TODAY, TODAY, true)).toMatchObject({ amount: "50.00" });
    // Seen by the card too: the same payment, counted once.
    c.paid_since_statement = "850.00";
    expect(statementDue(c, TODAY, TODAY, true)).toMatchObject({ amount: "50.00" });
  });
});
