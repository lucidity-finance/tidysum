import { afterAll, describe, expect, inject, it } from "vitest";
import { connect } from "../src/db/client.js";
import {
  account,
  appUser,
  balanceSnapshot,
  item,
  liability,
  transaction,
} from "../src/db/schema.js";
import { connectAgent } from "../src/mcp/agentDb.js";
import { statementLeft } from "../src/policy/bills.js";
import { readSnapshot } from "../src/policy/snapshot.js";

// An autopay takes the statement less what was refunded after it was issued: both clear it.
const owner = connect(inject("databaseUrl"));
const [u] = await owner.db
  .insert(appUser)
  .values({ displayName: "Refund test" })
  .returning({ id: appUser.id });
if (!u) throw new Error("no user");
const userId = u.id;
const agentDb = connectAgent(inject("databaseUrl"), userId);

afterAll(async () => {
  await agentDb.end();
  await owner.close();
});

describe("a refund after the statement", () => {
  it("clears it with the payment, each counted once", async () => {
    const [it] = await owner.db
      .insert(item)
      .values({
        userId,
        source: "plaid",
        plaidItemId: "refund-item",
        institutionName: "Big Bank",
      })
      .returning();
    const [card] = await owner.db
      .insert(account)
      .values({ userId, itemId: it?.id ?? "", name: "Everyday", type: "credit" })
      .returning();
    const accountId = card?.id ?? "";
    await owner.db
      .insert(balanceSnapshot)
      .values({ userId, accountId, current: "700.00", asOf: new Date("2031-03-20T12:00:00Z") });
    await owner.db.insert(liability).values({
      userId,
      accountId,
      kind: "credit",
      lastStatementBalance: "500.00",
      minimumPayment: "25.00",
      nextPaymentDueDate: "2031-03-17",
      lastStatementIssueDate: "2031-02-20",
      lastPaymentDate: "2031-03-17",
      lastPaymentAmount: "440.00",
      asOf: new Date("2031-03-20T12:00:00Z"),
    });
    let n = 0;
    const posted = (date: string, amount: string, name: string, category: string | null) =>
      owner.db.insert(transaction).values({
        userId,
        accountId,
        plaidTransactionId: `refund-${++n}`,
        date,
        amount,
        name,
        categoryPrimary: category,
        pending: false,
      });
    // Already on the statement, and a purchase since: neither counts.
    await posted("2031-02-20", "-30.00", "Shoe shop", "GENERAL_MERCHANDISE");
    await posted("2031-03-01", "700.00", "Airline", "TRAVEL");
    await posted("2031-02-21", "-60.00", "Shoe shop", "GENERAL_MERCHANDISE");
    // The payment, under no category at all: the lender's record of it already counts.
    await posted("2031-03-17", "-440.00", "AUTOPAY PYMT", null);
    const [l] = (await readSnapshot(agentDb, "2031-03-20")).liabilities;
    if (!l) throw new Error("no liability");
    expect(Number(l.paid_since_statement)).toBe(440);
    expect(Number(l.refunded_since_statement)).toBe(60);
    const left = (x: typeof l) =>
      statementLeft(x, x.last_statement_balance, x.refunded_since_statement).toFixed(2);
    expect(left(l)).toBe("0.00");

    // Credits that don't pay it: one taken back, one for something bought after the statement, a
    // payment with no category, and one filed as a transfer that was then returned.
    await posted("2031-02-22", "-35.00", "Disputed charge", "GENERAL_SERVICES");
    await posted("2031-03-02", "35.00", "Dispute closed", "GENERAL_SERVICES");
    await posted("2031-03-03", "80.00", "Book shop", "GENERAL_MERCHANDISE");
    await posted("2031-03-05", "-80.00", "Book shop", "GENERAL_MERCHANDISE");
    await posted("2031-03-06", "-90.00", "ONLINE PYMT", null);
    await posted("2031-03-07", "-95.00", "ONLINE PYMT", "TRANSFER_OUT");
    const [same] = (await readSnapshot(agentDb, "2031-03-20")).liabilities;
    expect(Number(same?.refunded_since_statement)).toBe(60);
  });
});
