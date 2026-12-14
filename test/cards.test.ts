import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Big from "big.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { cardsPath } from "../src/config.js";
import { connect } from "../src/db/client.js";
import { account, item, transaction } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import {
  loadCardCatalogFile,
  parseCardCatalog,
  withoutCryptoRewards,
} from "../src/products/cardCatalog.js";
import {
  adviseOnPurchase,
  bestRewards,
  type CardReport,
  compareCards,
  type HeldCardRow,
  identifyCards,
  type PurchaseAdvice,
  readHeldCards,
  readSpending,
  type SpendRow,
} from "../src/products/cards.js";
import {
  addCard,
  agentCards,
  identifyCard,
  ownerCards,
  removeCard,
  setCardAssignment,
} from "../src/products/cardWallet.js";
import { createUser } from "../src/users.js";
import { ownerUserId } from "./users.js";

const TODAY = "2026-10-30";
const MYSTERY = "00000000-0000-4000-8000-0000000000c1";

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

const catalog = parseCardCatalog({
  version: 1,
  categories: {
    dining: { label: "Restaurants", codes: { plaid: ["FOOD_AND_DRINK_RESTAURANT"] } },
    groceries: { label: "Groceries", codes: { plaid: ["FOOD_AND_DRINK_GROCERIES"] } },
    rent: { label: "Rent", codes: { plaid: ["RENT_AND_UTILITIES_RENT"] }, card_payable: false },
  },
  cards: [
    card({ id: "flat-2", name: "Flat Two", base_rate: "2", match: ["flat two"] }),
    card({
      id: "grocer-6",
      name: "Grocer Six",
      annual_fee: "95",
      rates: [
        {
          category: "groceries",
          label: "supermarkets",
          rate: "6",
          cap: { amount: "1000", period: "year" },
        },
      ],
    }),
    card({
      id: "diner-points",
      name: "Diner Points",
      reward: { currency: "points", program: "Test Points", cents_per_point: "0.8" },
      rates: [{ category: "dining", label: "dining", rate: "4" }],
    }),
    card({
      id: "amazon-5",
      name: "Amazon Five",
      rates: [{ merchants: ["Amazon"], label: "Amazon", rate: "5" }],
    }),
    card({
      id: "rent-card",
      name: "Rent Card",
      rates: [{ category: "rent", label: "rent", rate: "1" }],
    }),
  ],
});

const spend = (
  source: SpendRow["source"],
  detailed: string,
  merchant: string,
  amount: string,
): SpendRow => ({
  source,
  category_detailed: detailed,
  category_primary: detailed.split("_")[0] ?? null,
  merchant,
  amount,
});

const spending = [
  spend("credit", "FOOD_AND_DRINK_GROCERIES", "kroger", "2000"),
  spend("debit", "FOOD_AND_DRINK_RESTAURANT", "cafe", "1000"),
  spend("credit", "GENERAL_MERCHANDISE_SUPERSTORES", "costco", "3000"),
  spend("credit", "GENERAL_MERCHANDISE_ONLINE_MARKETPLACES", "amazon.com", "500"),
  spend("debit", "RENT_AND_UTILITIES_RENT", "landlord", "12000"),
];
const held: HeldCardRow[] = [
  { account_id: MYSTERY, name: "Card", official_name: "Mystery Rewards", institution_name: "Bank" },
];

describe("card catalog", () => {
  it("the checked-in catalog is valid", async () => {
    const real = await loadCardCatalogFile(cardsPath({}));
    expect(real.cards.length).toBeGreaterThan(0);
    for (const c of real.cards) expect(c.source_url).toMatch(/^https:\/\//);
  });

  it("rejects rates for unknown categories and duplicate ids", () => {
    const parse = (cards: unknown[]) => () =>
      parseCardCatalog({ version: 1, categories: {}, cards });
    expect(
      parse([card({ id: "x", name: "X", rates: [{ category: "nope", label: "n", rate: "2" }] })]),
    ).toThrow(/unknown category nope/);
    expect(parse([card({ id: "x", name: "X" }), card({ id: "x", name: "Y" })])).toThrow(
      /duplicate card id/,
    );
  });
});

describe("compareCards", () => {
  const r = compareCards(catalog, spending, held, TODAY);

  it("assumes 1% for a card it can't identify, and says so", () => {
    expect(r.held_cards[0]).toMatchObject({ card_id: null, identified_by: "assumed" });
    expect(r.warnings).toEqual([expect.stringMatching(/Mystery Rewards.*assumed to earn 1%/)]);
  });

  it("totals spending, keeping rent apart as not card-payable", () => {
    expect(r.spending).toMatchObject({
      on_cards: "5500.00",
      from_bank_card_payable: "1000.00",
      not_card_payable: "12000.00",
    });
    expect(r.rewards).toEqual({
      current: "55.00", // 5500 on cards at 1%
      with_bank_spending_on_cards: "65.00", // plus the 1000 of dining
      with_recommended_cards: "265.00",
    });
  });

  it("ranks new cards by gain after fees, with caps, points value and merchant rates", () => {
    expect(r.recommendations.map((c) => [c.card_id, c.added_rewards, c.annual_gain])).toEqual([
      ["rent-card", "120.00", "120.00"], // 1% on 12000 of rent nobody else pays on
      ["flat-2", "65.00", "65.00"], // an extra 1% on 6500
      ["diner-points", "22.00", "22.00"], // 4 points at 0.8 cents = 3.2% on 1000, vs 1%
      ["amazon-5", "20.00", "20.00"], // 5% vs 1% on 500 at Amazon
      // grocer-6 adds 6% on the first 1000 of groceries (+50) but costs 95, so it's left out
    ]);
    expect(r.recommendations[1]?.earns_on).toEqual([
      { category: "Everything else", spend: "3500.00", percent: "2.00" },
      { category: "Groceries", spend: "2000.00", percent: "2.00" },
      { category: "Restaurants", spend: "1000.00", percent: "2.00" },
    ]);
  });

  it("builds a wallet one card at a time while each still pays for itself", () => {
    // After rent-card and flat-2, Amazon's 5% beats Diner's 3.2% over flat-2's 2%.
    expect(r.recommended_wallet).toEqual({
      card_ids: ["rent-card", "flat-2", "amazon-5"],
      // Each card's gain is on top of the ones before it, so they add up to the total.
      cards: [
        { card_id: "rent-card", name: "Rent Card", annual_gain: "120.00" },
        { card_id: "flat-2", name: "Flat Two", annual_gain: "65.00" },
        { card_id: "amazon-5", name: "Amazon Five", annual_gain: "15.00" },
      ],
      annual_gain: "200.00",
    });
    expect(r.disclosure).toMatch(/not paid by any bank/);
  });

  it("warns that interest outweighs rewards when cards charged any", () => {
    const w = compareCards(catalog, spending, held, TODAY, {}, "84.10");
    expect(w.warnings[0]).toMatch(/charged 84.10 in interest.*paying each statement in full/);
  });

  it("charges a card's membership unless the owner already pays for it", () => {
    const gold = parseCardCatalog({
      version: 1,
      categories: {},
      cards: [
        card({
          id: "gold-3",
          name: "Gold Three",
          base_rate: "3",
          membership: { name: "Robinhood Gold", annual_cost: "50" },
        }),
      ],
    });
    const rows = [spend("credit", "GENERAL_MERCHANDISE_SUPERSTORES", "target", "5000")];
    // 3% vs the held card's 1% on 5000 adds 100; the membership takes 50 of it.
    const charged = compareCards(gold, rows, held, TODAY);
    expect(charged.recommendations[0]).toMatchObject({
      added_rewards: "100.00",
      annual_gain: "50.00",
      membership: "Robinhood Gold, 50.00/yr",
      membership_already_paid: false,
    });
    const paid = compareCards(gold, rows, held, TODAY, {}, "0", ["robinhood gold"]);
    expect(paid.recommendations[0]).toMatchObject({
      annual_gain: "100.00",
      membership_already_paid: true,
    });
    expect(paid.recommended_wallet.annual_gain).toBe("100.00");
  });

  it("uses an override when the owner says which card it is", () => {
    const o = compareCards(catalog, spending, held, TODAY, { [MYSTERY]: "flat-2" });
    expect(o.held_cards[0]).toMatchObject({ card_id: "flat-2", identified_by: "override" });
    expect(o.rewards.current).toBe("110.00");
    expect(o.recommendations.map((c) => c.card_id)).not.toContain("flat-2");
    expect(() => compareCards(catalog, spending, held, TODAY, { [MYSTERY]: "nope" })).toThrow(
      /unknown card id/,
    );
  });

  it("identifies a card from its reported name", () => {
    const named = [{ ...held[0], official_name: "FLAT TWO Visa" } as HeldCardRow];
    expect(compareCards(catalog, spending, named, TODAY).held_cards[0]).toMatchObject({
      card_id: "flat-2",
      identified_by: "official_name",
    });
  });
});

describe("compareCards: crypto left out", () => {
  const coin = parseCardCatalog({
    ...catalog,
    cards: [
      ...catalog.cards,
      card({
        id: "coin-9",
        name: "Coin Nine",
        crypto_rewards: true,
        base_rate: "9",
        match: ["coin nine"],
      }),
    ],
  });
  const coinHeld: HeldCardRow[] = [
    { account_id: MYSTERY, name: "Card", official_name: "Coin Nine", institution_name: "Bank" },
  ];

  it("suggests a crypto-reward card normally", () => {
    expect(compareCards(coin, spending, held, TODAY).recommended_wallet.card_ids[0]).toBe("coin-9");
  });

  it("never suggests one, and counts one you hold as earning nothing", () => {
    const left = withoutCryptoRewards(coin);
    expect(withoutCryptoRewards(left)).toEqual(left);
    const out = compareCards(left, spending, held, TODAY);
    expect(out.recommendations.map((c) => c.card_id)).not.toContain("coin-9");
    expect(out.recommended_wallet.card_ids).not.toContain("coin-9");

    // Still recognized when held, but it earns nothing, so the other cards are suggested.
    const holding = compareCards(left, spending, coinHeld, TODAY);
    expect(holding.held_cards[0]?.card_id).toBe("coin-9");
    expect(holding.rewards.current).toBe("0.00");
    expect(holding.recommended_wallet.card_ids).toContain("flat-2");
  });

  it("marks the Gemini card in the checked-in catalog", async () => {
    const real = await loadCardCatalogFile(cardsPath({}));
    const crypto = real.cards.filter((c) => c.crypto_rewards).map((c) => c.id);
    expect(crypto).toContain("gemini-credit-card");
    const left = withoutCryptoRewards(real).cards.find((c) => c.id === "gemini-credit-card");
    expect(left).toMatchObject({ base_rate: "0", rates: [], left_out: "no_crypto" });
  });
});

describe("compareCards: which bank payments could go on a card", () => {
  const cat = parseCardCatalog({
    version: 1,
    categories: {
      groceries: { label: "Groceries", codes: { plaid: ["FOOD_AND_DRINK_GROCERIES"] } },
      utilities: {
        label: "Utilities",
        codes: { plaid: ["RENT_AND_UTILITIES_GAS_AND_ELECTRICITY"] },
        card_payable: false,
        card_note: "usually charges a card fee",
      },
    },
    acceptance: [
      {
        match: ["costco"],
        networks: ["visa"],
        note: "Costco warehouses take only Visa credit cards.",
        source_url: "https://costco.example/cards",
      },
    ],
    cards: [
      card({
        id: "master-2",
        name: "Master Two",
        network: "mastercard",
        base_rate: "2",
        match: ["master two"],
      }),
      card({ id: "visa-3", name: "Visa Three", network: "visa", base_rate: "3" }),
    ],
  });
  const row = (
    detailed: string,
    merchant: string,
    amount: string,
    payments: number,
    last_date: string,
    payee = merchant,
  ): SpendRow => ({
    source: "debit",
    category_detailed: detailed,
    category_primary: detailed.split("_")[0] ?? null,
    merchant,
    amount,
    payee,
    payments,
    last_date,
  });
  const bank = [
    row("GENERAL_MERCHANDISE_SUPERSTORES", "costco", "300", 4, "2026-10-01", "Costco"),
    row("TRANSPORTATION_GAS", "costco", "50", 2, "2026-10-01", "Costco"),
    row("RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", "nes", "900", 9, "2026-10-20", "NES"),
    row(
      "PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS",
      "pf gym ppd id: g7",
      "100",
      4,
      "2026-02-17",
      "PF GYM PPD ID: G7",
    ),
    row("FOOD_AND_DRINK_GROCERIES", "corner market", "200", 5, "2026-10-25", "Corner Market"),
  ];
  const mine: HeldCardRow[] = [
    { account_id: MYSTERY, name: "Card", official_name: "Master Two", institution_name: "Bank" },
  ];
  const r = compareCards(cat, bank, mine, TODAY);

  it("lists each bank payee and whether a card you hold could take it", () => {
    expect(r.spending.bank_payees).toEqual([
      {
        payee: "Costco",
        categories: ["Everything else"],
        amount: "350.00",
        payments: 6,
        last_date: "2026-10-01",
        status: "card_not_accepted",
        note: "Costco warehouses take only Visa credit cards.",
      },
      {
        payee: "Corner Market",
        categories: ["Groceries"],
        amount: "200.00",
        payments: 5,
        last_date: "2026-10-25",
        status: "could_go_on_card",
        note: null,
        // All the rewards from moving bank spending to a card: it's the only payee that can move.
        reward: "4.00",
      },
      {
        payee: "PF GYM",
        categories: ["Everything else"],
        amount: "100.00",
        payments: 4,
        last_date: "2026-02-17",
        status: "stopped",
        note: null,
      },
    ]);
  });

  it("counts only payees still paid that a held card can pay, and leaves utilities out", () => {
    expect(r.spending.from_bank_card_payable).toBe("200.00");
    expect(r.spending.not_card_payable).toBe("900.00");
    expect(r.rewards).toMatchObject({ current: "0.00", with_bank_spending_on_cards: "4.00" });
    expect(r.spending.by_category.find((c) => c.category === "utilities")).toMatchObject({
      card_payable: false,
      card_note: "usually charges a card fee",
    });
  });

  it("credits a Visa card with Costco, which only it can pay, but not the stopped gym", () => {
    const visa = r.recommendations.find((c) => c.card_id === "visa-3");
    // 3% on the 350 at Costco, plus 1% over Master Two on the 200 of groceries.
    expect(visa?.added_rewards).toBe("12.50");
  });
});

describe("compareCards: a rewards debit card", () => {
  const WALLET = "00000000-0000-4000-8000-0000000000d1";
  const CHECKING = "00000000-0000-4000-8000-0000000000d2";
  const cap = { amount: "1000", period: "month" };
  const cat = parseCardCatalog({
    version: 1,
    categories: {
      dining: { label: "Restaurants", codes: { plaid: ["FOOD_AND_DRINK_RESTAURANT"] } },
      groceries: { label: "Groceries", codes: { plaid: ["FOOD_AND_DRINK_GROCERIES"] } },
    },
    cards: [
      card({ id: "flat-2", name: "Flat Two", base_rate: "2", match: ["flat two"] }),
      card({
        id: "wallet-debit",
        name: "Wallet Debit",
        kind: "debit",
        base_rate: "0",
        choose_one: {
          label: "your monthly 5% category",
          rates: [
            { category: "groceries", label: "groceries", rate: "5", cap },
            { category: "dining", label: "restaurants", rate: "5", cap },
          ],
        },
        match: ["wallet"],
      }),
    ],
  });
  const row = (account_id: string, detailed: string, merchant: string, amount: string) => ({
    ...spend("debit", detailed, merchant, amount),
    account_id,
    payments: 10,
    last_date: "2026-10-25",
  });
  const mine: HeldCardRow[] = [
    { account_id: MYSTERY, name: "Card", official_name: "Flat Two", institution_name: "Bank" },
    {
      account_id: WALLET,
      type: "depository",
      name: "Wallet",
      official_name: null,
      institution_name: "Wallet Co",
    },
    {
      account_id: CHECKING,
      type: "depository",
      name: "CHECKING",
      official_name: null,
      institution_name: "Bank",
    },
  ];

  it("matches a debit card's name as whole words only", () => {
    const { held } = identifyCards(cat, [
      {
        account_id: CHECKING,
        type: "depository",
        name: "Swallets Savings",
        official_name: null,
        institution_name: "Bank",
      },
      {
        account_id: WALLET,
        type: "depository",
        name: "My Wallet",
        official_name: null,
        institution_name: "Wallet Co",
      },
    ]);
    expect(held.map((h) => h.card_id)).toEqual(["wallet-debit"]);
  });

  it("counts the wallet's purchases as card spending at its best monthly pick", () => {
    const r = compareCards(
      cat,
      [
        row(WALLET, "FOOD_AND_DRINK_GROCERIES", "kroger", "3000"),
        spend("credit", "FOOD_AND_DRINK_RESTAURANT", "cafe", "500"),
        row(CHECKING, "FOOD_AND_DRINK_GROCERIES", "corner market", "200"),
      ],
      mine,
      TODAY,
    );
    // A checking account that isn't a catalog debit card isn't a card at all.
    expect(r.held_cards).toEqual([
      expect.objectContaining({ card_id: "flat-2", kind: "credit" }),
      expect.objectContaining({
        account_id: WALLET,
        card_id: "wallet-debit",
        kind: "debit",
        identified_by: "official_name",
        pick: { label: "your monthly 5% category", choice: "Groceries" },
      }),
    ]);
    expect(r.spending).toMatchObject({ on_cards: "3500.00", from_bank_card_payable: "200.00" });
    expect(r.spending.bank_payees.map((p) => p.payee)).toEqual(["corner market"]);
    // 5% on 3,000 of groceries plus 2% on 500 at the cafe; then 5% on 200 more groceries.
    expect(r.rewards).toMatchObject({ current: "160.00", with_bank_spending_on_cards: "170.00" });
    expect(r.assumptions.join(" ")).toMatch(/one pick that earns you the most/);
  });

  it("picks whichever category earns more, within the monthly cap", () => {
    const r = compareCards(
      cat,
      [
        row(WALLET, "FOOD_AND_DRINK_GROCERIES", "kroger", "300"),
        spend("credit", "FOOD_AND_DRINK_RESTAURANT", "cafe", "15000"),
      ],
      mine,
      TODAY,
    );
    expect(r.held_cards[1]?.pick?.choice).toBe("Restaurants");
    // 5% on the first 12,000 a year of dining, 2% on the other 3,000 and on the 300 of groceries.
    expect(r.rewards.current).toBe("666.00");
  });

  it("says what to use each card for: where it earns the most of the spending, biggest first", () => {
    const r = compareCards(
      cat,
      [
        row(WALLET, "FOOD_AND_DRINK_GROCERIES", "kroger", "300"),
        spend("credit", "FOOD_AND_DRINK_RESTAURANT", "cafe", "15000"),
      ],
      mine,
      TODAY,
    );
    // The wallet takes dining up to its cap; the flat card, at its one rate, everything else.
    expect(r.held_cards[1]?.use_for).toEqual([
      { category: "Restaurants", spend: "12000.00", percent: "5.00" },
    ]);
    expect(r.held_cards[0]?.use_for).toEqual([
      { category: "Everything else", spend: "3300.00", percent: "2.00" },
    ]);
  });

  it("doesn't count a payee as movable to a debit card that earns nothing there", () => {
    const r = compareCards(
      cat,
      [row(CHECKING, "GENERAL_MERCHANDISE_SUPERSTORES", "hardware", "400")],
      mine.slice(1),
      TODAY,
    );
    expect(r.spending.bank_payees).toEqual([
      expect.objectContaining({ payee: "hardware", status: "card_not_accepted" }),
    ]);
    expect(r.spending.from_bank_card_payable).toBe("0.00");
  });

  it("the checked-in catalog knows a PayPal account as PayPal Debit", async () => {
    const real = await loadCardCatalogFile(cardsPath({}));
    const r = compareCards(
      real,
      [row(WALLET, "FOOD_AND_DRINK_GROCERIES", "kroger", "1200")],
      [
        {
          account_id: WALLET,
          type: "depository",
          name: "PayPal",
          official_name: "PayPal",
          institution_name: "PayPal",
        },
      ],
      TODAY,
    );
    expect(r.held_cards).toEqual([
      expect.objectContaining({
        card_id: "paypal-debit",
        pick: { label: "your monthly 5% category", choice: "Groceries" },
      }),
    ]);
    expect(r.rewards.current).toBe("60.00");
  });
});

describe("adviseOnPurchase", () => {
  it("uses the merchant's past category and points to a better card", () => {
    const a = adviseOnPurchase(
      catalog,
      held,
      { merchant: "Amazon", amount: "80" },
      { category_detailed: "GENERAL_MERCHANDISE_ONLINE_MARKETPLACES", category_primary: null },
    );
    expect(a.category_label).toBe("Everything else");
    expect(a.your_cards[0]).toMatchObject({ percent: "1.00", reward: "0.80" });
    expect(a.better_card_elsewhere).toMatchObject({ card_id: "amazon-5", percent: "5.00" });
  });

  it("takes foreign transaction fees off abroad, assuming 3% when unknown", () => {
    const a = adviseOnPurchase(catalog, held, { category: "dining", foreign: true }, null);
    expect(a.your_cards[0]).toMatchObject({ percent: "-2.00" });
    expect(a.your_cards[0]?.note).toMatch(/3.00% foreign transaction fee/);
    expect(a.better_card_elsewhere).toMatchObject({ card_id: "diner-points", percent: "3.20" });
  });

  it("doesn't put rent on a card without a rent rate", () => {
    const a = adviseOnPurchase(catalog, held, { category: "RENT_AND_UTILITIES_RENT" }, null);
    expect(a.category).toBe("rent");
    expect(a.your_cards[0]).toMatchObject({ percent: "0.00" });
    expect(a.better_card_elsewhere).toMatchObject({ card_id: "rent-card" });
  });
});

const owner = connect(inject("databaseUrl"));
const userId = await ownerUserId(owner.db);
const agentDb = connectAgent(inject("databaseUrl"), userId);
const proposer = connectProposer(inject("databaseUrl"), userId);
let client: Client;
const ids = { card: "", checking: "" };

async function seed() {
  const { db } = owner;
  await db.execute(sql`TRUNCATE item, security CASCADE`);
  const [it] = await db
    .insert(item)
    .values({ userId, source: "plaid", plaidItemId: "card-item", institutionName: "Chase" })
    .returning();
  if (!it) throw new Error("no item");
  const [cardAcct, checking] = await db
    .insert(account)
    .values([
      {
        userId,
        itemId: it.id,
        name: "CREDIT CARD",
        officialName: "Flat Two Rewards",
        type: "credit",
        subtype: "credit card",
      },
      { userId, itemId: it.id, name: "CHECKING", type: "depository", subtype: "checking" },
    ])
    .returning();
  if (!cardAcct || !checking) throw new Error("no accounts");
  Object.assign(ids, { card: cardAcct.id, checking: checking.id });
  let n = 0;
  const t = (
    accountId: string,
    date: string,
    amount: string,
    name: string,
    detailed: string,
    extra: Partial<typeof transaction.$inferInsert> = {},
  ) => ({
    userId,
    accountId,
    plaidTransactionId: `c${++n}`,
    date,
    amount,
    name,
    merchantName: name,
    categoryPrimary: detailed.split("_").slice(0, -1).join("_") || detailed,
    categoryDetailed: detailed,
    pending: false,
    ...extra,
  });
  await db.insert(transaction).values([
    t(cardAcct.id, "2026-03-01", "120.00", "Kroger", "FOOD_AND_DRINK_GROCERIES"),
    t(cardAcct.id, "2026-03-05", "-20.00", "Kroger", "FOOD_AND_DRINK_GROCERIES"), // refund
    t(cardAcct.id, "2026-04-01", "50.00", "Amazon", "GENERAL_MERCHANDISE_ONLINE_MARKETPLACES"),
    t(cardAcct.id, "2026-10-29", "999.00", "Pending", "FOOD_AND_DRINK_GROCERIES", {
      pending: true,
    }),
    t(cardAcct.id, "2025-10-01", "999.00", "Too old", "FOOD_AND_DRINK_GROCERIES"),
    t(cardAcct.id, "2026-05-01", "-500.00", "Payment", "TRANSFER_IN_ACCOUNT_TRANSFER", {
      categoryPrimary: "TRANSFER_IN",
    }),
    t(checking.id, "2026-05-01", "500.00", "Chase card", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", {
      categoryPrimary: "LOAN_PAYMENTS",
    }),
    t(checking.id, "2026-05-02", "1000.00", "Landlord", "RENT_AND_UTILITIES_RENT", {
      categoryPrimary: "RENT_AND_UTILITIES",
    }),
    t(checking.id, "2026-05-03", "40.00", "Cafe", "FOOD_AND_DRINK_RESTAURANT"),
  ]);
}

beforeAll(async () => {
  await seed();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createTidysumMcpServer(agentDb, undefined, {
    loadCatalog: async () => {
      throw new Error("not used");
    },
    loadCardCatalog: async () => catalog,
    today: () => TODAY,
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

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  const [first] = res.content as { text: string }[];
  if (res.isError) throw new Error(first?.text);
  return JSON.parse(first?.text ?? "null");
}

describe("card MCP tools", () => {
  it("compare_cards reads a year of purchases, net of refunds, without transfers or payments", async () => {
    const r = await call<CardReport>("compare_cards");
    expect(r.held_cards).toEqual([
      expect.objectContaining({ card_id: "flat-2", identified_by: "official_name" }),
    ]);
    expect(r.spending).toMatchObject({
      on_cards: "150.00", // 120 - 20 at Kroger, 50 at Amazon
      from_bank_card_payable: "40.00",
      not_card_payable: "1000.00",
    });
    expect(r.rewards.current).toBe("3.00");
    expect(r.rewards.with_bank_spending_on_cards).toBe("3.80");
  });

  it("best_card_for_purchase looks up the merchant's category from past purchases", async () => {
    const a = await call<PurchaseAdvice>("best_card_for_purchase", {
      merchant: "kroger",
      amount: "100",
    });
    expect(a.category).toBe("groceries");
    expect(a.category_basis).toMatch(/past purchases/);
    expect(a.your_cards[0]).toMatchObject({
      card_name: "Flat Two",
      percent: "2.00",
      reward: "2.00",
    });
    expect(a.better_card_elsewhere).toMatchObject({ card_id: "grocer-6", percent: "6.00" });
  });
});

describe("card assignments", () => {
  it("the card the user names wins over the bank's name for it", async () => {
    await setCardAssignment(owner.db, catalog, userId, ids.card, "grocer-6");
    const r = await call<CardReport>("compare_cards");
    expect(r.held_cards[0]).toMatchObject({ card_id: "grocer-6", identified_by: "assigned" });
    await setCardAssignment(owner.db, catalog, userId, ids.card, null);
    const cleared = await call<CardReport>("compare_cards");
    expect(cleared.held_cards[0]).toMatchObject({
      card_id: "flat-2",
      identified_by: "official_name",
    });
  });

  it("only takes catalog cards, for the user's own credit card accounts", async () => {
    await expect(setCardAssignment(owner.db, catalog, userId, ids.card, "nope")).rejects.toThrow(
      /unknown card id/,
    );
    await expect(
      setCardAssignment(owner.db, catalog, userId, ids.checking, "flat-2"),
    ).rejects.toThrow(/Flat Two is a credit card, but .* is a depository account/);
    const other = await createUser(owner.db, "Someone else");
    await expect(setCardAssignment(owner.db, catalog, other, ids.card, "flat-2")).rejects.toThrow(
      /no card account/,
    );
  });

  it("a bank or wallet account can be named as a debit card, and then counts as a card", async () => {
    const withDebit = parseCardCatalog({
      ...catalog,
      cards: [
        ...catalog.cards,
        card({ id: "debit-3", name: "Debit Three", kind: "debit", base_rate: "3" }),
      ],
    });
    await expect(
      setCardAssignment(owner.db, withDebit, userId, ids.card, "debit-3"),
    ).rejects.toThrow(/Debit Three is a debit card, but .* is a credit account/);
    await setCardAssignment(owner.db, withDebit, userId, ids.checking, "debit-3");
    try {
      const r = compareCards(
        withDebit,
        await readSpending(agentDb, TODAY),
        await readHeldCards(agentDb),
        TODAY,
      );
      expect(r.held_cards).toEqual([
        expect.objectContaining({ card_id: "flat-2", kind: "credit" }),
        expect.objectContaining({
          account_id: ids.checking,
          card_id: "debit-3",
          kind: "debit",
          identified_by: "assigned",
        }),
      ]);
      // The 40 at the cafe was paid with the debit card, so it is card spending now.
      expect(r.spending).toMatchObject({ on_cards: "190.00", from_bank_card_payable: "0.00" });
      expect(r.rewards.current).toBe("5.70"); // 3% on 190: Debit Three beats Flat Two everywhere
    } finally {
      await setCardAssignment(owner.db, withDebit, userId, ids.checking, null);
    }
  });

  it("agents can read their own user's assignments but never write them", async () => {
    await setCardAssignment(owner.db, catalog, userId, ids.card, "flat-2");
    const mine = await agentDb.query("select card_id from card_assignment");
    expect(mine.rows).toEqual([{ card_id: "flat-2" }]);
    const other = await createUser(owner.db, "Another user");
    const theirs = connectAgent(inject("databaseUrl"), other);
    try {
      expect((await theirs.query("select * from card_assignment")).rows).toEqual([]);
    } finally {
      await theirs.end();
    }
    await expect(
      agentDb.query("delete from card_assignment where account_id = $1", [ids.card]),
    ).rejects.toThrow(/read-only transaction|permission denied/);
    await setCardAssignment(owner.db, catalog, userId, ids.card, null);
  });
});

describe("the owner's cards", () => {
  const report = async () =>
    compareCards(catalog, await readSpending(agentDb, TODAY), await readHeldCards(agentDb), TODAY);
  const clean = () =>
    owner.db.execute(
      sql`delete from added_card; delete from removed_card; delete from card_assignment`,
    );

  it("a card added by hand counts like a linked one, without transactions", async () => {
    const me = ownerCards(owner.db, userId);
    try {
      const added = await addCard(me, catalog, "grocer-6");
      expect(added).toMatchObject({ added: true, card_id: "grocer-6", card_name: "Grocer Six" });
      const r = await report();
      expect(r.held_cards).toEqual([
        expect.objectContaining({ account_id: ids.card, card_id: "flat-2" }),
        expect.objectContaining({
          account_id: null,
          added_id: "id" in added ? added.id : "",
          card_id: "grocer-6",
          identified_by: "added",
        }),
      ]);
      // Spending is unchanged; the groceries now earn 6% on the added card.
      expect(r.spending.on_cards).toBe("150.00");
      expect(r.recommendations.map((c) => c.card_id)).not.toContain("grocer-6");
      await expect(addCard(me, catalog, "grocer-6")).rejects.toThrow(/already one of the cards/);
      await expect(addCard(me, catalog, "flat-2")).rejects.toThrow(/already one of the cards/);
      await expect(addCard(me, catalog, "nope")).rejects.toThrow(/unknown card id/);
      await removeCard(me, catalog, "id" in added ? added.id : "");
      expect((await report()).held_cards).toHaveLength(1);
    } finally {
      await clean();
    }
  });

  it("a card added by hand steps aside once its bank is linked", () => {
    const rows: HeldCardRow[] = [
      {
        account_id: null,
        added_id: "a1",
        name: "flat-2",
        official_name: null,
        institution_name: null,
        assigned_card_id: "flat-2",
      },
      {
        account_id: "acct",
        type: "credit",
        name: "CARD",
        official_name: "Flat Two",
        institution_name: "Bank",
      },
      {
        account_id: null,
        added_id: "a2",
        name: "grocer-6",
        official_name: null,
        institution_name: null,
        assigned_card_id: "grocer-6",
      },
    ];
    const r = compareCards(catalog, [], rows, TODAY);
    expect(r.held_cards.map((h) => [h.account_id ?? h.added_id, h.card_id])).toEqual([
      ["acct", "flat-2"],
      ["a2", "grocer-6"],
    ]);
  });

  it("removing a linked card keeps the bank and its spending; adding the card back restores it", async () => {
    const me = ownerCards(owner.db, userId);
    try {
      expect(await removeCard(me, catalog, ids.card)).toEqual({
        removed: true,
        id: ids.card,
        linked: true,
      });
      const r = await report();
      expect(r.held_cards).toEqual([]);
      expect(r.spending.on_cards).toBe("150.00");
      const back = await addCard(me, catalog, "flat-2");
      expect(back).toMatchObject({ account_id: ids.card, restored: true });
      expect((await report()).held_cards).toEqual([
        expect.objectContaining({ account_id: ids.card, card_id: "flat-2" }),
      ]);
      await expect(removeCard(me, catalog, MYSTERY)).rejects.toThrow(/no card/);
      const { rows } = await owner.db.$client.query(
        "select event, data->>'card_name' as card_name from audit_event where event like 'card.%' order by id desc limit 2",
      );
      expect(rows).toEqual([
        { event: "card.restored", card_name: "Flat Two" },
        { event: "card.removed", card_name: "Flat Two" },
      ]);
    } finally {
      await clean();
    }
  });

  it("the agent adds, removes and identifies cards, marked as its own, for its user only", async () => {
    const agent = await agentCards(proposer, "mcp:test");
    expect(agent).toMatchObject({ userId, by: "agent" });
    try {
      const added = await addCard(agent, catalog, "diner-points");
      const { rows } = await agentDb.query("select card_id, added_by from added_card");
      expect(rows).toEqual([{ card_id: "diner-points", added_by: "agent" }]);
      await identifyCard(agent, catalog, ids.card, "amazon-5");
      expect((await agentDb.query("select card_id, set_by from card_assignment")).rows).toEqual([
        { card_id: "amazon-5", set_by: "agent" },
      ]);
      await expect(identifyCard(agent, catalog, ids.checking, "flat-2")).rejects.toThrow(
        /is a credit card, but .* is a depository account/,
      );
      // Never as the owner, and never another user's cards.
      await expect(
        proposer.query(
          "insert into added_card (user_id, card_id, added_by) values (tidysum_session_user(), 'rent-card', 'owner')",
        ),
      ).rejects.toThrow(/row-level security/);
      const other = await createUser(owner.db, "Card stranger");
      const theirs = connectProposer(inject("databaseUrl"), other);
      try {
        const stranger = await agentCards(theirs, "mcp:test");
        await expect(removeCard(stranger, catalog, ids.card)).rejects.toThrow(/no card/);
        await removeCard(stranger, catalog, "id" in added ? added.id : "").catch(() => {});
        expect((await agentDb.query("select count(*)::int as n from added_card")).rows).toEqual([
          { n: 1 },
        ]);
      } finally {
        await theirs.end();
      }
      await removeCard(agent, catalog, ids.card);
      expect((await agentDb.query("select removed_by from removed_card")).rows).toEqual([
        { removed_by: "agent" },
      ]);
    } finally {
      await clean();
    }
  });

  it("the MCP tools list, add, remove and identify cards, and todays_work asks for unknown ones", async () => {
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
        loadCardCatalog: async () => catalog,
        today: () => TODAY,
      },
    ).connect(serverT);
    const writer = new Client({ name: "test", version: "0" });
    await writer.connect(clientT);
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await writer.callTool({ name, arguments: args });
      const [first] = res.content as { text: string }[];
      if (res.isError) throw new Error(first?.text);
      return JSON.parse(first?.text ?? "null");
    };
    try {
      const listed = await tool("list_cards");
      expect(listed.your_cards).toEqual([
        expect.objectContaining({ id: ids.card, linked: true, card_id: "flat-2" }),
      ]);
      expect(listed.catalog.map((c: { card_id: string }) => c.card_id)).toContain("grocer-6");
      const added = await tool("add_card", { card_id: "grocer-6" });
      expect((await tool("list_cards")).your_cards[1]).toMatchObject({
        id: added.id,
        linked: false,
        identified_by: "added",
      });
      await tool("remove_card", { id: added.id });
      expect((await tool("list_cards")).your_cards).toHaveLength(1);

      expect((await tool("todays_work")).cards_to_identify).toBeUndefined();
      await owner.db
        .update(account)
        .set({ officialName: null })
        .where(sql`${account.id} = ${ids.card}`);
      const work = await tool("todays_work");
      expect(work.cards_to_identify).toEqual([
        { account_id: ids.card, name: "CREDIT CARD", institution_name: "Chase" },
      ]);
      await tool("identify_card", { account_id: ids.card, card_id: "flat-2" });
      expect((await tool("todays_work")).cards_to_identify).toBeUndefined();
      expect((await tool("list_cards")).your_cards[0]).toMatchObject({
        identified_by: "assigned",
      });
    } finally {
      await owner.db
        .update(account)
        .set({ officialName: "Flat Two Rewards" })
        .where(sql`${account.id} = ${ids.card}`);
      await writer.close();
      await clean();
    }
  });
});

describe("shared caps", () => {
  it("rates naming the same cap key share one cap; others keep their own", () => {
    const shared = { amount: "100", period: "year", shared: "gas_transit" };
    const c = parseCardCatalog({
      version: 1,
      categories: {
        gas: { label: "Gas", codes: { plaid: ["TRANSPORTATION_GAS"] } },
        transit: { label: "Transit", codes: { plaid: ["TRANSPORTATION_PUBLIC_TRANSIT"] } },
      },
      cards: [
        card({
          id: "four",
          name: "Four",
          rates: [
            { category: "gas", label: "gas", rate: "4", cap: shared },
            { category: "transit", label: "transit", rate: "4", cap: shared },
          ],
        }),
      ],
    });
    const four = c.cards[0];
    if (!four) throw new Error("no card");
    const rows = [
      { category: "gas", merchant: null, amount: new Big(100) },
      { category: "transit", merchant: null, amount: new Big(100) },
    ];
    // 100 at 4% fills the shared cap; the other 100 earns the 1% base rate.
    expect(bestRewards(c, [four], rows).total.toFixed(2)).toBe("5.00");
    const own = parseCardCatalog({
      ...c,
      cards: [
        card({
          id: "four",
          name: "Four",
          rates: [
            { category: "gas", label: "gas", rate: "4", cap: { amount: "100", period: "year" } },
            {
              category: "transit",
              label: "transit",
              rate: "4",
              cap: { amount: "100", period: "year" },
            },
          ],
        }),
      ],
    });
    const ownCard = own.cards[0];
    if (!ownCard) throw new Error("no card");
    expect(bestRewards(own, [ownCard], rows).total.toFixed(2)).toBe("8.00");
  });

  it("the shipped catalog parses, Gemini card included", async () => {
    const shipped = await loadCardCatalogFile(cardsPath());
    expect(shipped.cards.find((k) => k.id === "gemini-credit-card")).toMatchObject({
      network: "mastercard",
      annual_fee: "0",
    });
  });
});
