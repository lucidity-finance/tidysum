import { readFile } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  type Action,
  decideAction,
  draftActions,
  getAction,
  listActions,
  listActivity,
  NEW_MONEY_KEY,
  numbersChange,
  plainAccount,
  setActionOrder,
} from "../src/actions/actions.js";
import { connect } from "../src/db/client.js";
import {
  account,
  appUser,
  auditEvent,
  balanceSnapshot,
  item,
  misallocation,
  policyVersion,
  proposal,
  transaction,
  workplacePlan,
} from "../src/db/schema.js";
import { connectAgent } from "../src/mcp/agentDb.js";
import type { Catalogs } from "../src/misallocation/detect.js";
import { refreshMisallocations, setMisallocationState } from "../src/misallocation/ledger.js";
import { loadPolicyFile } from "../src/policy/policy.js";
import { approveProposal } from "../src/policy/proposals.js";
import { activatePolicy } from "../src/policy/store.js";
import type { AllocationResult } from "../src/portfolio/allocation.js";
import { parseCardCatalog } from "../src/products/cardCatalog.js";
import { addCard, ownerCards, removeCard } from "../src/products/cardWallet.js";
import { parseCatalog } from "../src/products/catalog.js";

const TODAY = "2026-10-30";
const at = (s: string) => new Date(s);

const deposits = parseCatalog({
  version: 1,
  products: [
    {
      id: "hy-savings",
      provider: "Better Brokerage LLC",
      institutions: ["better bank"],
      name: "HY Savings",
      kind: "savings",
      insurance: "FDIC",
      apy: [{ from: "0", apy: "4.00" }],
      monthly_fee: "0.00",
      overdraft_fees: false,
      source_url: "https://better.example/rates",
      rates_as_of: "2026-10-20",
      verified_on: "2026-10-29",
    },
  ],
});

const card = (over: Record<string, unknown>) => ({
  issuer: "Test Bank",
  annual_fee: "0",
  foreign_transaction_fee: "0",
  reward: { currency: "cash" },
  base_rate: "1",
  source_url: "https://bank.example/card",
  verified_on: "2026-10-29",
  ...over,
});
const categories = {
  dining: { label: "Restaurants", codes: { plaid: ["FOOD_AND_DRINK_RESTAURANT"] } },
  groceries: { label: "Groceries", codes: { plaid: ["FOOD_AND_DRINK_GROCERIES"] } },
};
const flatTwo = card({ id: "flat-2", name: "Flat Two", base_rate: "2", match: ["flat two"] });
const cards = parseCardCatalog({
  version: 1,
  categories,
  cards: [
    flatTwo,
    card({
      id: "diner-3",
      name: "Diner Three",
      rates: [{ category: "dining", label: "dining", rate: "3" }],
    }),
  ],
});

const catalogs: Catalogs = { deposits, cards };
const owner = connect(inject("databaseUrl"));
// A user of its own: audit events can't be deleted, and other files count the owner's.
const [actionsUser] = await owner.db
  .insert(appUser)
  .values({ displayName: "Actions test" })
  .returning({ id: appUser.id });
if (!actionsUser) throw new Error("no user");
const userId = actionsUser.id;
const agentDb = connectAgent(inject("databaseUrl"), userId);
const ids = { item: "", checking: "", card: "" };

beforeAll(async () => {
  const { db } = owner;
  await db.execute(sql`TRUNCATE item, security, misallocation, proposal, policy_version CASCADE`);
  await activatePolicy(db, userId, await loadPolicyFile("policy.example.json"));
  const [it] = await db
    .insert(item)
    .values({
      userId,
      source: "plaid",
      plaidItemId: "act-item",
      institutionName: "Big Bank",
      lastSyncedAt: at("2026-10-30T08:00:00Z"),
    })
    .returning();
  if (!it) throw new Error("no item");
  const [checking, cardAcct] = await db
    .insert(account)
    .values([
      { userId, itemId: it.id, name: "Checking", type: "depository", subtype: "checking" },
      {
        userId,
        itemId: it.id,
        name: "Card",
        officialName: "Flat Two Rewards",
        type: "credit",
        subtype: "credit card",
      },
    ])
    .returning();
  if (!checking || !cardAcct) throw new Error("no accounts");
  Object.assign(ids, { item: it.id, checking: checking.id, card: cardAcct.id });
  await db
    .insert(balanceSnapshot)
    .values([
      { userId, accountId: checking.id, current: "10000.00", asOf: at("2026-10-30T08:00:00Z") },
    ]);
  let n = 0;
  const t = (accountId: string, date: string, amount: string, detailed: string, name?: string) => ({
    userId,
    accountId,
    plaidTransactionId: `a${++n}`,
    date,
    amount,
    name: name ?? detailed,
    categoryPrimary: detailed.split("_").slice(0, 2).join("_"),
    categoryDetailed: detailed,
    pending: false,
  });
  await db
    .insert(transaction)
    .values([
      t(checking.id, "2025-11-01", "-3000.00", "INCOME_WAGES"),
      t(cardAcct.id, "2026-03-01", "2000.00", "FOOD_AND_DRINK_GROCERIES"),
      t(checking.id, "2026-04-01", "1000.00", "FOOD_AND_DRINK_RESTAURANT", "Bistro"),
      t(cardAcct.id, "2026-06-01", "30.00", "BANK_FEES_FOREIGN_TRANSACTION_FEES"),
    ]);
});

afterAll(async () => {
  await agentDb.end();
  await owner.close();
});

const record = (now: string, c: Catalogs = catalogs) =>
  refreshMisallocations(owner.db, agentDb, userId, c, TODAY, at(now));

const byKey = (list: Action[]) =>
  Object.fromEntries(list.map((a) => [a.finding_key?.replace(/:.*/, ""), a]));

async function events(id: string) {
  const rows = await owner.db
    .select({ event: auditEvent.event })
    .from(auditEvent)
    .where(eq(auditEvent.proposalId, id))
    .orderBy(auditEvent.id);
  return rows.map((r) => r.event);
}

describe("actions queue", () => {
  it("drafts one action per open finding, biggest yearly value first, with its steps", async () => {
    await record("2026-10-30T12:00:00Z");
    expect(await draftActions(owner.db, userId, at("2026-10-30T12:00:01Z"))).toMatchObject({
      drafted: 4,
    });
    const q = await listActions(agentDb, TODAY);
    expect(
      q.queue.map((a) => [a.finding_key?.replace(/:.*/, ""), a.expected_annual_value]),
    ).toEqual([
      ["deposit_rate", "400.00"],
      ["foreign_fees", "30.00"],
      ["card_usage", "20.00"],
      ["card_wallet", "10.00"],
    ]);
    const { deposit_rate: deposit, card_usage: usage, card_wallet: wallet } = byKey(q.queue);
    expect(deposit).toMatchObject({ source: "tidysum", state: "proposed", category: "cash" });
    expect(deposit?.steps).toEqual([
      {
        text: "Open a Better Brokerage LLC HY Savings account",
        by: "agent",
        needs_you: "Identity check and signature",
      },
      { text: "Link the new account on the Accounts page", by: "you" },
      {
        text: "Move about $10,000 from Checking into it",
        by: "agent",
        needs_you: "Two-factor code",
      },
    ]);
    expect(deposit?.finding).toMatchObject({ detector: "deposit_rate", state: "open" });
    expect(usage?.steps[0]).toMatchObject({ text: "Switch Bistro to your best card" });
    expect(wallet?.steps[0]?.text).toBe("Apply for the Diner Three");
    expect(await events(deposit?.id ?? "")).toEqual(["proposal.created"]);
  });

  it("doesn't draft again, and nothing moves on a rerun with the same data", async () => {
    await record("2026-10-30T13:00:00Z");
    expect(await draftActions(owner.db, userId)).toEqual({
      drafted: 0,
      updated: 0,
      superseded: 0,
      confirmed: 0,
      withdrawn: 0,
    });
  });

  it("keeps the owner's own order, with ones they haven't placed first", async () => {
    const before = await listActions(agentDb, TODAY);
    const { deposit_rate: deposit, card_usage: usage, card_wallet: wallet } = byKey(before.queue);
    if (!deposit || !usage || !wallet) throw new Error("missing actions");
    // An id that isn't one of this owner's open actions is ignored.
    expect(
      await setActionOrder(owner.db, userId, [
        wallet.id,
        usage.id,
        crypto.randomUUID(),
        deposit.id,
      ]),
    ).toBe(3);
    const q = await listActions(agentDb, TODAY);
    expect(q.queue.map((a) => a.finding_key?.replace(/:.*/, ""))).toEqual([
      "foreign_fees",
      "card_wallet",
      "card_usage",
      "deposit_rate",
    ]);
    expect(byKey(q.queue).card_wallet?.position).toBe(0);
    expect(byKey(q.queue).foreign_fees?.position).toBeNull();
    // Dragging again moves them.
    await setActionOrder(owner.db, userId, [deposit.id, wallet.id, usage.id]);
    expect(
      (await listActions(agentDb, TODAY)).queue.map((a) => a.finding_key?.replace(/:.*/, "")),
    ).toEqual(["foreign_fees", "deposit_rate", "card_wallet", "card_usage"]);
  });

  it("not now hides an action for a week", async () => {
    const wallet = byKey((await listActions(agentDb, TODAY)).queue).card_wallet;
    if (!wallet) throw new Error("no card_wallet action");
    expect(await decideAction(owner.db, userId, wallet.id, "snooze", "test", TODAY)).toBe(true);
    const q = await listActions(agentDb, TODAY);
    expect(q.queue.map((a) => a.id)).not.toContain(wallet.id);
    expect(q.snoozed).toBe(1);
    const later = await listActions(agentDb, "2026-11-06");
    expect(later.queue.map((a) => a.id)).toContain(wallet.id);
    // Done needs an approval first.
    expect(await decideAction(owner.db, userId, wallet.id, "done", "test", TODAY)).toBe(false);
  });

  it("approve, then done, moves an action through the page", async () => {
    const deposit = byKey((await listActions(agentDb, TODAY)).queue).deposit_rate;
    if (!deposit) throw new Error("no deposit action");
    expect(
      await approveProposal(owner.db, agentDb, userId, deposit.id, TODAY, "test"),
    ).toMatchObject({ approved: true });
    expect((await listActions(agentDb, TODAY)).in_progress.map((a) => a.id)).toEqual([deposit.id]);
    expect(await decideAction(owner.db, userId, deposit.id, "done", "test", TODAY)).toBe(true);
    const q = await listActions(agentDb, TODAY);
    expect(q.in_progress).toEqual([]);
    expect(q.finished.map((a) => [a.id, a.state])).toEqual([[deposit.id, "done"]]);
  });

  it("withdrawing an approval puts the action back in the queue, finding still open", async () => {
    const fees = byKey((await listActions(agentDb, TODAY)).queue).foreign_fees;
    if (!fees) throw new Error("no foreign_fees action");
    expect(await approveProposal(owner.db, agentDb, userId, fees.id, TODAY, "test")).toMatchObject({
      approved: true,
    });
    expect(await decideAction(owner.db, userId, fees.id, "unapprove", "test", TODAY)).toBe(true);
    // Only an approved one can be withdrawn.
    expect(await decideAction(owner.db, userId, fees.id, "unapprove", "test", TODAY)).toBe(false);
    const q = await listActions(agentDb, TODAY);
    expect(q.queue.map((a) => a.id)).toContain(fees.id);
    expect(q.in_progress).toEqual([]);
    const [finding] = await owner.db
      .select()
      .from(misallocation)
      .where(and(eq(misallocation.userId, userId), eq(misallocation.key, fees.finding_key ?? "")));
    expect(finding?.state).toBe("open");
    // The next pass keeps it where it is: no second draft, nothing withdrawn.
    expect(await draftActions(owner.db, userId)).toMatchObject({ drafted: 0, withdrawn: 0 });
    expect(byKey((await listActions(agentDb, TODAY)).queue).foreign_fees?.id).toBe(fees.id);

    // Once the agent did a step, the yes can't be taken back: that would hide what it did.
    expect(await approveProposal(owner.db, agentDb, userId, fees.id, TODAY, "test")).toMatchObject({
      approved: true,
    });
    for (const [event, data] of [
      ["action.started", {}],
      ["action.step_done", { step: 1 }],
    ] as const) {
      await owner.db
        .insert(auditEvent)
        .values({ userId, actor: "mcp:test", event, proposalId: fees.id, data });
    }
    expect(await decideAction(owner.db, userId, fees.id, "unapprove", "test", TODAY)).toBe(false);
    expect((await listActions(agentDb, TODAY)).in_progress.map((x) => x.id)).toContain(fees.id);
  });

  it("don't suggest again dismisses the finding too; restoring it drafts a new action", async () => {
    // Approved and part done by the test before: "Stop it" on the page is this same dismissal.
    const fees = byKey((await listActions(agentDb, TODAY)).in_progress).foreign_fees;
    if (!fees) throw new Error("no foreign_fees action");
    expect(await decideAction(owner.db, userId, fees.id, "dismiss", "test", TODAY)).toBe(true);
    const [finding] = await owner.db
      .select()
      .from(misallocation)
      .where(and(eq(misallocation.userId, userId), eq(misallocation.key, fees.finding_key ?? "")));
    expect(finding?.state).toBe("dismissed");
    expect(await draftActions(owner.db, userId)).toMatchObject({ drafted: 0 });

    if (!finding) throw new Error("no finding");
    await setMisallocationState(owner.db, userId, finding.id, "open", "test");
    expect(await draftActions(owner.db, userId)).toMatchObject({ drafted: 1 });
    const again = byKey((await listActions(agentDb, TODAY)).queue).foreign_fees;
    expect(again?.id).not.toBe(fees.id);
  });

  it("an agent's proposal for the same finding replaces Tidysum's draft", async () => {
    const usage = byKey((await listActions(agentDb, TODAY)).queue).card_usage;
    if (!usage) throw new Error("no card_usage action");
    const [policy] = await owner.db.select().from(policyVersion).limit(1);
    await owner.db.insert(proposal).values({
      id: crypto.randomUUID(),
      userId,
      policyVersionId: policy?.id ?? "",
      source: "mcp:claude",
      title: "Pay Bistro by card",
      rationale: "Earns 2% instead of nothing.",
      state: "proposed",
      category: "card",
      expectedAnnualValue: "20.00",
      findingKey: "card_usage",
      validation: { violations: [], warnings: [], numbers: {} },
    });
    expect(await draftActions(owner.db, userId)).toMatchObject({ superseded: 1, drafted: 0 });
    const q = byKey((await listActions(agentDb, TODAY)).queue);
    expect(q.card_usage).toMatchObject({ source: "mcp:claude", title: "Pay Bistro by card" });
    // It keeps the place the owner gave the draft it replaced.
    expect(q.card_usage?.position).toBe(usage.position);
    expect(usage.position).not.toBeNull();
    expect(await events(usage.id)).toEqual(["proposal.created", "proposal.superseded"]);
  });

  it("confirms an action when a sync shows its finding was acted on", async () => {
    const { db } = owner;
    const [better] = await db
      .insert(item)
      .values({
        userId,
        source: "plaid",
        plaidItemId: "act-better",
        institutionName: "Better Bank",
        lastSyncedAt: at("2026-10-30T08:00:00Z"),
      })
      .returning();
    if (!better) throw new Error("no item");
    const [savings] = await db
      .insert(account)
      .values({ userId, itemId: better.id, name: "HY", type: "depository", subtype: "savings" })
      .returning();
    if (!savings) throw new Error("no account");
    await db.insert(balanceSnapshot).values([
      { userId, accountId: ids.checking, current: "0.00", asOf: at("2026-10-30T20:00:00Z") },
      { userId, accountId: savings.id, current: "10000.00", asOf: at("2026-10-30T20:00:00Z") },
    ]);
    expect(await record("2026-10-30T21:00:00Z")).toMatchObject({ resolved: 1 });
    expect(await draftActions(owner.db, userId)).toMatchObject({ confirmed: 1 });
    const [done] = (await listActions(agentDb, TODAY)).finished;
    expect(done).toMatchObject({ state: "confirmed", finding: { state: "resolved" } });
    expect(await events(done?.id ?? "")).toEqual([
      "proposal.created",
      "proposal.approved",
      "proposal.done",
      "proposal.confirmed",
    ]);
    const detail = await getAction(agentDb, done?.id ?? "");
    expect(detail?.history.map((h: { event: string }) => h.event)).toContain("proposal.confirmed");
  });

  it("lists recent activity newest first, with each action's title, and none of the churn", async () => {
    const feed = await listActivity(agentDb, 200);
    const confirmed = feed.find((e) => e.event === "proposal.confirmed");
    expect(confirmed).toMatchObject({ actor: "tidysum", category: "cash" });
    expect(confirmed?.title).toBeTruthy();
    expect(feed.find((e) => e.event === "proposal.approved")?.actor).toBe("test");
    expect(feed.some((e) => e.event === "misallocation.found" && e.title)).toBe(true);
    expect(feed.some((e) => (e.event as string) === "misallocation.changed")).toBe(false);
    const times = feed.map((e) => new Date(e.at).getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("withdraws a waiting action when its finding goes away for another reason", async () => {
    const snoozed = byKey((await listActions(agentDb, "2026-11-06")).queue).card_wallet;
    if (!snoozed) throw new Error("no card_wallet action");
    // The better card leaves the catalog, so the suggestion simply stops.
    const fewer = parseCardCatalog({ version: 1, categories, cards: [flatTwo] });
    expect(await record("2026-10-30T22:00:00Z", { deposits, cards: fewer })).toMatchObject({
      withdrawn: 1,
    });
    expect(await draftActions(owner.db, userId)).toMatchObject({ withdrawn: 1 });
    const [row] = await owner.db.select().from(proposal).where(eq(proposal.id, snoozed.id));
    expect(row?.state).toBe("dismissed");
    expect(await events(snoozed.id)).toEqual([
      "proposal.created",
      "proposal.snoozed",
      "proposal.withdrawn",
    ]);
  });

  it("an action never approved isn't confirmed when the owner turns out to have the card", async () => {
    // The card comes back to the catalog: the finding reopens and a fresh action is drafted.
    await record("2026-10-30T23:00:00Z");
    await draftActions(owner.db, userId);
    const waiting = byKey((await listActions(agentDb, "2026-11-06")).queue).card_wallet;
    if (!waiting) throw new Error("no card_wallet action");
    // The owner already had it, just not linked, and adds it by hand.
    const me = ownerCards(owner.db, userId);
    const added = await addCard(me, cards, "diner-3");
    try {
      expect(await record("2026-10-30T23:30:00Z")).toMatchObject({ resolved: 1 });
      expect(await draftActions(owner.db, userId)).toMatchObject({ confirmed: 0, withdrawn: 1 });
      const list = await listActions(agentDb, "2026-11-06");
      expect(list.finished.map((a) => a.id)).not.toContain(waiting.id);
      expect((await events(waiting.id)).at(-1)).toBe("proposal.withdrawn");
    } finally {
      if ("id" in added) await removeCard(me, cards, added.id);
    }
  });
});

describe("migration 0057: confirmed but never approved", () => {
  it("withdraws a confirmed action nobody approved, and keeps the ones the owner did", async () => {
    const [user] = await owner.db
      .insert(appUser)
      .values({ displayName: "Done list repair test" })
      .returning({ id: appUser.id });
    if (!user) throw new Error("no user");
    const policy = await loadPolicyFile("policy.example.json");
    await activatePolicy(owner.db, user.id, policy);
    const make = async (title: string, approved: boolean) => {
      const id = crypto.randomUUID();
      await owner.db.insert(proposal).values({
        id,
        userId: user.id,
        policyVersionId: policy.versionId,
        source: "tidysum",
        title,
        rationale: title,
        state: "confirmed",
        category: "card",
        validation: { violations: [], warnings: [], numbers: {} },
        decidedAt: new Date(),
      });
      const log = (event: string) =>
        owner.db
          .insert(auditEvent)
          .values({ userId: user.id, actor: "tidysum", event, proposalId: id, data: {} });
      await log("proposal.created");
      if (approved) await log("proposal.approved");
      await log("proposal.confirmed");
      return id;
    };
    const stray = await make("Get a card you already had", false);
    const real = await make("Get a card you approved", true);

    // The migration as shipped, limited to this user so other files' rows stay as they are.
    const file = await readFile("drizzle/0057_unapproved_confirmed.sql", "utf8");
    const scoped = file.replace(
      "WHERE p.state = 'confirmed'",
      `WHERE p.user_id = '${user.id}' AND p.state = 'confirmed'`,
    );
    expect(scoped).not.toBe(file);
    await owner.db.execute(sql.raw(scoped));

    const states = await owner.db
      .select({ id: proposal.id, state: proposal.state })
      .from(proposal)
      .where(eq(proposal.userId, user.id));
    expect(Object.fromEntries(states.map((r) => [r.id, r.state]))).toEqual({
      [stray]: "dismissed",
      [real]: "confirmed",
    });
    expect((await events(stray)).at(-1)).toBe("proposal.withdrawn");
    expect(await events(real)).not.toContain("proposal.withdrawn");
  });
});

describe("migration 0058: confirmed while still waiting", () => {
  it("withdraws one confirmed while waiting for calm markets that nobody carried out", async () => {
    const [user] = await owner.db
      .insert(appUser)
      .values({ displayName: "Waiting repair test" })
      .returning({ id: appUser.id });
    if (!user) throw new Error("no user");
    const policy = await loadPolicyFile("policy.example.json");
    await activatePolicy(owner.db, user.id, policy);
    const make = async (stepDone: boolean) => {
      const id = crypto.randomUUID();
      await owner.db.insert(proposal).values({
        id,
        userId: user.id,
        policyVersionId: policy.versionId,
        source: "tidysum",
        title: "Move the window back",
        rationale: "Cheaper funds.",
        state: "confirmed",
        category: "securities",
        waitFor: "calm_markets",
        validation: { violations: [], warnings: [], numbers: {} },
        decidedAt: new Date(),
      });
      const log = (event: string) =>
        owner.db
          .insert(auditEvent)
          .values({ userId: user.id, actor: "tidysum", event, proposalId: id, data: {} });
      await log("proposal.approved");
      if (stepDone) await log("action.step_done");
      await log("proposal.confirmed");
      return id;
    };
    const idle = await make(false);
    const carried = await make(true);
    const file = await readFile("drizzle/0058_confirmed_while_waiting.sql", "utf8");
    const scoped = file.replace(
      "WHERE p.state = 'confirmed'",
      `WHERE p.user_id = '${user.id}' AND p.state = 'confirmed'`,
    );
    expect(scoped).not.toBe(file);
    await owner.db.execute(sql.raw(scoped));
    const states = await owner.db
      .select({ id: proposal.id, state: proposal.state })
      .from(proposal)
      .where(eq(proposal.userId, user.id));
    expect(Object.fromEntries(states.map((r) => [r.id, r.state]))).toEqual({
      [idle]: "dismissed",
      [carried]: "confirmed",
    });
  });
});

describe("migration 0067: a 401(k) rate confirmed though never set", () => {
  it("withdraws a raise nobody carried out that the plan's percent still falls short of", async () => {
    const [user] = await owner.db
      .insert(appUser)
      .values({ displayName: "Rate repair test" })
      .returning({ id: appUser.id });
    if (!user) throw new Error("no user");
    const policy = await loadPolicyFile("policy.example.json");
    await activatePolicy(owner.db, user.id, policy);
    const [it0] = await owner.db
      .insert(item)
      .values({
        userId: user.id,
        source: "plaid",
        plaidItemId: "rate-repair",
        institutionName: "Plan Co",
      })
      .returning();
    if (!it0) throw new Error("no item");
    const [plan] = await owner.db
      .insert(account)
      .values({
        userId: user.id,
        itemId: it0.id,
        name: "401(k)",
        type: "investment",
        subtype: "401k",
      })
      .returning();
    if (!plan) throw new Error("no account");
    // The plan's record now says 28% (pre-tax 26 and Roth 2).
    await owner.db.insert(workplacePlan).values({
      accountId: plan.id,
      userId: user.id,
      facts: { contributions: { base: { pretax: "26", roth: "2" } } },
      asOf: "2026-12-01",
    });
    let n = 0;
    const make = async (o: {
      title?: string;
      events?: { event: string; data?: object }[];
      draft?: string;
      kind?: "raise" | "lower";
      detector?: string;
    }) => {
      const kind = o.kind ?? "raise";
      const key = `${o.detector ?? "retirement_rate"}:${plan.id}:${2020 + n++}:${kind}`;
      await owner.db.insert(misallocation).values({
        userId: user.id,
        key,
        category: "securities",
        detector: o.detector ?? "retirement_rate",
        summary: "Short of the limit.",
        annualCost: "500.00",
        accountIds: [plan.id],
        action: "Set your Acme 401(k) contributions",
        inputs: { kind, current_percent: "6", new_percent: "43" },
        state: "resolved",
        decidedAt: new Date(),
      });
      const id = crypto.randomUUID();
      await owner.db.insert(proposal).values({
        id,
        userId: user.id,
        policyVersionId: policy.versionId,
        source: "tidysum",
        title: o.title ?? "Set your Acme 401(k) contributions to 43% for the rest of 2026",
        rationale: "Short of the limit.",
        state: "confirmed",
        category: "securities",
        findingKey: key,
        validation: { violations: [], warnings: [], numbers: {} },
        decidedAt: new Date(),
        draftedFrom: o.draft
          ? ({ action: "Set it", inputs: { kind, new_percent: o.draft } } as never)
          : null,
      });
      const log = (event: string, data: object = {}) =>
        owner.db
          .insert(auditEvent)
          .values({ userId: user.id, actor: "tidysum", event, proposalId: id, data });
      await log("proposal.approved");
      for (const e of o.events ?? []) await log(e.event, e.data);
      await log("proposal.confirmed");
      return id;
    };
    // Approved for 43% (in its title), the record says 28%, nobody did it: the incident.
    const stray = await make({});
    // Its draft says 30%: still short, withdrawn too.
    const drafted = await make({ title: "Raise the 401(k)", draft: "30" });
    // Done in some way the log shows: kept.
    const kept = [
      await make({ events: [{ event: "action.step_done" }] }),
      await make({ events: [{ event: "proposal.done" }] }),
      await make({ events: [{ event: "action.owner_did" }] }),
      await make({ events: [{ event: "proposal.confirmed", data: { by_follow_up: "x" } }] }),
      // Reached: the record is at or past what it was approved for.
      await make({ title: "Set your Acme 401(k) contributions to 28% for the rest of 2026" }),
      await make({ title: "Raise the 401(k)", draft: "20" }),
      // No percent to compare, a lower, or another detector: left alone.
      await make({ title: "Raise the 401(k)" }),
      await make({ kind: "lower" }),
      await make({ detector: "fund_fee" }),
    ];
    const file = await readFile("drizzle/0067_rate_never_set.sql", "utf8");
    const scoped = file.replace(
      "WHERE p.state = 'confirmed'",
      `WHERE p.user_id = '${user.id}' AND p.state = 'confirmed'`,
    );
    expect(scoped).not.toBe(file);
    await owner.db.execute(sql.raw(scoped));
    const states = await owner.db
      .select({ id: proposal.id, state: proposal.state })
      .from(proposal)
      .where(eq(proposal.userId, user.id));
    expect(Object.fromEntries(states.map((r) => [r.id, r.state]))).toEqual({
      [stray]: "dismissed",
      [drafted]: "dismissed",
      ...Object.fromEntries(kept.map((id) => [id, "confirmed"])),
    });
  });
});

describe("new money action", () => {
  const mix = (basis: "catch_up" | "target", split: [string, string][]) =>
    ({
      state: "ready",
      as_of: TODAY,
      buckets: [
        { key: "intl_stocks", label: "International stocks" },
        { key: "bonds_and_cash", label: "Bonds and cash" },
      ],
      new_money: {
        basis,
        catch_up: basis === "catch_up" ? "22" : null,
        split: split.map(([bucket, percent]) => ({
          bucket,
          percent,
          buy: { ticker: bucket === "intl_stocks" ? "VXUS" : "BND", name: null, held: false },
        })),
      },
    }) as unknown as AllocationResult;
  const under = mix("catch_up", [["intl_stocks", "100"]]);
  const newMoney = async () => {
    const list = await listActions(agentDb, TODAY);
    return [...list.queue, ...list.in_progress].find((a) => a.finding_key === NEW_MONEY_KEY);
  };

  it("puts where new money goes on a card, in percentages, with no selling", async () => {
    expect(await draftActions(owner.db, userId, new Date(), under)).toMatchObject({ drafted: 1 });
    const a = await newMoney();
    expect(a).toMatchObject({
      title: "Invest new money toward your target mix",
      carried_by: "agent",
      category: "securities",
      expected_annual_value: null,
      steps: [
        {
          text: "Put the money you invest from each paycheck into international stocks (VXUS)",
          by: "agent",
          needs_you: "Review the order and press Submit",
        },
        { text: "Leave everything you already hold as it is", by: "you" },
      ],
    });
    expect(await draftActions(owner.db, userId, new Date(), under)).toMatchObject({
      drafted: 0,
      updated: 0,
    });
    // Without the allocation, the action is left alone.
    expect(await draftActions(owner.db, userId)).toMatchObject({ withdrawn: 0, confirmed: 0 });
  });

  it("follows a new split while it waits", async () => {
    const both = mix("catch_up", [
      ["intl_stocks", "70"],
      ["bonds_and_cash", "30"],
    ]);
    expect(await draftActions(owner.db, userId, new Date(), both)).toMatchObject({ updated: 1 });
    const a = await newMoney();
    expect(a?.rationale).toBe(
      "Each paycheck you invest goes to international stocks + bonds and cash, so your mix drifts back to its target with no selling.",
    );
    expect(a?.steps[1]?.text).toBe(
      "Put 30% of what you invest from each paycheck into bonds and cash (BND)",
    );
  });

  it("follows a new split once approved too, and says so in the audit log", async () => {
    const a = await newMoney();
    if (!a) throw new Error("no new money action");
    expect(await approveProposal(owner.db, agentDb, userId, a.id, TODAY, "test")).toMatchObject({
      approved: true,
    });
    expect(await draftActions(owner.db, userId, new Date(), under)).toMatchObject({ updated: 1 });
    const now = await newMoney();
    expect(now).toMatchObject({ id: a.id, state: "approved" });
    expect(now?.steps.map((s) => s.text)).toEqual([
      "Put the money you invest from each paycheck into international stocks (VXUS)",
      "Leave everything you already hold as it is",
    ]);
    expect((await events(a.id)).at(-1)).toBe("proposal.revised");
    expect(await draftActions(owner.db, userId, new Date(), under)).toMatchObject({ updated: 0 });
  });

  it("is confirmed once the mix reaches its target", async () => {
    const a = await newMoney();
    if (!a) throw new Error("no new money action");
    const onTarget = mix("target", [["intl_stocks", "30"]]);
    expect(await draftActions(owner.db, userId, new Date(), onTarget)).toMatchObject({
      confirmed: 1,
      drafted: 0,
    });
    const done = (await listActions(agentDb, TODAY)).finished.find((x) => x.id === a.id);
    expect(done?.state).toBe("confirmed");
  });

  it("don't suggest again keeps it away for a month", async () => {
    expect(await draftActions(owner.db, userId, new Date(), under)).toMatchObject({ drafted: 1 });
    const a = await newMoney();
    if (!a) throw new Error("no new money action");
    expect(await decideAction(owner.db, userId, a.id, "dismiss", "test", TODAY)).toBe(true);
    expect(await draftActions(owner.db, userId, new Date(), under)).toMatchObject({ drafted: 0 });
    const later = new Date(Date.now() + 31 * 86_400_000);
    expect(await draftActions(owner.db, userId, later, under)).toMatchObject({ drafted: 1 });
  });

  it("is withdrawn while waiting when investing is off", async () => {
    const off = { state: "off", as_of: TODAY } as AllocationResult;
    expect(await draftActions(owner.db, userId, new Date(), off)).toMatchObject({ withdrawn: 1 });
    expect(await newMoney()).toBeUndefined();
  });

  it("carries what the drift costs while the mix is outside its band, with no action of its own", async () => {
    const later = new Date(Date.now() + 31 * 86_400_000);
    expect(await draftActions(owner.db, userId, later, under)).toMatchObject({ drafted: 1 });
    expect((await newMoney())?.expected_annual_value).toBeNull();
    const [drift] = await owner.db
      .insert(misallocation)
      .values({
        userId,
        key: "allocation_drift",
        category: "securities",
        detector: "allocation_drift",
        summary: "Your mix is outside its 5-point band.",
        annualCost: "42.00",
        accountIds: [],
        action: "Invest new money toward your target mix",
        inputs: {},
      })
      .returning({ id: misallocation.id });
    expect(await draftActions(owner.db, userId, later, under)).toMatchObject({
      drafted: 0,
      updated: 1,
    });
    expect((await newMoney())?.expected_annual_value).toBe("42.00");
    const all = await owner.db.select().from(proposal).where(eq(proposal.userId, userId));
    expect(all.some((p) => p.findingKey === "allocation_drift")).toBe(false);
    // Back inside the band, the value goes and the action stays.
    await owner.db
      .update(misallocation)
      .set({ state: "resolved", decidedAt: new Date() })
      .where(eq(misallocation.id, drift?.id ?? ""));
    expect(await draftActions(owner.db, userId, later, under)).toMatchObject({ updated: 1 });
    expect((await newMoney())?.expected_annual_value).toBeNull();
  });
});

describe("approved 401(k) percent", () => {
  const key = (n: string) => `retirement_rate:${n}:2026:raise`;
  const inputs = (pct: string) => ({
    plan_name: "Acme 401(k)",
    kind: "raise",
    year: 2026,
    this_year: true,
    new_percent: pct,
    prefer: "pretax",
  });
  async function rateFinding(k: string, pct: string) {
    const [f] = await owner.db
      .insert(misallocation)
      .values({
        userId,
        key: k,
        category: "securities",
        detector: "retirement_rate",
        summary: `${pct}% for the 2 paychecks left reaches it.`,
        annualCost: "500.00",
        accountIds: [ids.checking],
        action: `Set your Acme 401(k) contributions to ${pct}% for the rest of 2026`,
        inputs: inputs(pct),
      })
      .returning({ id: misallocation.id });
    if (!f) throw new Error("no finding");
    await draftActions(owner.db, userId);
    const [p] = await owner.db
      .update(proposal)
      .set({ state: "approved", decidedAt: new Date() })
      .where(and(eq(proposal.userId, userId), eq(proposal.findingKey, k)))
      .returning({ id: proposal.id });
    if (!p) throw new Error("no action");
    return { finding: f.id, action: p.id };
  }
  const setPercent = (id: string, pct: string) =>
    owner.db
      .update(misallocation)
      .set({
        summary: `${pct}% for the 2 paychecks left reaches it.`,
        action: `Set your Acme 401(k) contributions to ${pct}% for the rest of 2026`,
        inputs: inputs(pct),
      })
      .where(eq(misallocation.id, id));

  it("goes back to the owner when the percent changes before an agent starts", async () => {
    const { finding, action } = await rateFinding(key("a"), "43");
    await setPercent(finding, "29");
    expect(await draftActions(owner.db, userId)).toMatchObject({ updated: 1 });
    const back = await getAction(agentDb, action, TODAY);
    expect(back).toMatchObject({
      state: "proposed",
      title: "Set your Acme 401(k) contributions to 29% for the rest of 2026",
    });
    expect(back?.steps[0]?.text).toMatch(/29% of base pay/);
    expect(await events(action)).toEqual(["proposal.created", "proposal.revised"]);
    // Nothing moves on a rerun.
    expect(await draftActions(owner.db, userId)).toMatchObject({ updated: 0 });
  });

  it("stays approved once an agent has started on it", async () => {
    const { finding, action } = await rateFinding(key("b"), "43");
    await owner.db.insert(auditEvent).values({
      userId,
      actor: "mcp:test",
      event: "action.started",
      proposalId: action,
      data: {},
    });
    await setPercent(finding, "29");
    await draftActions(owner.db, userId);
    expect(await getAction(agentDb, action, TODAY)).toMatchObject({
      state: "approved",
      title: "Set your Acme 401(k) contributions to 43% for the rest of 2026",
    });
  });
});

describe("approved actions follow fresh numbers", () => {
  it("tells a small drift, a material change and no change apart", () => {
    const a = (_title: string, ...steps: string[]) => steps.map((text) => ({ text, by: "agent" }));
    const was = a("Move cash", "Move about $10,000 from Checking into it");
    expect(numbersChange(was, a("Move cash", "Move about $10,300 from Checking into it"))).toBe(
      "same",
    );
    expect(numbersChange(was, a("Move cash", "Move about $8,000 from Checking into it"))).toBe(
      "minor",
    );
    expect(numbersChange(was, a("Move cash", "Move about $10,900 from Checking into it"))).toBe(
      "minor",
    );
    expect(numbersChange(was, a("Move cash", "Move about $11,500 from Checking into it"))).toBe(
      "material",
    );
    expect(numbersChange(was, a("Move cash", "Move about $10,000 from Savings into it"))).toBe(
      "material",
    );
    expect(
      numbersChange(was, a("Move cash", "Move about $10,000 from Checking into it", "Check it")),
    ).toBe("material");
    // A percent or a year isn't an amount: any change is the owner's to approve.
    expect(numbersChange(a("Set 43%", "Set it to 43%"), a("Set 29%", "Set it to 29%"))).toBe(
      "material",
    );
    expect(numbersChange(a("x", "For 2026: $7,000"), a("x", "For 2027: $7,000"))).toBe("material");
    expect(numbersChange(a("x", "Pay £1,000"), a("x", "Pay £900"))).toBe("minor");
  });

  let n = 0;
  async function approvedPayment(amount: string, decidedAt: Date | null = null) {
    const k = `extra_payment:fresh-${++n}`;
    const [f] = await owner.db
      .insert(misallocation)
      .values({
        userId,
        key: k,
        category: "debt",
        detector: "extra_payment",
        summary: "The loan costs more than the cash earns.",
        annualCost: "100.00",
        accountIds: [ids.checking],
        action: `Pay an extra ${amount} on the loan`,
        inputs: {},
      })
      .returning({ id: misallocation.id });
    if (!f) throw new Error("no finding");
    await draftActions(owner.db, userId);
    const [p] = await owner.db
      .update(proposal)
      .set({ state: "approved", decidedAt: decidedAt ?? new Date() })
      .where(and(eq(proposal.userId, userId), eq(proposal.findingKey, k)))
      .returning({ id: proposal.id });
    if (!p) throw new Error("no action");
    return { finding: f.id, action: p.id };
  }
  const setAmount = (id: string, amount: string, annualCost = "100.00") =>
    owner.db
      .update(misallocation)
      .set({ action: `Pay an extra ${amount} on the loan`, annualCost })
      .where(eq(misallocation.id, id));
  const agentReport = (action: string, event: string, data: object = {}) =>
    owner.db
      .insert(auditEvent)
      .values({ userId, actor: "mcp:test", event, proposalId: action, data });

  it("keeps the approved words when amounts barely move, and follows the price", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await setAmount(finding, "$1,020", "120.00");
    await draftActions(owner.db, userId);
    expect(await getAction(agentDb, action, TODAY)).toMatchObject({
      state: "approved",
      title: "Pay an extra $1,000 on the loan",
      expected_annual_value: "120.00",
    });
    expect(await events(action)).toEqual(["proposal.created"]);
  });

  it("follows amounts that moved a little and stays approved, saying so", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await setAmount(finding, "$900");
    expect(await draftActions(owner.db, userId)).toMatchObject({ updated: 1 });
    const now = await getAction(agentDb, action, TODAY);
    expect(now).toMatchObject({ state: "approved", title: "Pay an extra $900 on the loan" });
    expect(now?.steps[0]?.text).toBe("Pay an extra $900 on the loan");
    expect(await events(action)).toEqual(["proposal.created", "proposal.refreshed"]);
    expect(await draftActions(owner.db, userId)).toMatchObject({ updated: 0 });
    const feed = await listActivity(agentDb, 200);
    expect(feed.some((e) => e.event === "proposal.refreshed" && e.proposal_id === action)).toBe(
      true,
    );
  });

  it("goes back to the owner when it would move much more money than they approved", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await setAmount(finding, "$2,000");
    expect(await draftActions(owner.db, userId)).toMatchObject({ updated: 1 });
    const back = await getAction(agentDb, action, TODAY);
    expect(back).toMatchObject({ state: "proposed", title: "Pay an extra $2,000 on the loan" });
    expect(back?.revised_at).toBeTruthy();
    expect(await events(action)).toEqual(["proposal.created", "proposal.revised"]);
  });

  it("starts over a run an agent stopped before any step, once it goes back", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await agentReport(action, "action.started");
    await agentReport(action, "action.stopped", { note: "The site shows a different balance" });
    expect((await getAction(agentDb, action, TODAY))?.progress?.status).toBe("stopped");
    await setAmount(finding, "$2,500");
    await draftActions(owner.db, userId);
    const back = await getAction(agentDb, action, TODAY);
    expect(back).toMatchObject({ state: "proposed", progress: null });
    expect(await events(action)).toEqual([
      "proposal.created",
      "action.started",
      "action.stopped",
      "proposal.revised",
      "action.revised",
    ]);
    // Approved again, it is ready for the owner's agent like a new one.
    await owner.db
      .update(proposal)
      .set({ state: "approved", decidedAt: new Date() })
      .where(eq(proposal.id, action));
    const queue = await listActions(agentDb, TODAY);
    expect(queue.in_progress.find((a) => a.id === action)?.progress).toBeNull();
  });

  it("leaves a run an agent is part way through as it is", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await agentReport(action, "action.started");
    await agentReport(action, "action.step_done", { step: 1 });
    await agentReport(action, "action.stopped", { note: "Waiting on the bank" });
    await setAmount(finding, "$2,500");
    await draftActions(owner.db, userId);
    expect(await getAction(agentDb, action, TODAY)).toMatchObject({
      state: "approved",
      title: "Pay an extra $1,000 on the loan",
    });
    // Its why still reads as the finding does now: words only, nothing to approve again.
    await owner.db
      .update(misallocation)
      .set({ summary: "The loan charges 9% a year." })
      .where(eq(misallocation.id, finding));
    await draftActions(owner.db, userId);
    expect(await getAction(agentDb, action, TODAY)).toMatchObject({
      state: "approved",
      title: "Pay an extra $1,000 on the loan",
      rationale: "The loan charges 9% a year.",
    });
  });

  it("doesn't ask again when only Tidysum's wording changed", async () => {
    const { action } = await approvedPayment("$1,000");
    // An older version of Tidysum wrote the step differently, from the same finding.
    await owner.db
      .update(proposal)
      .set({ steps: [{ text: "Make an extra payment of $1,000 on the loan", by: "agent" }] })
      .where(eq(proposal.id, action));
    await draftActions(owner.db, userId);
    const now = await getAction(agentDb, action, TODAY);
    expect(now).toMatchObject({ state: "approved" });
    expect(now?.steps[0]?.text).toBe("Pay an extra $1,000 on the loan");
    expect(await events(action)).toEqual(["proposal.created"]);
  });

  it("goes back from a quiet refresh to what was approved when the numbers return", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await setAmount(finding, "$900");
    await draftActions(owner.db, userId);
    await setAmount(finding, "$990");
    await draftActions(owner.db, userId);
    expect((await getAction(agentDb, action, TODAY))?.steps[0]?.text).toBe(
      "Pay an extra $1,000 on the loan",
    );
    // Measured against what was approved, not the last refresh: no creeping up 10% at a time.
    await setAmount(finding, "$1,080");
    await draftActions(owner.db, userId);
    await setAmount(finding, "$1,150");
    await draftActions(owner.db, userId);
    expect((await getAction(agentDb, action, TODAY))?.state).toBe("proposed");
  });

  it("takes an older wording with the same numbers as what was approved, for an older action", async () => {
    const { action } = await approvedPayment("$1,000");
    await owner.db
      .update(proposal)
      .set({
        draftedFrom: null,
        steps: [{ text: "Make an extra payment of $1,000 on the loan", by: "agent" }],
      })
      .where(eq(proposal.id, action));
    await draftActions(owner.db, userId);
    const now = await getAction(agentDb, action, TODAY);
    expect(now?.state).toBe("approved");
    expect(now?.steps[0]?.text).toBe("Pay an extra $1,000 on the loan");
    expect(await events(action)).toEqual(["proposal.created"]);
  });

  it("compares an action approved before Tidysum kept its finding with its own steps", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await owner.db.update(proposal).set({ draftedFrom: null }).where(eq(proposal.id, action));
    await draftActions(owner.db, userId);
    const [row] = await owner.db.select().from(proposal).where(eq(proposal.id, action));
    expect(row?.draftedFrom).toMatchObject({ action: "Pay an extra $1,000 on the loan" });
    await owner.db.update(proposal).set({ draftedFrom: null }).where(eq(proposal.id, action));
    await setAmount(finding, "$3,000");
    await draftActions(owner.db, userId);
    expect((await getAction(agentDb, action, TODAY))?.state).toBe("proposed");
  });

  it("withdraws an approved action a day after what it fixes went away", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    const busy = await approvedPayment("$1,000");
    await agentReport(busy.action, "action.started");
    const gone = (id: string, at: Date) =>
      owner.db
        .update(misallocation)
        .set({ state: "withdrawn", decidedAt: at })
        .where(eq(misallocation.id, id));
    await gone(finding, new Date(Date.now() - 3_600_000));
    await gone(busy.finding, new Date(Date.now() - 3 * 86_400_000));
    await draftActions(owner.db, userId);
    // An hour isn't long enough: a finding can flicker.
    expect((await getAction(agentDb, action, TODAY))?.state).toBe("approved");
    await gone(finding, new Date(Date.now() - 2 * 86_400_000));
    expect(await draftActions(owner.db, userId)).toMatchObject({ withdrawn: 1 });
    expect((await getAction(agentDb, action, TODAY))?.state).toBe("dismissed");
    expect(await events(action)).toEqual(["proposal.created", "proposal.withdrawn"]);
    // One an agent is carrying out stays: the agent checks the site and stops if it's moot.
    expect((await getAction(agentDb, busy.action, TODAY))?.state).toBe("approved");
  });

  it("never confirms an approved action still waiting for calm markets when its finding goes away", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await owner.db.update(proposal).set({ waitFor: "calm_markets" }).where(eq(proposal.id, action));
    const resolved = (at: Date) =>
      owner.db
        .update(misallocation)
        .set({ state: "resolved", decidedAt: at })
        .where(eq(misallocation.id, finding));
    // A sync that briefly misses a holding: an hour later it is still waiting, not "took effect".
    await resolved(new Date(Date.now() - 3_600_000));
    expect(await draftActions(owner.db, userId)).toMatchObject({ confirmed: 0 });
    expect((await getAction(agentDb, action, TODAY))?.state).toBe("approved");
    // Gone for a day, it no longer applies: withdrawn, never shown as done.
    await resolved(new Date(Date.now() - 2 * 86_400_000));
    expect(await draftActions(owner.db, userId)).toMatchObject({ confirmed: 0, withdrawn: 1 });
    expect((await getAction(agentDb, action, TODAY))?.state).toBe("dismissed");
    expect(await events(action)).toEqual(["proposal.created", "proposal.withdrawn"]);
  });

  it("shows a finished action with the numbers from when it was done, not today's", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    const key = (await getAction(agentDb, action, TODAY))?.finding_key ?? "";
    const seen = (at: string, inputs: object) =>
      owner.db.insert(auditEvent).values({
        userId,
        at: new Date(at),
        actor: "tidysum",
        event: "misallocation.changed",
        data: { misallocation_id: finding, key, inputs },
      });
    await seen("2026-11-10T00:00:00Z", { new_percent: "21" });
    await seen("2026-11-14T00:00:00Z", { new_percent: "28" });
    await owner.db
      .update(proposal)
      .set({ state: "confirmed", decidedAt: new Date("2026-11-16T00:00:00Z") })
      .where(eq(proposal.id, action));
    // Today the finding asks for something else.
    await seen("2026-12-02T00:00:00Z", { new_percent: "29" });
    await owner.db
      .update(misallocation)
      .set({ inputs: { new_percent: "29" } })
      .where(eq(misallocation.id, finding));
    const done = await getAction(agentDb, action, TODAY);
    expect(done?.finding?.inputs).toEqual({ new_percent: "28" });
  });
  it("doesn't confirm an action its agent paused with steps left, until it finishes", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    await agentReport(action, "action.started");
    await agentReport(action, "action.step_done", { step: 1 });
    await agentReport(action, "action.paused", {
      step: 2,
      until: "2026-12-11",
      next: "Check the deposit landed, then invest it",
    });
    await owner.db
      .update(misallocation)
      .set({ state: "resolved", decidedAt: new Date(Date.now() - 2 * 86_400_000) })
      .where(eq(misallocation.id, finding));
    // The money left the bank, but the agent has the rest to do: not "took effect" yet.
    expect(await draftActions(owner.db, userId)).toMatchObject({ confirmed: 0, withdrawn: 0 });
    expect(await getAction(agentDb, action, TODAY)).toMatchObject({
      state: "approved",
      confirm: null,
    });
    await agentReport(action, "action.started");
    await agentReport(action, "action.step_done", { step: 2 });
    await agentReport(action, "action.finished", { note: "Invested it" });
    expect(await draftActions(owner.db, userId)).toMatchObject({ confirmed: 1 });
    expect(await getAction(agentDb, action, TODAY)).toMatchObject({
      state: "confirmed",
      confirm: { kind: "seen" },
      done_note: "Invested it",
      done_by: "agent",
    });
  });

  it("keeps a new card's value current while its agent waits for an invite", async () => {
    const policy = await loadPolicyFile("policy.example.json");
    const card = { category: "card" as const, action: "Get the Harbor Card", inputs: {} };
    const [found] = await owner.db
      .insert(misallocation)
      .values({
        ...card,
        userId,
        key: "card_wallet:harbor",
        detector: "card_wallet",
        summary: "Adding Harbor Card would earn almost nothing more, on top of the Zoom Card.",
        annualCost: "0.40",
        accountIds: [],
        state: "open",
      })
      .returning({ id: misallocation.id });
    if (!found) throw new Error("no finding");
    const id = crypto.randomUUID();
    await owner.db.insert(proposal).values({
      id,
      userId,
      policyVersionId: policy.versionId,
      source: "tidysum",
      title: card.action,
      rationale: "Adding Harbor Card would earn about $113 a year more.",
      state: "approved",
      category: "card",
      expectedAnnualValue: "113.00",
      findingKey: "card_wallet:harbor",
      validation: { violations: [], warnings: [], numbers: {} },
      steps: [{ text: "Apply for the Harbor Card", by: "agent" }],
      decidedAt: new Date(),
    });
    await agentReport(id, "action.started");
    await agentReport(id, "action.paused", { step: 1, until: "2026-12-11", next: "Look again" });
    await draftActions(owner.db, userId);
    // Its why and its value both follow; its steps stay as approved.
    expect(await getAction(agentDb, id, TODAY)).toMatchObject({
      state: "approved",
      expected_annual_value: "0.40",
      rationale: expect.stringContaining("almost nothing more"),
      steps: [{ text: "Apply for the Harbor Card" }],
    });
    // Written up by the owner's agent, its value follows just the same.
    await owner.db
      .update(proposal)
      .set({ source: "mcp:test", expectedAnnualValue: "113.00" })
      .where(eq(proposal.id, id));
    await draftActions(owner.db, userId);
    expect((await getAction(agentDb, id, TODAY))?.expected_annual_value).toBe("0.40");
    await owner.db.delete(misallocation).where(eq(misallocation.id, found.id));
  });

  it("confirms a spare-cash move once the cash left, though its agent paused to invest it", async () => {
    const policy = await loadPolicyFile("policy.example.json");
    await owner.db.insert(misallocation).values({
      userId,
      key: "spare_cash",
      category: "securities",
      detector: "spare_cash",
      summary: "Cash above the buffer.",
      annualCost: "100.00",
      accountIds: [ids.checking],
      action: "Move the cash above your buffer to Broker individual",
      inputs: {},
      state: "resolved",
      decidedAt: new Date(Date.now() - 2 * 86_400_000),
    });
    const id = crypto.randomUUID();
    await owner.db.insert(proposal).values({
      id,
      userId,
      policyVersionId: policy.versionId,
      source: "tidysum",
      title: "Move the cash above your buffer to Broker individual",
      rationale: "Cash above the buffer.",
      state: "approved",
      category: "securities",
      findingKey: "spare_cash",
      validation: { violations: [], warnings: [], numbers: {} },
      steps: [
        { text: "Move about $5,000 to Broker individual", by: "agent" },
        { text: "In Broker individual, buy SGOV with it", by: "agent" },
      ],
      decidedAt: new Date(),
    });
    await agentReport(id, "action.started");
    await agentReport(id, "action.step_done", { step: 1 });
    await agentReport(id, "action.paused", { step: 2, until: "2026-12-11", next: "Invest it" });
    // Approved before the move stopped investing it: it must not go on to buy anything.
    await draftActions(owner.db, userId);
    expect((await getAction(agentDb, id, TODAY))?.state).toBe("confirmed");
  });

  it("says how each finished action stands: seen, checking, or nothing left to wait for", async () => {
    const { finding, action } = await approvedPayment("$1,000");
    const policy = await loadPolicyFile("policy.example.json");
    const make = async (title: string, over: Partial<typeof proposal.$inferInsert> = {}) => {
      const id = crypto.randomUUID();
      await owner.db.insert(proposal).values({
        id,
        userId,
        policyVersionId: policy.versionId,
        source: "owner",
        title,
        rationale: title,
        state: "done",
        category: "cash",
        validation: { violations: [], warnings: [], numbers: {} },
        decidedAt: new Date(),
        ...over,
      });
      return id;
    };
    // Done at a site no sync sees (Venmo): nothing will ever confirm it, so it isn't waiting.
    const venmo = await make("Verify the bank in Venmo");
    await owner.db.insert(auditEvent).values({
      userId,
      actor: "mcp:test",
      event: "proposal.done",
      proposalId: venmo,
      data: { by_owner: true, note: "You verified it" },
    });
    // A 401(k) election done, with its check still to come on a day; the check, once done, is final.
    const election = await make("Raise the 401(k)", { category: "securities" });
    const check = await make("Check the paycheck took it", {
      state: "approved",
      followUpOf: election,
      notBefore: "2026-12-15",
    });
    // Its finding is still found: the next syncs show whether it took effect.
    await owner.db.update(proposal).set({ state: "done" }).where(eq(proposal.id, action));
    const confirmOfId = async (id: string) => (await getAction(agentDb, id, TODAY))?.confirm;
    expect(await confirmOfId(venmo)).toEqual({ kind: "final" });
    expect(await confirmOfId(election)).toEqual({ kind: "check", on: "2026-12-15" });
    expect(await confirmOfId(action)).toEqual({ kind: "sync" });
    expect(await getAction(agentDb, venmo, TODAY)).toMatchObject({
      done_note: "You verified it",
      done_by: "owner",
    });
    // The owner marks the check done on the page: it confirms what it checked.
    expect(await decideAction(owner.db, userId, check, "done", "admin", TODAY)).toBe(true);
    expect(await confirmOfId(check)).toEqual({ kind: "final" });
    expect(await getAction(agentDb, election, TODAY)).toMatchObject({
      state: "confirmed",
      confirm: { kind: "checked" },
    });
    // Its finding withdrawn for another reason: nothing will show it now either.
    await owner.db
      .update(misallocation)
      .set({ state: "withdrawn", decidedAt: new Date() })
      .where(eq(misallocation.id, finding));
    expect(await confirmOfId(action)).toEqual({ kind: "final" });
    const finished = (await listActions(agentDb, TODAY)).finished;
    expect(finished.find((a) => a.id === venmo)?.confirm).toEqual({ kind: "final" });
  });
});

describe("plainAccount", () => {
  it("names an account the way people do", () => {
    const cases: [string, string | null, string | null, string][] = [
      [
        "Jane Doe - Brokerage Account - ****5501 (Margin)",
        "5501",
        "Vanguard",
        "Vanguard Brokerage Account ending 5501",
      ],
      [
        "Self-Directed",
        "6611",
        "Principal Financial Group - Participant Logon",
        "Principal Self-Directed ending 6611",
      ],
      ["Chase Total Checking", "1234", "Chase", "Chase Total Checking ending 1234"],
      ["Cash Plus Account - ****2572", null, null, "Cash Plus Account"],
      ["X Money", "9876", "X Payments LLC", "X Money ending 9876"],
      ["Individual - TOD", "1234", "Fidelity Investments", "Fidelity Individual TOD ending 1234"],
      ["Joint - Brokerage", null, "Chase", "Chase Joint Brokerage"],
      [
        "Jane Doe - Brokerage Account - 12345678",
        "5678",
        "Vanguard",
        "Vanguard Brokerage Account ending 5678",
      ],
      [
        "Checking - 1234",
        "1234",
        "The Huntington National Bank",
        "Huntington Checking ending 1234",
      ],
      [
        "Adv Plus Banking",
        "4444",
        "Bank of America",
        "Bank of America Adv Plus Banking ending 4444",
      ],
      ["Schwab One Account", "2222", "Charles Schwab", "Schwab One Account ending 2222"],
      ["Target Retirement 2045", "2045", "Vanguard", "Vanguard Target Retirement 2045 ending 2045"],
      ["Brokerage ...7788", "7788", "Robinhood", "Robinhood Brokerage ...7788"],
    ];
    for (const [name, mask, bank, said] of cases) expect(plainAccount(name, mask, bank)).toBe(said);
  });
});
