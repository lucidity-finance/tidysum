import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Big from "big.js";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { bonusSteps } from "../src/actions/actions.js";
import { type BonusCatalog, parseBonusCatalog } from "../src/bonuses/catalog.js";
import { bonusFollowUps, ownerBonuses, recordBonus, setHomeState } from "../src/bonuses/claims.js";
import { homeStateFrom, payFrom, readBonusProgress } from "../src/bonuses/facts.js";
import { type BonusFacts, planBonuses, withHeldBonuses } from "../src/bonuses/find.js";
import { connect } from "../src/db/client.js";
import {
  account,
  balanceSnapshot,
  bonusClaim,
  item,
  misallocation,
  proposal,
  transaction,
} from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import {
  type Catalogs,
  compareWithSpare,
  detectMisallocations,
} from "../src/misallocation/detect.js";
import { refreshMisallocations } from "../src/misallocation/ledger.js";
import { loadPolicyFile } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";
import { parseCatalog } from "../src/products/catalog.js";
import { payerKey } from "../src/spending/paychecks.js";
import { ownerUserId } from "./users.js";

const offer = (over: Record<string, unknown>) => ({
  kind: "bank",
  provider: "Test Bank, N.A.",
  institutions: ["test bank"],
  name: "Test Checking",
  bonus: [{ needs: "1000", amount: "300" }],
  requirement: {
    type: "direct_deposit",
    within_days: 90,
    text: "$1,000 of direct deposits in 90 days",
  },
  paid_by_day: 120,
  monthly_fee: "0.00",
  taxed: true,
  new_to: "checking",
  eligibility: "New checking customers only.",
  inquiry: "chexsystems",
  how: "Open it online.",
  source_url: "https://bank.example/offer",
  verified_on: "2026-12-01",
  ...over,
});

const catalog = parseBonusCatalog({
  version: 1,
  offers: [
    offer({
      id: "big-bank-400",
      provider: "Big Bank",
      institutions: ["big bank"],
      name: "Big Checking",
      bonus: [{ needs: "1000", amount: "400" }],
    }),
    offer({ id: "test-bank-300" }),
    offer({
      id: "tiered-500",
      provider: "Tier Bank",
      institutions: ["tier bank"],
      name: "Tier Checking",
      bonus: [
        { needs: "2000", amount: "100" },
        { needs: "5000", amount: "300" },
        { needs: "10000", amount: "500" },
      ],
      open_by: "2027-01-31",
    }),
    offer({
      id: "south-400",
      provider: "South Bank",
      institutions: ["south bank"],
      name: "South Checking",
      bonus: [{ needs: "500", amount: "400" }],
      monthly_fee: "10.00",
      keep_open_days: 90,
      states: ["TN", "GA"],
    }),
    offer({
      id: "card-200",
      kind: "card",
      provider: "Card Bank",
      institutions: ["card bank"],
      name: "Flat Card",
      card_id: "flat-card",
      bonus: [{ needs: "500", amount: "200" }],
      requirement: { type: "card_spend", within_days: 90, text: "$500 in 3 months" },
      taxed: false,
      new_to: "card",
      inquiry: "hard_credit",
      monthly_fee: undefined,
    }),
    offer({
      id: "card-big",
      kind: "card",
      provider: "Card Bank",
      institutions: ["card bank"],
      name: "Fee Card",
      card_id: "fee-card",
      bonus: [{ needs: "5000", amount: "750", points: 75000 }],
      requirement: { type: "card_spend", within_days: 90, text: "$5,000 in 3 months" },
      annual_fee: "95.00",
      taxed: false,
      new_to: "card",
      inquiry: "hard_credit",
      monthly_fee: undefined,
    }),
    offer({
      id: "broker-150",
      kind: "brokerage",
      provider: "Broker",
      institutions: ["broker"],
      name: "Broker account",
      bonus: [
        { needs: "1000", amount: "50" },
        { needs: "5000", amount: "150" },
      ],
      requirement: { type: "deposit", within_days: 60, text: "Deposit new money in 60 days" },
      new_to: "provider",
      inquiry: "none",
    }),
  ],
});

const facts = (over: Partial<BonusFacts> = {}): BonusFacts => ({
  today: "2026-12-04",
  country: "US",
  home_state: "TN",
  tax_rate: { rate: "0.22", assumed: false },
  investing_enabled: true,
  avoid_cards: false,
  accounts: [
    {
      account_id: "a1",
      institution: "big bank",
      type: "depository",
      subtype: "checking",
      paychecks: true,
    },
  ],
  held_card_ids: [],
  pay: { paycheck: "2500.00", every_days: 15, basis: "observed" },
  card_spend: { yearly: "24000.00", reward_rate: "2.00" },
  spare_cash: "12000.00",
  claims: [],
  cards: new Map([
    ["flat-card", { name: "Flat Card", base_rate: "1.5" }],
    ["fee-card", { name: "Fee Card", base_rate: "1" }],
  ]),
  ...over,
});

const item_ = (plan: ReturnType<typeof planBonuses>, id: string) => {
  const i = plan.items.find((x) => x.offer_id === id);
  if (!i) throw new Error(`no ${id}`);
  return i;
};

describe("the welcome bonus catalog", () => {
  it("parses, and every offer cites its provider's own page", async () => {
    const real = parseBonusCatalog(
      JSON.parse(
        await readFile(new URL("../catalog/welcome-bonuses.json", import.meta.url), "utf8"),
      ),
    );
    expect(real.offers.length).toBeGreaterThan(5);
    for (const o of real.offers) {
      expect(o.source_url).toMatch(/^https:\/\//);
      // Forum sites are community notes, never the source of a number.
      expect(o.source_url).not.toMatch(/doctorofcredit|reddit|nerdwallet|flyertalk/);
    }
  });

  it("refuses a card offer without its card", () => {
    expect(() =>
      parseBonusCatalog({
        version: 1,
        offers: [
          offer({
            id: "x",
            kind: "card",
            requirement: { type: "card_spend", within_days: 90, text: "t" },
          }),
        ],
      }),
    ).toThrow(/card_id/);
  });
});

describe("planBonuses", () => {
  it("waits on the Bonuses page when the planner holds it back beside the owner's actions", () => {
    const plan = planBonuses(catalog, facts());
    const next = plan.items.find((i) => i.status === "next");
    if (!next) throw new Error("no bonus to do next");
    const reason = '"Get the Gold Card" comes first: one new card at a time.';
    const held = withHeldBonuses(plan, [
      { key: `welcome_bonus:${next.offer_id}`, reason },
      { key: "card_wallet:other", reason: "not a bonus" },
    ]);
    // The schedule's dates were for doing it now: it waits without them, after dated ones.
    expect(item_(held, next.offer_id)).toMatchObject({
      status: "later",
      why: reason,
      start_on: null,
      meet_by: null,
      paid_by: null,
    });
    expect(
      held.items.at(-1)?.status === "not_for_you" || held.items.at(-1)?.offer_id === next.offer_id,
    ).toBe(true);
    expect(held.total_net).toBe(new Big(plan.total_net).minus(next.net).toFixed(2));
    // Everything else stays as the plan had it.
    expect(held.items.filter((i) => i.offer_id !== next.offer_id)).toEqual(
      plan.items.filter((i) => i.offer_id !== next.offer_id),
    );
    expect(withHeldBonuses(plan, [])).toBe(plan);
  });

  it("never offers a bank bonus where the owner already has a bank account, seen paychecks or not", () => {
    // A savings account whose transactions Plaid doesn't show: no paychecks seen there.
    const savingsOnly = facts({
      accounts: [
        {
          account_id: "a1",
          institution: "big bank",
          type: "depository",
          subtype: "checking",
          paychecks: true,
        },
        {
          account_id: "s1",
          institution: "test bank",
          type: "depository",
          subtype: "savings",
          paychecks: false,
        },
      ],
    });
    expect(item_(planBonuses(catalog, savingsOnly), "test-bank-300")).toMatchObject({
      status: "not_for_you",
      why: "You already have an account at Test Bank; the bonus is for new customers.",
    });
    // A credit card from the same bank doesn't make the owner a banking customer.
    const cardOnly = facts({
      accounts: [
        {
          account_id: "a1",
          institution: "big bank",
          type: "depository",
          subtype: "checking",
          paychecks: true,
        },
        {
          account_id: "c1",
          institution: "test bank",
          type: "credit",
          subtype: "credit card",
          paychecks: false,
        },
      ],
    });
    expect(item_(planBonuses(catalog, cardOnly), "test-bank-300").status).not.toBe("not_for_you");
    // A bonus the owner is already working on stays in progress, never a new suggestion.
    const going = facts({
      accounts: savingsOnly.accounts,
      claims: [
        {
          offer_id: "test-bank-300",
          state: "started",
          account_id: "s1",
          started_on: "2026-11-26",
          deadline_on: "2026-12-20",
          keep_until: null,
          paid_on: null,
          paid_amount: null,
          note: null,
          set_by: "agent",
        },
      ],
    });
    const plan = planBonuses(catalog, going);
    expect(item_(plan, "test-bank-300").status).toBe("in_progress");
    // Other bank bonuses wait until it's met, so its paychecks aren't split elsewhere.
    for (const i of plan.items.filter((x) => x.kind === "bank" && x.offer_id !== "test-bank-300")) {
      if (i.status === "next" || i.status === "later")
        expect(i.start_on! > "2026-12-20").toBe(true);
    }
  });

  it("prices a bonus after tax and leaves out banks the owner already uses", () => {
    const plan = planBonuses(catalog, facts());
    expect(item_(plan, "big-bank-400")).toMatchObject({
      status: "not_for_you",
      why: "You already have an account at Big Bank; the bonus is for new customers.",
    });
    const t = item_(plan, "test-bank-300");
    expect(["next", "later"]).toContain(t.status);
    expect(t.tax).toBe("66.00");
    expect(t.net).toBe("234.00");
    // Only what the bonus needs moves: $1,000 of one paycheck.
    expect(t.per_paycheck).toBe("1000.00");
    expect(t.paychecks).toBe(1);
    expect(t.downsides.join(" ")).toMatch(/ChexSystems/);
    expect(t.downsides.join(" ")).toMatch(/taxable income/);
  });

  it("picks the tier the paychecks reach, and counts a fee the split doesn't waive", () => {
    const plan = planBonuses(
      catalog,
      facts({ pay: { paycheck: "2000.00", every_days: 14, basis: "observed" } }),
    );
    // 90 days hold 5 paychecks after the first period: $10,000 reaches the top tier.
    expect(item_(plan, "tiered-500").tier?.amount).toBe("500");
    const south = item_(plan, "south-400");
    expect(south.costs).toEqual([{ label: "$10 monthly fee", amount: "30.00" }]);
    expect(south.net).toBe("282.00");
    const small = planBonuses(
      catalog,
      facts({ pay: { paycheck: "900.00", every_days: 14, basis: "observed" } }),
    );
    expect(item_(small, "tiered-500").tier?.amount).toBe("100");
  });

  it("needs the owner's state for a state-limited offer", () => {
    expect(item_(planBonuses(catalog, facts({ home_state: null })), "south-400")).toMatchObject({
      status: "not_for_you",
      why: expect.stringMatching(/doesn't know yours/),
    });
    expect(item_(planBonuses(catalog, facts({ home_state: "CA" })), "south-400").why).toBe(
      "Not offered in CA.",
    );
  });

  it("runs at most two bank bonuses at once, and waits for one under way", () => {
    const plan = planBonuses(
      catalog,
      facts({
        claims: [
          {
            offer_id: "big-bank-400",
            state: "started",
            account_id: null,
            started_on: "2026-11-26",
            deadline_on: "2026-12-20",
            keep_until: null,
            paid_on: null,
            paid_amount: null,
            note: null,
            set_by: "owner",
          },
        ],
      }),
    );
    expect(item_(plan, "big-bank-400").status).toBe("in_progress");
    const banks = plan.items.filter((i) => i.kind === "bank" && i.status !== "in_progress");
    for (const b of banks.filter((x) => x.start_on)) expect(b.start_on! > "2026-12-20").toBe(true);
    expect(banks.filter((b) => b.start_on === "2026-12-21").length).toBeGreaterThan(0);
    // On any day, at most two run, and their splits fit one paycheck.
    const placed = banks.filter((b) => b.start_on && b.meet_by);
    for (const d of placed.map((b) => b.start_on as string)) {
      const on = placed.filter((b) => (b.start_on as string) <= d && (b.meet_by as string) >= d);
      expect(on.length).toBeLessThanOrEqual(2);
      expect(on.reduce((x, b) => x.plus(b.per_paycheck ?? 0), new Big(0)).lte(2500)).toBe(true);
    }
  });

  it("judges card bonuses by real spending, the fee and the rewards given up", () => {
    const plan = planBonuses(catalog, facts());
    const flat = item_(plan, "card-200");
    expect(flat.tax).toBe("0.00");
    // $500 earns 1.5% instead of 2%: $2.50 of rewards given up.
    expect(flat.net).toBe("197.50");
    expect(flat.downsides.join(" ")).toMatch(/hard credit inquiry/);
    const fee = item_(plan, "card-big");
    // One card at a time: the bigger one first.
    expect(fee.status).toBe("next");
    expect(fee.net).toBe("605.00");
    expect(flat.status).toBe("later");
    const low = planBonuses(
      catalog,
      facts({ card_spend: { yearly: "6000.00", reward_rate: "2.00" } }),
    );
    expect(item_(low, "card-big")).toMatchObject({
      status: "not_for_you",
      why: expect.stringMatching(/purchases in 3 months/),
    });
    expect(item_(planBonuses(catalog, facts({ avoid_cards: true })), "card-200").status).toBe(
      "not_for_you",
    );
  });

  it("only offers brokerage bonuses with investing on, from spare cash", () => {
    expect(item_(planBonuses(catalog, facts()), "broker-150").tier?.amount).toBe("150");
    expect(
      item_(planBonuses(catalog, facts({ investing_enabled: false })), "broker-150").status,
    ).toBe("not_for_you");
    expect(item_(planBonuses(catalog, facts({ spare_cash: "200" })), "broker-150").status).toBe(
      "not_for_you",
    );
  });

  it("drops offers that ended, and remembers accounts the owner had", () => {
    const later = planBonuses(catalog, facts({ today: "2027-02-01" }));
    expect(later.items.some((i) => i.offer_id === "tiered-500")).toBe(false);
    const had = planBonuses(
      catalog,
      facts({
        claims: [
          {
            offer_id: "test-bank-300",
            state: "had_before",
            account_id: null,
            started_on: "2026-06-01",
            deadline_on: null,
            keep_until: null,
            paid_on: null,
            paid_amount: null,
            note: null,
            set_by: "agent",
          },
        ],
      }),
    );
    expect(item_(had, "test-bank-300").status).toBe("not_for_you");
  });

  it("reads the paycheck from deposits, a split paycheck as one", () => {
    expect(
      payFrom([
        { date: "2026-10-03", payee: "ACME PAYROLL", amount: "2000.00" },
        { date: "2026-10-17", payee: "ACME PAYROLL", amount: "1500.00" },
        { date: "2026-10-17", payee: "ACME PAYROLL", amount: "500.00" },
        { date: "2026-10-31", payee: "ACME PAYROLL", amount: "2000.00" },
      ]),
    ).toEqual({ paycheck: "2000.00", every_days: 14, basis: "observed" });
  });

  it("reads one employer's paychecks as one, whichever bank names them", () => {
    expect(payerKey("Initech PAYROLL PPD ID: 4455667788")).toBe(payerKey("Initech"));
    expect(payerKey("ACME DIR DEP")).toBe(payerKey("Acme"));
    expect(payerKey("ACME DES:PAYROLL ID:12345 INDN:DOE JANE CO ID:678 PPD")).toBe(
      payerKey("Acme"),
    );
    expect(payerKey("ACH CREDIT ACME")).toBe(payerKey("Acme"));
    expect(payerKey("Deposit from ACME")).toBe(payerKey("Acme"));
    expect(payerKey("Acme")).not.toBe(payerKey("Globex Payroll"));
    expect(
      payFrom([
        { date: "2026-10-15", payee: "ACME PAYROLL PPD ID: 99", amount: "2000.00" },
        { date: "2026-10-30", payee: "ACME PAYROLL PPD ID: 99", amount: "2000.00" },
        { date: "2026-11-13", payee: "Acme", amount: "2100.00" },
        // Split between two banks, one posting a day early: one paycheck.
        { date: "2026-11-26", payee: "Acme", amount: "1000.00" },
        { date: "2026-11-27", payee: "ACME PAYROLL", amount: "1000.00" },
      ]),
    ).toEqual({ paycheck: "2000.00", every_days: 14, basis: "observed" });
  });

  it("writes steps that leave every application and identity check to the owner", () => {
    const plan = planBonuses(catalog, facts());
    const steps = bonusSteps(item_(plan, "test-bank-300"));
    expect(steps[0]).toMatchObject({
      by: "agent",
      needs_you: expect.stringMatching(/press submit/),
    });
    expect(steps.map((s) => s.text).join(" | ")).toMatch(/send \$1,000 of the next paycheck/);
    const card = bonusSteps(item_(plan, "card-big"));
    expect(card[0]?.needs_you).toMatch(/Credit check/);
    expect(card.at(-1)?.text).toMatch(/annual fee/);
  });
});

describe("bonus follow-ups", () => {
  it("tells the agent about a payout seen and a close date reached", () => {
    const base = {
      account_id: "a",
      started_on: "2026-09-01",
      keep_until: null,
      paid_on: null,
      paid_amount: null,
      note: null,
      set_by: "agent" as const,
    };
    const ups = bonusFollowUps(
      [
        {
          ...base,
          offer_id: "test-bank-300",
          state: "met",
          deadline_on: "2026-11-30",
          paid_seen: "300.00",
        },
        {
          ...base,
          offer_id: "south-400",
          state: "paid",
          deadline_on: null,
          keep_until: "2026-12-06",
        },
        { ...base, offer_id: "tiered-500", state: "started", deadline_on: "2027-03-01" },
      ],
      catalog,
      "2026-12-04",
    );
    expect(ups.map((u) => u.offer_id)).toEqual(["test-bank-300", "south-400"]);
    expect(ups[0]?.next).toMatch(/record_bonus it as paid/);
  });
});

describe("checking on a bonus without the owner", () => {
  const claim = {
    offer_id: "test-bank-300",
    account_id: "a",
    started_on: "2026-09-01",
    deadline_on: "2026-11-30",
    keep_until: null,
    paid_on: null,
    paid_amount: null,
    note: null,
    set_by: "owner" as const,
  };

  it("looks on the provider's site near the deadline, every few days, and asks the owner last", () => {
    const [up] = bonusFollowUps(
      [{ ...claim, state: "started", deposited: "800.00", updated_on: "2026-11-10" }],
      catalog,
      "2026-11-20",
    );
    expect(up?.next).toMatch(/ends 2026-11-30 \(\$800.00 of direct deposits seen so far\)/);
    expect(up?.next).toMatch(/Sign in to Test Bank, N.A.'s site/);
    expect(up?.next).toMatch(/Ask the owner only if you can't get in/);
    // Recorded two days ago: it looked then, so not again yet.
    expect(
      bonusFollowUps([{ ...claim, state: "met", updated_on: "2026-11-18" }], catalog, "2026-11-20"),
    ).toEqual([]);
    // Long before the deadline, nothing to look at.
    expect(
      bonusFollowUps([{ ...claim, state: "started", updated_on: null }], catalog, "2026-10-01"),
    ).toEqual([]);
  });

  it("calls a payout late after its paid-by day, and winds down a paid one", () => {
    // Paid by Dec 30 (120 days); late two weeks after.
    const [late] = bonusFollowUps(
      [{ ...claim, state: "met", updated_on: "2027-01-02" }],
      catalog,
      "2027-01-20",
    );
    expect(late?.next).toMatch(/due by 2026-12-30 and hasn't shown.*ask the provider/);
    // Paid early: nothing to wind down at the payout, only from the paid-by day the action's
    // steps name, with the offer's terms checked first.
    const paidEarly = {
      ...claim,
      state: "paid" as const,
      paid_on: "2026-11-25",
      paid_amount: "300.00",
    };
    expect(bonusFollowUps([paidEarly], catalog, "2026-11-26")).toEqual([]);
    const [paid] = bonusFollowUps([paidEarly], catalog, "2026-12-23");
    expect(paid?.next).toMatch(/wound down from 2026-12-30.*where the owner banks.*clawback/);
  });
});

describe("welcome bonuses end to end", () => {
  const TODAY = "2026-12-04";
  const owner = connect(inject("databaseUrl"));
  let userId = "";
  let agentDb: ReturnType<typeof connectAgent>;
  let proposer: ReturnType<typeof connectProposer>;
  let client: Client;
  const deposits = parseCatalog({
    version: 1,
    products: [
      {
        id: "hy",
        provider: "HY Bank",
        institutions: ["hy bank"],
        name: "HY Savings",
        kind: "savings",
        insurance: "FDIC",
        apy: [{ from: "0", apy: "4.00" }],
        monthly_fee: "0.00",
        overdraft_fees: false,
        source_url: "https://hy.example/rates",
        rates_as_of: "2026-12-01",
        verified_on: "2026-12-01",
      },
    ],
  });
  const only: BonusCatalog = {
    version: 1,
    offers: catalog.offers.filter((o) => o.id === "test-bank-300"),
  };
  const catalogs: Catalogs = { deposits, bonuses: only };
  let checking = "";

  beforeAll(async () => {
    userId = await ownerUserId(owner.db);
    agentDb = connectAgent(inject("databaseUrl"), userId);
    proposer = connectProposer(inject("databaseUrl"), userId);
    await owner.db.execute(sql`TRUNCATE item, misallocation, bonus_claim, bonus_profile CASCADE`);
    const [it] = await owner.db
      .insert(item)
      .values({
        userId,
        source: "plaid",
        plaidItemId: "bonus-item",
        institutionName: "Big Bank",
        lastSyncedAt: new Date("2026-12-04T08:00:00Z"),
      })
      .returning();
    if (!it) throw new Error("no item");
    const [acct] = await owner.db
      .insert(account)
      .values({ userId, itemId: it.id, name: "Checking", type: "depository", subtype: "checking" })
      .returning();
    if (!acct) throw new Error("no account");
    checking = acct.id;
    const days = [
      "2026-09-12",
      "2026-09-26",
      "2026-10-10",
      "2026-10-24",
      "2026-11-07",
      "2026-11-21",
    ];
    await owner.db.insert(transaction).values(
      days.map((date, n) => ({
        userId,
        accountId: acct.id,
        plaidTransactionId: `bonus-${n}`,
        date,
        amount: "-2400.00",
        // Plaid's newer categories call a paycheck INCOME_SALARY, and another bank names the
        // same employer without "PAYROLL": still the same paychecks.
        name: n < 4 ? "ACME PAYROLL PPD ID: 123456" : "Acme",
        categoryPrimary: "INCOME",
        categoryDetailed: n < 4 ? "INCOME_WAGES" : "INCOME_SALARY",
        pending: false,
      })),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createTidysumMcpServer(
      agentDb,
      { proposer, loadPolicy: async () => Promise.reject(new Error("no policy")) },
      {
        loadCatalog: async () => deposits,
        loadBonusCatalog: async () => only,
        today: () => TODAY,
      },
    ).connect(serverTransport);
    client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    await agentDb.end();
    await proposer.end();
    await owner.close();
  });

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await client.callTool({ name, arguments: args });
    const [first] = res.content as { text: string }[];
    if (res.isError) throw new Error(first?.text);
    return JSON.parse(first?.text ?? "null");
  }

  it("finds the bonus from the paychecks, and the agent sees every downside", async () => {
    const d = await detectMisallocations(agentDb, catalogs, TODAY);
    const f = d.items.find((m) => m.key === "welcome_bonus:test-bank-300");
    expect(f).toMatchObject({
      category: "cash",
      annual_cost: "234.00",
      product_id: "test-bank-300",
    });
    expect(f?.inputs).toMatchObject({ one_time: true, per_paycheck: "1000.00", paychecks: 1 });
    const plan = await call<{ items: { offer_id: string; downsides: string[] }[] }>("list_bonuses");
    expect(plan.items[0]?.downsides.length).toBeGreaterThan(3);
  });

  it("follows the bonus from started to paid, and counts what it brought in", async () => {
    await refreshMisallocations(
      owner.db,
      agentDb,
      userId,
      catalogs,
      TODAY,
      new Date("2026-12-04T10:00:00Z"),
    );
    await call("record_bonus", {
      offer_id: "test-bank-300",
      state: "started",
      started_on: "2026-12-05",
    });
    const [row] = await owner.db
      .select()
      .from(bonusClaim)
      .where(eq(bonusClaim.offerId, "test-bank-300"));
    expect(row).toMatchObject({
      setBy: "agent",
      deadlineOn: "2027-03-05",
      keepUntil: "2027-04-04",
    });
    // Under way with no action the owner approved (a paycheck already going there): followed
    // through its claim, never queued.
    const own = await detectMisallocations(agentDb, catalogs, TODAY);
    expect(own.bonus_plan?.items[0]?.status).toBe("in_progress");
    expect(own.items.some((m) => m.key === "welcome_bonus:test-bank-300")).toBe(false);
    // Once it came from an approved action, it stays a finding while it's under way, for the
    // value it brings in.
    const policy = await loadPolicyFile("policy.example.json");
    await activatePolicy(owner.db, userId, policy);
    await owner.db.insert(proposal).values({
      id: crypto.randomUUID(),
      userId,
      policyVersionId: policy.versionId,
      source: "tidysum",
      title: "Open Test Checking for its $300 bonus",
      rationale: "test",
      state: "approved",
      category: "cash",
      findingKey: "welcome_bonus:test-bank-300",
      validation: { violations: [], warnings: [], numbers: {} },
    });
    const under = await detectMisallocations(agentDb, catalogs, TODAY);
    expect(under.items.find((m) => m.key === "welcome_bonus:test-bank-300")?.summary).toMatch(
      /under way/,
    );

    await recordBonus(ownerBonuses(owner.db, userId), only, {
      offer_id: "test-bank-300",
      state: "paid",
      paid_on: "2027-02-01",
      paid_amount: "300.00",
    });
    // The offer has no keep-open term: once paid, nothing holds the money there any more (the
    // paid-by day it was held to before doesn't matter after the payout).
    const [paid] = await owner.db
      .select()
      .from(bonusClaim)
      .where(eq(bonusClaim.offerId, "test-bank-300"));
    expect(paid).toMatchObject({ state: "paid", keepUntil: null, deadlineOn: "2027-03-05" });
    await refreshMisallocations(
      owner.db,
      agentDb,
      userId,
      catalogs,
      TODAY,
      new Date("2026-12-05T10:00:00Z"),
    );
    const [m] = await owner.db
      .select()
      .from(misallocation)
      .where(eq(misallocation.key, "welcome_bonus:test-bank-300"));
    expect(m?.state).toBe("resolved");
    expect(new Big(m?.realizedAnnualValue ?? 0).toFixed(2)).toBe("234.00");
  });

  it("stops holding the account's cash once the bonus is paid", async () => {
    const w = ownerBonuses(owner.db, userId);
    await recordBonus(w, only, {
      offer_id: "test-bank-300",
      state: "met",
      account_id: checking,
      started_on: "2026-11-26",
    });
    const held = await compareWithSpare(agentDb, deposits, TODAY);
    expect(held.watching.bonuses).toEqual([
      { account_name: expect.any(String), until: "2027-03-26" },
    ]);
    // Paid before its deadline: the deadline and the paid-by day no longer hold anything.
    await recordBonus(w, only, {
      offer_id: "test-bank-300",
      state: "paid",
      paid_on: "2026-12-11",
      paid_amount: "300.00",
    });
    const free = await compareWithSpare(agentDb, deposits, TODAY);
    expect(free.watching.bonuses).toEqual([]);
    expect(free.watching.catches).toEqual([]);
    // A keep-open day recorded by hand (a term the catalog lacks) still holds once paid.
    await recordBonus(w, only, {
      offer_id: "test-bank-300",
      state: "paid",
      keep_until: "2027-06-01",
      paid_on: "2026-12-11",
      paid_amount: "300.00",
    });
    await recordBonus(w, only, {
      offer_id: "test-bank-300",
      state: "paid",
      paid_on: "2026-12-11",
      paid_amount: "300.00",
    });
    const kept = await compareWithSpare(agentDb, deposits, TODAY);
    expect(kept.watching.bonuses).toEqual([
      { account_name: expect.any(String), until: "2027-06-01" },
    ]);
  });

  it("keeps sign-up bonuses waiting for approval out of the Actions queue", async () => {
    const policy = await loadPolicyFile("policy.example.json");
    await owner.db.insert(proposal).values({
      id: crypto.randomUUID(),
      userId,
      policyVersionId: policy.versionId,
      source: "tidysum",
      title: "Open Big Checking for its $400 bonus",
      rationale: "test",
      state: "proposed",
      category: "cash",
      findingKey: "welcome_bonus:big-bank-400",
      validation: { violations: [], warnings: [], numbers: {} },
    });
    const list = await call<{
      queue: { finding_key: string | null }[];
      extras: { finding_key: string | null }[];
    }>("list_actions");
    expect(list.queue.some((a) => a.finding_key?.startsWith("welcome_bonus:"))).toBe(false);
    expect(list.extras.map((a) => a.finding_key)).toEqual(["welcome_bonus:big-bank-400"]);
  });

  it("counts an offer that starts with the first paycheck from that paycheck", async () => {
    const base = only.offers[0];
    if (!base) throw new Error("no offer");
    const firstDeposit: BonusCatalog = {
      version: 1,
      offers: [
        {
          ...base,
          id: "first-deposit-test",
          requirement: { ...base.requirement, starts: "first_deposit", within_days: 25 },
        },
      ],
    };
    // Recorded as started the day after the paycheck landed (Nov 21).
    await owner.db.insert(bonusClaim).values({
      userId,
      offerId: "first-deposit-test",
      state: "started",
      accountId: checking,
      startedOn: "2026-11-22",
      deadlineOn: "2026-12-17",
      setBy: "agent",
    });
    try {
      const [mine] = (await readBonusProgress(agentDb, firstDeposit)).filter(
        (c) => c.offer_id === "first-deposit-test",
      );
      // The recorded deadline stays: every page and the planner keep one set of dates.
      expect(mine).toMatchObject({
        first_deposit_on: "2026-11-21",
        deposited: "2400.00",
        deadline_on: "2026-12-17",
      });
      // The same offer counting from opening leaves the earlier paycheck out.
      const fromOpening: BonusCatalog = {
        version: 1,
        offers: firstDeposit.offers.map((o) => ({
          ...o,
          requirement: { ...o.requirement, starts: "opening" as const },
        })),
      };
      const [opening] = (await readBonusProgress(agentDb, fromOpening)).filter(
        (c) => c.offer_id === "first-deposit-test",
      );
      expect(opening).toMatchObject({ deposited: "0.00", deadline_on: "2026-12-17" });
    } finally {
      await owner.db.delete(bonusClaim).where(eq(bonusClaim.offerId, "first-deposit-test"));
    }
  });

  it("sees a payout on any of the provider's accounts, from a balance alone if that's all", async () => {
    const [bank] = await owner.db
      .insert(item)
      .values({
        userId,
        source: "plaid",
        plaidItemId: "payout-item",
        institutionName: "Test Bank",
        lastSyncedAt: new Date("2026-12-04T08:00:00Z"),
      })
      .returning();
    if (!bank) throw new Error("no item");
    const [savings, check] = await owner.db
      .insert(account)
      .values([
        { userId, itemId: bank.id, name: "Test Savings", type: "depository", subtype: "savings" },
        { userId, itemId: bank.id, name: "Test Checking", type: "depository", subtype: "checking" },
      ])
      .returning();
    if (!savings || !check) throw new Error("no accounts");
    try {
      await recordBonus(ownerBonuses(owner.db, userId), catalog, {
        offer_id: "test-bank-300",
        state: "started",
        account_id: savings.id,
        started_on: "2026-11-01",
      });
      const recorded = (day: string) =>
        owner.db
          .update(bonusClaim)
          .set({ updatedAt: new Date(`${day}T12:00:00Z`) })
          .where(eq(bonusClaim.offerId, "test-bank-300"));
      await recorded("2026-11-01");
      const progress = async () =>
        (await readBonusProgress(agentDb, catalog)).find((c) => c.offer_id === "test-bank-300");
      // The checking account beside it shares balances only: a $40 rise is something else, a
      // rise of about the bonus (with a little interest) is a hint.
      await owner.db.insert(balanceSnapshot).values(
        [
          ["2026-11-20T10:00:00Z", "0.00"],
          ["2026-11-25T10:00:00Z", "40.00"],
          ["2026-12-02T10:00:00Z", "340.41"],
        ].map(([at, current]) => ({
          userId,
          accountId: check.id,
          current,
          available: current,
          asOf: new Date(at as string),
        })),
      );
      expect((await progress())?.hint).toEqual({
        how: "balance",
        amount: "300.41",
        on: "2026-12-02",
        account_name: "Test Checking",
      });
      const seen = await progress();
      if (!seen) throw new Error("no claim");
      const [hinted] = bonusFollowUps([seen], catalog, TODAY);
      expect(hinted?.next).toMatch(/Test Checking's balance rose \$300.41 on 2026-12-02/);
      expect(hinted?.next).toMatch(/Test Bank, N.A.'s site/);
      // Once the agent looked and recorded the bonus again, that rise is no longer a hint.
      await recorded("2026-12-03");
      expect((await progress())?.hint).toBeNull();
      await recorded("2026-11-01");
      // A transaction of that size explains the rise: a credit of about the bonus is the hint.
      await owner.db.insert(transaction).values({
        userId,
        accountId: check.id,
        plaidTransactionId: "payout-zelle",
        date: "2026-12-02",
        amount: "-300.41",
        name: "ZELLE FROM SOMEONE",
        pending: false,
      });
      expect((await progress())?.hint).toMatchObject({ how: "credit", amount: "300.41" });
      // A card at the same bank is another offer's business: its rewards are no bank bonus.
      const [card] = await owner.db
        .insert(account)
        .values({
          userId,
          itemId: bank.id,
          name: "Test Card",
          type: "credit",
          subtype: "credit card",
        })
        .returning();
      if (!card) throw new Error("no card");
      await owner.db.insert(transaction).values({
        userId,
        accountId: card.id,
        plaidTransactionId: "payout-card-reward",
        date: "2026-12-03",
        amount: "-300.00",
        name: "REWARD BONUS CREDIT",
        pending: false,
      });
      expect((await progress())?.paid_seen ?? null).toBeNull();
      // A credit named as a bonus, on the account beside the claim's, is the payout itself.
      await owner.db.insert(transaction).values({
        userId,
        accountId: check.id,
        plaidTransactionId: "payout-bonus",
        date: "2026-12-03",
        amount: "-300.00",
        name: "NEW ACCOUNT BONUS",
        pending: false,
      });
      expect(await progress()).toMatchObject({ paid_seen: "300.00", hint: null });
    } finally {
      await owner.db.delete(bonusClaim).where(eq(bonusClaim.offerId, "test-bank-300"));
      await owner.db.delete(item).where(eq(item.id, bank.id));
    }
  });

  it("keeps the owner's state from the agent", async () => {
    await setHomeState(ownerBonuses(owner.db, userId), "tn");
    await expect(call("set_home_state", { state: "GA" })).rejects.toThrow(
      /only they can change it/,
    );
    await expect(call("record_bonus", { offer_id: "nope", state: "started" })).rejects.toThrow(
      /unknown offer/,
    );
  });
});

const addDaysIso = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe("pay dates", () => {
  it("names the paychecks a split goes on once the pay schedule is known", () => {
    const plan = planBonuses(
      catalog,
      facts({
        pay: {
          paycheck: "2500.00",
          every_days: 15,
          basis: "workplace",
          paydays: ["12-15", "12-31"]
            .map((d) => `2026-${d}`)
            .concat(
              ["01", "02", "03", "04", "05"].flatMap((m) => [`2027-${m}-15`, `2027-${m}-28`]),
            ),
        },
      }),
    );
    const t = plan.items.find((i) => i.offer_id === "test-bank-300");
    if (!t?.start_on) throw new Error("no start");
    // Opening takes a week before the payroll split can land.
    expect((t.pay_dates?.[0] ?? "") >= t.start_on).toBe(true);
    expect(t.pay_dates).toHaveLength(1);
    expect(t.plan).toMatch(/\(your [A-Z][a-z]{2} \d+ paycheck\)\.$/);
    const steps = bonusSteps(t);
    expect(steps.map((x) => x.text).join(" ")).toMatch(/of your [A-Z][a-z]{2} \d+ paycheck to/);
    // Open a week before that paycheck; the split names its paycheck instead of a "done by" day.
    expect(t.open_for_pay).toBe(addDaysIso(t.pay_dates?.[0] ?? "", -7));
    expect(steps[0]?.text).toMatch(
      /^Open .* by [A-Z][a-z]{2} \d+, in time for your [A-Z][a-z]{2} \d+ paycheck /,
    );
    expect(steps.map((x) => x.text).join(" ")).not.toMatch(/paycheck to [^,]*, done by/);
    // Two bank bonuses running at once never split the same paycheck.
    const named = plan.items.filter((i) => i.pay_dates?.length).flatMap((i) => i.pay_dates ?? []);
    expect(plan.items.filter((i) => i.kind === "bank" && i.pay_dates).length).toBeGreaterThan(1);
    expect(new Set(named).size).toBe(named.length);
  });
});

describe("paychecks for two bank bonuses at once", () => {
  const two = (over: Record<string, unknown> = {}) =>
    parseBonusCatalog({
      version: 1,
      offers: [
        offer({ id: "one-300", provider: "One Bank", institutions: ["one bank"] }),
        offer({
          id: "two-250",
          provider: "Two Bank",
          institutions: ["two bank"],
          bonus: [{ needs: "1000", amount: "250" }],
          ...over,
        }),
      ],
    });
  const paydays = ["2026-12-15", "2026-12-31", "2027-01-15", "2027-01-29", "2027-02-13"];
  const pay = { paycheck: "2500.00", every_days: 15, basis: "workplace" as const, paydays };

  it("gives each its own paycheck, and dates the payout from opening", () => {
    const plan = planBonuses(two(), facts({ pay }));
    const one = item_(plan, "one-300");
    const other = item_(plan, "two-250");
    expect(one.start_on).toBe(other.start_on);
    // The bigger one takes the first free paycheck; the other the next.
    expect(one.pay_dates).toEqual(["2026-12-15"]);
    expect(other.pay_dates).toEqual(["2026-12-31"]);
    expect(other.open_for_pay).toBe("2026-12-24");
    expect(other.meet_by).toBe("2026-12-31");
    expect(other.paid_by).toBe(addDaysIso("2026-12-24", 120));
  });

  it("shares one paycheck only when the next free one comes after the offer ends", () => {
    const plan = planBonuses(two({ open_by: "2026-12-10" }), facts({ pay }));
    // The one that ends first goes first, so neither has to share.
    expect(item_(plan, "two-250").pay_dates).toEqual(["2026-12-15"]);
    expect(item_(plan, "one-300").pay_dates).toEqual(["2026-12-31"]);
    // Both end before the next free paycheck: they share the one that fits.
    const both = parseBonusCatalog({
      version: 1,
      offers: two({ open_by: "2026-12-10" }).offers.map((o) => ({ ...o, open_by: "2026-12-10" })),
    });
    const tight = planBonuses(
      both,
      facts({ pay: { ...pay, paydays: ["2026-12-15", "2027-03-31"] } }),
    );
    const named = tight.items.flatMap((i) => i.pay_dates ?? []);
    expect(named).toEqual(["2026-12-15", "2026-12-15"]);
  });
});

describe("homeStateFrom", () => {
  it("takes the state most purchase days happened in, and only when it stands out", () => {
    expect(
      homeStateFrom([
        { region: "TN", days: 40 },
        { region: "GA", days: 3 },
      ]),
    ).toBe("TN");
    // A long trip splits it: no guess.
    expect(
      homeStateFrom([
        { region: "TN", days: 10 },
        { region: "CA", days: 9 },
      ]),
    ).toBeNull();
    // Too few days, or not a US state.
    expect(homeStateFrom([{ region: "TN", days: 3 }])).toBeNull();
    expect(homeStateFrom([{ region: "ON", days: 30 }])).toBeNull();
  });
});
