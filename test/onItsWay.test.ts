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
import { doneAt, movesOf, readOnItsWay } from "../src/policy/onItsWay.js";
import { loadPolicyFile } from "../src/policy/policy.js";
import { readSnapshot } from "../src/policy/snapshot.js";
import { activatePolicy } from "../src/policy/store.js";
import { readCashAccounts } from "../src/products/compare.js";

// An approved move the agent reported done is gone from the bank it left, even while the bank's
// balance still shows it, until the bank shows the debit.
const owner = connect(inject("databaseUrl"));
const [u] = await owner.db
  .insert(appUser)
  .values({ displayName: "On its way test" })
  .returning({ id: appUser.id });
if (!u) throw new Error("no user");
const userId = u.id;
const agentDb = connectAgent(inject("databaseUrl"), userId);
const today = new Date().toISOString().slice(0, 10);
const ids = { checking: "", savings: "", spare: "", roth: "" };
let makeAction: (over: Partial<typeof proposal.$inferInsert>) => Promise<string>;

beforeAll(async () => {
  const policy = await loadPolicyFile("policy.example.json");
  await activatePolicy(owner.db, userId, policy);
  const [it] = await owner.db
    .insert(item)
    .values({ userId, source: "plaid", plaidItemId: "way-item", institutionName: "Big Bank" })
    .returning();
  if (!it) throw new Error("no item");
  const [checking, savings] = await owner.db
    .insert(account)
    .values([
      { userId, itemId: it.id, name: "Checking", type: "depository", subtype: "checking" },
      { userId, itemId: it.id, name: "Savings", type: "depository", subtype: "savings" },
    ])
    .returning();
  if (!checking || !savings) throw new Error("no accounts");
  ids.checking = checking.id;
  ids.savings = savings.id;
  await owner.db.insert(balanceSnapshot).values([
    { userId, accountId: checking.id, current: "9000.00", available: "9000.00", asOf: new Date() },
    { userId, accountId: savings.id, current: "4000.00", asOf: new Date() },
  ]);
  const make = async (over: Partial<typeof proposal.$inferInsert>) => {
    const id = crypto.randomUUID();
    await owner.db.insert(proposal).values({
      id,
      userId,
      policyVersionId: policy.versionId,
      source: "tidysum",
      title: "t",
      rationale: "r",
      state: "approved",
      category: "cash",
      validation: { violations: [], warnings: [], numbers: {} },
      decidedAt: new Date(),
      ...over,
    });
    return id;
  };
  makeAction = make;
  ids.spare = await make({
    findingKey: "spare_cash",
    steps: [
      { text: "Move about $6,000 from Checking to Brokerage", by: "agent" },
      { text: "Buy the funds", by: "agent" },
    ],
    draftedFrom: {
      action: "move",
      inputs: {
        from: [{ account_id: checking.id, amount: "6000.00" }],
        to: { name: "Brokerage" },
      },
    } as never,
  });
  ids.roth = await make({
    findingKey: "roth_ira",
    steps: [
      { text: "Open a traditional IRA", by: "agent" },
      { text: "Contribute $3,000 from Savings", by: "agent" },
      { text: "Convert it to Roth", by: "agent" },
    ],
    draftedFrom: {
      action: "contribute",
      inputs: {
        kind: "contribute",
        amount: "7000.00",
        available_now: "3000.00",
        from_account: { id: savings.id },
        traditional_account: { name: "Traditional IRA" },
      },
    } as never,
  });
});

afterAll(async () => {
  await agentDb.end();
  await owner.close();
});

const step = (proposalId: string, n: number) =>
  owner.db.insert(auditEvent).values({
    userId,
    actor: "mcp:agent",
    event: "action.step_done",
    proposalId,
    data: { step: n },
  });

describe("money on its way out", () => {
  it("counts nothing before the move step is reported done", async () => {
    await step(ids.spare, 2); // a later step: not the move
    await step(ids.roth, 1); // opening the account moves nothing
    expect(await readOnItsWay(agentDb)).toEqual([]);
  });

  it("takes a reported move off the bank it left, on every page", async () => {
    await step(ids.spare, 1);
    await step(ids.roth, 2);
    const away = await readOnItsWay(agentDb);
    expect(away.map((m) => [m.account_id, m.amount, m.to]).sort()).toEqual(
      [
        [ids.checking, "6000.00", "Brokerage"],
        [ids.savings, "3000.00", "Traditional IRA"],
      ].sort(),
    );
    const snap = await readSnapshot(agentDb, today);
    const byId = Object.fromEntries(snap.accounts.map((a) => [a.id, a]));
    expect(byId[ids.checking]).toMatchObject({
      current: "3000.00",
      available: "3000.00",
      on_its_way: "6000.00",
    });
    expect(byId[ids.savings]).toMatchObject({ current: "1000.00", on_its_way: "3000.00" });
    const cash = Object.fromEntries((await readCashAccounts(agentDb, today)).map((a) => [a.id, a]));
    expect(cash[ids.checking]).toMatchObject({ latest_balance: "3000.00", on_its_way: "6000.00" });
    expect(cash[ids.savings]).toMatchObject({ latest_balance: "1000.00" });
  });

  it("stops once the bank shows the debit, pending or posted", async () => {
    await owner.db.insert(transaction).values([
      {
        userId,
        accountId: ids.checking,
        plaidTransactionId: "way-1",
        date: today,
        amount: "6000.00",
        name: "Transfer to Brokerage",
        pending: true,
      },
      // A smaller debit on the other account isn't the move.
      {
        userId,
        accountId: ids.savings,
        plaidTransactionId: "way-2",
        date: today,
        amount: "45.00",
        name: "Coffee",
        pending: false,
      },
    ]);
    const away = await readOnItsWay(agentDb);
    expect(away.map((m) => [m.account_id, m.amount])).toEqual([[ids.savings, "3000.00"]]);
    const snap = await readSnapshot(agentDb, today);
    const checking = snap.accounts.find((a) => a.id === ids.checking);
    expect(Number(checking?.current)).toBe(9000);
    expect(checking?.on_its_way).toBeUndefined();
  });

  it("or once the balance dropped by about that much since the report", async () => {
    await owner.db.insert(balanceSnapshot).values({
      userId,
      accountId: ids.savings,
      current: "1050.00",
      asOf: new Date(Date.now() + 1000),
    });
    expect(await readOnItsWay(agentDb)).toEqual([]);
  });

  it("matches a debit from before the report, when the owner says they already did it", async () => {
    const id = await makeAction({
      findingKey: "spare_cash",
      decidedAt: new Date(Date.now() - 3 * 86_400_000),
      // The amount as last shown, after fresh numbers: what was moved.
      steps: [{ text: "Move about $520 from Checking to Brokerage", by: "agent" }],
      draftedFrom: {
        action: "move",
        inputs: {
          from: [{ account_id: ids.checking, amount: "500.00" }],
          to: { name: "Brokerage" },
        },
      } as never,
    });
    await owner.db.insert(auditEvent).values({
      userId,
      actor: "owner",
      event: "action.owner_did",
      proposalId: id,
      data: {},
    });
    expect(await readOnItsWay(agentDb)).toMatchObject([{ amount: "520.00" }]);
    await owner.db.insert(transaction).values({
      userId,
      accountId: ids.checking,
      plaidTransactionId: "way-3",
      date: new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10),
      amount: "520.00",
      name: "Transfer to Brokerage",
      pending: false,
    });
    expect(await readOnItsWay(agentDb)).toEqual([]);
  });

  it("takes nothing off for a contribution paid from paychecks", () => {
    const row = {
      id: "r",
      decided_at: null,
      open: true,
      finding_key: "roth_ira",
      steps: [
        { text: "Contribute $7,000 to Traditional IRA for 2026, from paychecks as they come in" },
      ],
      inputs: {
        kind: "contribute",
        amount: "7000.00",
        available_now: "0.00",
        from_account: { id: "a" },
      },
      transfers: [],
      events: [],
    };
    expect(movesOf(row)).toEqual([]);
    const part = {
      ...row,
      steps: [
        {
          text: "Contribute $7,000 to Traditional IRA for 2026: about $2,500 now from the cash above your buffer, the rest from paychecks as they come in",
        },
      ],
      inputs: { ...row.inputs, available_now: "2400.00" },
    };
    expect(movesOf(part).map((m) => m.amount.toFixed(2))).toEqual(["2500.00"]);
  });

  it("forgets a move the bank never shows after ten days", async () => {
    const later = new Date(Date.now() + 11 * 86_400_000);
    expect(await readOnItsWay(agentDb, later)).toEqual([]);
  });
});

describe("a step unticked on the Actions page", () => {
  it("isn't money on its way, until it's ticked again", () => {
    const ev = (event: string, at: string, step: number | null = 1) => ({ event, at, step });
    const done = ev("action.step_done", "2026-12-10T10:00:00Z");
    const undone = ev("action.step_undone", "2026-12-10T10:05:00Z");
    const again = ev("action.step_done", "2026-12-10T11:00:00Z");
    expect(doneAt([done] as never, 1)).toBe(done.at);
    expect(doneAt([done, undone] as never, 1)).toBeNull();
    expect(doneAt([done, undone, again] as never, 1)).toBe(again.at);
  });
});
