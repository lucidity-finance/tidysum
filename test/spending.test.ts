import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { stepsFor } from "../src/actions/actions.js";
import { agentPrompt } from "../src/actions/schedule.js";
import { connect } from "../src/db/client.js";
import { account, appUser, item, misallocation, transaction } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { detectMisallocations } from "../src/misallocation/detect.js";
import { actedOn } from "../src/misallocation/ledger.js";
import { parsePolicy } from "../src/policy/policy.js";
import { readSnapshot } from "../src/policy/snapshot.js";
import { activatePolicy, loadActivePolicy } from "../src/policy/store.js";
import {
  settleAutopaySwitches,
  suggestAutopaySwitchAsAgent,
  switchAutopay,
  switchCharges,
} from "../src/spending/autopays.js";
import { countTxns, type RawTxn } from "../src/spending/counts.js";
import { spendingFindings } from "../src/spending/findings.js";
import {
  analyzeSpending,
  boughtInPerson,
  cardPaymentName,
  cleanPayee,
  merchantKey,
  type RecurringReview,
  readSpendingReport,
  type SpendTxn,
} from "../src/spending/spending.js";

const TODAY = "2026-12-03";
const DAY_MS = 86_400_000;
const ago = (days: number) =>
  new Date(Date.parse(TODAY) - days * DAY_MS).toISOString().slice(0, 10);

/** The 9th of each of the last `n` months, oldest first. */
function monthly(n: number, day = 9): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(2026, 11 - i, day));
    if (d.toISOString().slice(0, 10) <= TODAY) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const card = { account_id: "card-1", account_type: "credit", account_name: "Freedom" };
const bank = { account_id: "bank-1", account_type: "depository", account_name: "Checking" };

function tx(
  where: typeof card,
  date: string,
  amount: string,
  payee: string,
  detailed: string,
  primary: string,
): SpendTxn {
  return {
    ...where,
    institution_name: "Bank",
    date,
    amount,
    payee,
    category_primary: primary,
    category_detailed: detailed,
  };
}

/** A year like a person's: subscriptions, bills, rent, and shopping that only happens monthly. */
function household(): SpendTxn[] {
  const out: SpendTxn[] = [];
  monthly(13).forEach((d, i) => {
    // Netflix rose from 17.99 to 19.99 three charges ago; the rent rose with the last one.
    out.push(
      tx(
        card,
        d,
        i < 9 ? "17.99" : "19.99",
        "Netflix",
        "ENTERTAINMENT_TV_AND_MOVIES",
        "ENTERTAINMENT",
      ),
    );
    out.push(
      tx(
        bank,
        d,
        i === 12 ? "2800.00" : "2650.00",
        "RentCafe",
        "RENT_AND_UTILITIES_RENT",
        "RENT_AND_UTILITIES",
      ),
    );
    // Electricity moves with the season: a bill, priced at its average.
    out.push(
      tx(
        bank,
        d,
        ["58.00", "132.00", "95.00", "71.00"][i % 4] as string,
        "Xcel Energy",
        "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY",
        "RENT_AND_UTILITIES",
      ),
    );
    // A store visited about monthly, for different amounts on different days: not recurring.
    out.push(
      tx(
        card,
        ago(395 - i * 30 - (i % 3) * 9),
        `${40 + ((i * 37) % 90)}.00`,
        "Uniqlo",
        "GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES",
        "GENERAL_MERCHANDISE",
      ),
    );
  });
  // Groceries every few days.
  for (let d = 2; d < 365; d += 4) {
    out.push(
      tx(
        card,
        ago(d),
        `${60 + (d % 7) * 11}.00`,
        "Kroger",
        "FOOD_AND_DRINK_GROCERIES",
        "FOOD_AND_DRINK",
      ),
    );
  }
  // Spotify on the card all year, and a second one from the bank since summer.
  for (const d of monthly(12, 14))
    out.push(tx(card, d, "12.99", "Spotify", "ENTERTAINMENT_MUSIC_AND_AUDIO", "ENTERTAINMENT"));
  for (const d of monthly(5, 22))
    out.push(tx(bank, d, "12.99", "SPOTIFY.COM", "ENTERTAINMENT_MUSIC_AND_AUDIO", "ENTERTAINMENT"));
  // A gym that stopped two months ago.
  for (const d of monthly(12, 3).slice(0, 10)) {
    out.push(
      tx(
        bank,
        d,
        "44.99",
        "Anytime Fitness",
        "PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS",
        "PERSONAL_CARE",
      ),
    );
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

const review = (
  merchant: string,
  verdict: RecurringReview["verdict"],
  extra: Partial<RecurringReview> = {},
): RecurringReview => ({
  merchant,
  verdict,
  reason: "Because.",
  annual_saving: null,
  amount: null,
  reviewed_by: "agent",
  reviewed_at: "2026-12-01 10:00:00+00",
  ...extra,
});

describe("spending analysis", () => {
  it("finds what repeats, prices it a year, and leaves ordinary shopping out", () => {
    const r = analyzeSpending(household(), [], TODAY, "USD");
    const by = Object.fromEntries(r.recurring.map((x) => [x.key, x]));
    expect(Object.keys(by).sort()).toEqual(["netflix", "rentcafe", "spotify", "xcel-energy"]);
    expect(by.netflix).toMatchObject({
      kind: "subscription",
      cadence: "monthly",
      amount: "19.99",
      yearly: "239.88",
      increase: { from: "17.99", to: "19.99", yearly: "24.00" },
    });
    // The bill is priced at its average, not its last month.
    expect(by["xcel-energy"]).toMatchObject({ kind: "bill", yearly: "1068.00", increase: null });
    // One Spotify, charged to two accounts.
    expect(by.spotify?.accounts.map((a) => a.id).sort()).toEqual(["bank-1", "card-1"]);
    expect(by.spotify?.yearly).toBe("311.76");
    expect(r.stopped.map((x) => x.key)).toEqual(["anytime-fitness"]);
    expect(r.recurring_yearly).toBe(
      r.recurring.reduce((s, x) => s + Number(x.yearly), 0).toFixed(2),
    );
  });

  it("never calls a purchase made in person, or one made whenever, an autopay", () => {
    const extra = [
      // A haircut about monthly, about the same price: bought in person.
      ...["2026-09-01", "2026-10-02", "2026-11-07", "2026-12-02"].map((d, i) =>
        tx(
          card,
          d,
          i === 2 ? "41.30" : "42.00",
          "615 Barbershop - N",
          "PERSONAL_CARE_HAIR_AND_BEAUTY",
          "PERSONAL_CARE",
        ),
      ),
      // A service bought online at one price, but whenever: 25 days apart, then 36.
      ...["2026-08-01", "2026-08-26", "2026-10-01", "2026-10-26", "2026-12-01"].map((d) =>
        tx(
          card,
          d,
          "20.00",
          "Some App",
          "GENERAL_SERVICES_OTHER_GENERAL_SERVICES",
          "GENERAL_SERVICES",
        ),
      ),
      // Charged every four weeks: on a schedule, so an autopay.
      ...[0, 28, 56, 84, 112].map((n) =>
        tx(
          card,
          ago(120 - n),
          "9.99",
          "Every4",
          "GENERAL_SERVICES_OTHER_GENERAL_SERVICES",
          "GENERAL_SERVICES",
        ),
      ),
    ];
    const r = analyzeSpending([...household(), ...extra], [], TODAY, "USD");
    const keys = r.recurring.map((x) => x.key);
    expect(keys).not.toContain("barbershop-n");
    expect(keys.some((k) => k.includes("barbershop"))).toBe(false);
    expect(keys).not.toContain("some-app");
    expect(keys).toContain("every4");
    expect(boughtInPerson("FOOD_AND_DRINK_COFFEE")).toBe(true);
    expect(boughtInPerson("PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS")).toBe(false);
  });

  it("splits the year into the categories people think in, with what moved lately", () => {
    const r = analyzeSpending(household(), [], TODAY, "USD");
    const labels = r.by_category.map((c) => c.label);
    expect(labels[0]).toBe("Rent");
    expect(labels).toContain("Groceries");
    expect(labels).toContain("Bills and utilities");
    const groceries = r.by_category.find((c) => c.key === "groceries");
    expect(groceries?.on_cards).toBe(groceries?.amount);
    expect(groceries?.top_payees[0]?.payee).toBe("Kroger");
    const rent = r.by_category.find((c) => c.key === "rent");
    expect(rent?.on_cards).toBe("0.00");
    expect(rent?.change).toBeNull();
  });

  it("calls a category up or down only on full months, covered accounts and a steady move", () => {
    const eat = (w: typeof card, date: string, amount: string) =>
      tx(w, date, amount, "Chipotle", "FOOD_AND_DRINK_FAST_FOOD", "FOOD_AND_DRINK");
    const out: SpendTxn[] = [];
    // A year of eating out at about $100 a month, then $200 a month from September.
    for (let m = 0; m < 12; m++) {
      const d = new Date(Date.UTC(2025, 11 + m, 10)).toISOString().slice(0, 10);
      out.push(eat(card, d, m >= 9 ? "200.00" : "100.00"));
    }
    // A big spree in the month under way doesn't count.
    out.push(eat(card, "2026-12-02", "900.00"));
    // Nor does a card linked in August: its spending would look new.
    const late = { account_id: "card-2", account_type: "credit", account_name: "Savor" };
    for (const d of ["2026-08-05", "2026-09-05", "2026-10-05", "2026-11-05"]) {
      out.push(tx(late, d, "700.00", "Kroger", "FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK"));
    }
    // Health: one big bill in October isn't a trend.
    for (let m = 0; m < 12; m++) {
      const d = new Date(Date.UTC(2025, 11 + m, 15)).toISOString().slice(0, 10);
      out.push(tx(card, d, m === 10 ? "600.00" : "40.00", "CVS", "MEDICAL_PHARMACIES", "MEDICAL"));
    }
    out.sort((a, b) => a.date.localeCompare(b.date));
    const r = analyzeSpending(out, [], TODAY, "USD");
    expect(r.change_window).toEqual({
      recent: ["2026-09-01", "2026-11-30"],
      before: ["2025-12-01", "2026-08-31"],
      basis: "before",
    });
    const cat = (k: string) => r.by_category.find((c) => c.key === k);
    expect(cat("eating_out")).toMatchObject({
      recent_monthly: "200.00",
      before_monthly: "100.00",
      change: "up",
    });
    expect(cat("groceries")?.change).toBeNull();
    expect(cat("health")?.change).toBeNull();
  });

  it("says nothing moved when the purchases went to a card it can't follow", () => {
    const out: SpendTxn[] = [];
    const late = { account_id: "card-2", account_type: "credit", account_name: "Savor" };
    for (let m = 0; m < 12; m++) {
      const d = new Date(Date.UTC(2025, 11 + m, 10)).toISOString().slice(0, 10);
      // Shopping goes to another card from August; eating out doubles on the same one.
      const shop = tx(
        m >= 8 ? late : card,
        d,
        "200.00",
        "Target",
        "GENERAL_MERCHANDISE_SUPERSTORES",
        "GENERAL_MERCHANDISE",
      );
      const food = tx(
        card,
        d,
        m >= 9 ? "200.00" : "100.00",
        "Chipotle",
        "FOOD_AND_DRINK_FAST_FOOD",
        "FOOD_AND_DRINK",
      );
      out.push(shop, food);
    }
    const change = (r: ReturnType<typeof analyzeSpending>) =>
      Object.fromEntries(r.by_category.map((c) => [c.key, [c.recent_monthly, c.change]]));
    expect(change(analyzeSpending(out, [], TODAY, "USD"))).toEqual({
      shopping: [null, null],
      eating_out: ["200.00", "up"],
    });
    // A card that isn't linked was paid in the spring: eating out may have been on it then.
    const paid = tx(
      bank,
      "2026-04-10",
      "900.00",
      "GEMINI CARDPYMT",
      "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
      "LOAN_PAYMENTS",
    );
    const counted = countTxns(
      [...out, paid].sort((a, b) => a.date.localeCompare(b.date)) as RawTxn[],
    );
    const spend = counted.filter((t) => t.counts_as === "spending");
    const r = analyzeSpending(spend, [], TODAY, "USD", { counted, accounts: [] });
    expect(r.change_window).toBeNull();
    expect(change(r).eating_out).toEqual([null, null]);
  });

  it("keeps to last year's season beside a young savings account or a small hidden payment", () => {
    const out: SpendTxn[] = [];
    for (let m = 0; m < 27; m++) {
      const date = new Date(Date.UTC(2024, 8 + m, 10));
      const autumn = date.getUTCMonth() >= 8 && date.getUTCMonth() <= 10;
      const d = date.toISOString().slice(0, 10);
      out.push(
        tx(
          card,
          d,
          autumn ? "400.00" : "200.00",
          "Target",
          "GENERAL_MERCHANDISE",
          "GENERAL_MERCHANDISE",
        ),
      );
    }
    const savings = { account_id: "savings", account_type: "depository", account_name: "Savings" };
    const interest = tx(
      savings,
      "2025-11-02",
      "-1.00",
      "Interest",
      "INCOME_INTEREST_EARNED",
      "INCOME",
    );
    const store = (amount: string) =>
      tx(
        bank,
        "2025-10-05",
        amount,
        "GEMINI CARDPYMT",
        "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
        "LOAN_PAYMENTS",
      );
    const report = (extra: SpendTxn[]) => {
      const all = [...out, ...extra].sort((a, b) => a.date.localeCompare(b.date));
      const counted = countTxns(all as RawTxn[]);
      const spend = counted.filter((t) => t.counts_as === "spending");
      return analyzeSpending(spend, [], TODAY, "USD", { counted, accounts: [] });
    };
    const r = report([interest, store("30.00")]);
    expect(r.change_window?.basis).toBe("last_year");
    expect(r.by_category.find((c) => c.key === "shopping")?.change).toBeNull();
    // A card that stopped syncing in the summer didn't take its shopping with it.
    const other = { account_id: "card-2", account_type: "credit", account_name: "Savor" };
    const stopped = Array.from({ length: 23 }, (_, m) =>
      tx(
        other,
        new Date(Date.UTC(2024, 8 + m, 12)).toISOString().slice(0, 10),
        "500.00",
        "Target",
        "GENERAL_MERCHANDISE",
        "GENERAL_MERCHANDISE",
      ),
    );
    expect(report(stopped).by_category[0]).toMatchObject({ key: "shopping", change: null });
    // Enough to matter: nothing is said, rather than the season read as a rise.
    expect(report([store("900.00")]).change_window).toBeNull();
  });

  it("compares medians, so one big month before doesn't hide a rise", () => {
    const out: SpendTxn[] = [];
    for (let m = 0; m < 12; m++) {
      const d = new Date(Date.UTC(2025, 11 + m, 10)).toISOString().slice(0, 10);
      // $100 a month with one $2,000 month in March, then $130 a month from September.
      const amount = m >= 9 ? "130.00" : m === 3 ? "2000.00" : "100.00";
      out.push(tx(card, d, amount, "Chipotle", "FOOD_AND_DRINK_FAST_FOOD", "FOOD_AND_DRINK"));
    }
    const r = analyzeSpending(out, [], TODAY, "USD");
    expect(r.by_category.find((c) => c.key === "eating_out")).toMatchObject({
      recent_monthly: "130.00",
      before_monthly: "100.00",
      change: "up",
    });
  });

  it("holds the last three months against the same months last year once history reaches it", () => {
    const out: SpendTxn[] = [];
    // Two years and more of eating out: $100 a month, $300 every September to November.
    for (let m = 0; m < 27; m++) {
      const date = new Date(Date.UTC(2024, 8 + m, 10));
      const autumn = date.getUTCMonth() >= 8 && date.getUTCMonth() <= 10;
      out.push(
        tx(
          card,
          date.toISOString().slice(0, 10),
          autumn ? "300.00" : "100.00",
          "Chipotle",
          "FOOD_AND_DRINK_FAST_FOOD",
          "FOOD_AND_DRINK",
        ),
      );
    }
    const r = analyzeSpending(out, [], TODAY, "USD");
    expect(r.change_window).toEqual({
      recent: ["2026-09-01", "2026-11-30"],
      before: ["2025-09-01", "2025-11-30"],
      basis: "last_year",
    });
    // Against the nine months before, this autumn would read as a rise; against last autumn it isn't.
    expect(r.by_category.find((c) => c.key === "eating_out")).toMatchObject({
      recent_monthly: "300.00",
      before_monthly: "300.00",
      change: null,
    });
    // A card linked this year and in use keeps the comparison on the nine months before.
    const late = { account_id: "card-2", account_type: "credit", account_name: "Savor" };
    for (const d of ["2025-11-20", "2026-11-20"]) {
      out.push(tx(late, d, "50.00", "Kroger", "FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK"));
    }
    const mixed = analyzeSpending(out, [], TODAY, "USD");
    expect(mixed.change_window?.basis).toBe("before");
  });

  it("lists card, loan and investing payments as autopays, apart from spending", () => {
    const pay = (date: string, amount: string, payee: string, detailed: string) =>
      tx(bank, date, amount, payee, detailed, detailed.split("_").slice(0, 2).join("_"));
    const payments = monthly(12, 20).flatMap((d, i) => [
      // A card's statement, paid in full each month: the amount moves; the reference changes.
      pay(
        d,
        (180 + i * 37).toFixed(2),
        `CHASE CREDIT CRD AUTOPAY PPD ID: 31415${i}9265`,
        "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
      ),
      pay(d, "250.00", "Robinhood", "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS"),
      // Interest swept inside a cash account isn't an autopay.
      pay(d, "0.02", "Reinvestment", "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS"),
    ]);
    const r = analyzeSpending(household(), [], TODAY, "USD", {
      payments: payments.map((t) => ({ ...t, payee: cleanPayee(t.payee) })),
    });
    const by = Object.fromEntries(r.payments.map((x) => [x.key, x]));
    expect(Object.keys(by).sort()).toEqual(["chase-credit-crd-autopay", "robinhood"]);
    expect(by["chase-credit-crd-autopay"]).toMatchObject({
      payee: "Chase card payment",
      issuer: "Chase",
      kind: "card_payment",
      category_label: "Card payment",
      cadence: "monthly",
      accounts: [{ id: "bank-1", type: "depository" }],
    });
    // A card's payment follows what goes on the card now: priced at its last three payments
    // (476, 513, 550), not a year's, which older, different card use would pull away.
    expect(by["chase-credit-crd-autopay"]).toMatchObject({
      yearly: "6156.00",
      per_charge: "513.00",
      varies: true,
    });
    expect(by.robinhood).toMatchObject({ kind: "investing", yearly: "3000.00" });
    expect(String(by.robinhood?.next_date) > String(by.robinhood?.last_date)).toBe(true);
    // Not spending: the totals and the repeating charges are what they were without them.
    const without = analyzeSpending(household(), [], TODAY, "USD");
    expect(r.total).toBe(without.total);
    expect(r.recurring_yearly).toBe(without.recurring_yearly);
    expect(spendingFindings(r)).toEqual(spendingFindings(without));
  });

  it("says where the next payment comes from once it moved, even to a bank that shares nothing", () => {
    const pay = (date: string, amount: string, payee: string, detailed: string) =>
      tx(bank, date, amount, payee, detailed, "LOAN_PAYMENTS");
    // A card's payment from checking until two months ago; then the agent moved it to SoFi,
    // whose transactions never arrive.
    const old = monthly(8, 20)
      .filter((d) => d <= ago(60))
      .map((d) => pay(d, "200.00", "Gemini CardPymt", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"));
    const rent = (d: string) =>
      tx(bank, d, "1368.82", "Modera", "RENT_AND_UTILITIES_RENT", "RENT_AND_UTILITIES");
    const spend = [...household(), ...monthly(6, 1).map(rent)];
    const before = analyzeSpending(spend, [], TODAY, "USD", { payments: old });
    expect(before.payments).toEqual([]);
    const review: RecurringReview = {
      merchant: "modera",
      verdict: "keep",
      reason: "Rent, paid from Chase.",
      annual_saving: null,
      amount: "1368.82",
      reviewed_by: "agent",
      reviewed_at: "2026-11-20 10:00:00+00",
    };
    const sources = [
      {
        merchant: "gemini-cardpymt",
        account_id: "sofi",
        by_hand: false,
        set_by: "agent" as const,
        set_at: ago(55),
      },
      {
        merchant: "modera",
        account_id: "sofi",
        by_hand: true,
        set_by: "agent" as const,
        set_at: "2026-12-03 09:00:00+00",
      },
    ];
    const r = analyzeSpending(spend, [review], TODAY, "USD", { payments: old, sources });
    const gemini = r.payments.find((x) => x.key === "gemini-cardpymt");
    expect(gemini).toMatchObject({
      active: true,
      accounts: [{ id: "bank-1" }],
      next_from: { account_id: "sofi", by_hand: false, basis: "recorded" },
    });
    expect(String(gemini?.next_date) >= TODAY).toBe(true);
    const modera = r.recurring.find((x) => x.key === "modera");
    expect(modera?.next_from).toEqual({ account_id: "sofi", by_hand: true, basis: "recorded" });
    // The move came after the agent's review, so it's asked again.
    expect(modera?.review?.stale).toBe(true);

    // Newer charges from checking than the record: the data wins.
    const back = analyzeSpending(spend, [], TODAY, "USD", {
      payments: [
        ...old,
        ...monthly(8, 20)
          .filter((d) => d > ago(60))
          .map((d) => pay(d, "200.00", "Gemini CardPymt", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT")),
      ],
      sources,
    });
    expect(back.payments.find((x) => x.key === "gemini-cardpymt")?.next_from.basis).toBe(
      "last_charge",
    );
    // A move the agent finished points there too, before anything lands.
    const switched = analyzeSpending(spend, [], TODAY, "USD", {
      switches: [
        {
          merchant: "modera",
          to_account_id: "card-1",
          action_id: "a",
          state: "done",
          source: "owner",
        },
      ],
    });
    expect(switched.recurring.find((x) => x.key === "modera")?.next_from).toEqual({
      account_id: "card-1",
      by_hand: false,
      basis: "switch",
    });
  });

  it("keeps a card's payment as one autopay across new references and a move to another bank", () => {
    const savings = {
      account_id: "savings-1",
      account_type: "depository",
      account_name: "Savings",
    };
    const refs = ["CA0D4C0517C06C9", "CA0ABC939D7D63C", "CA0CEACC9F69E3E", "CA0E1CAEE5A17FF"];
    // Paid from checking with a new reference every month, then moved to savings, whose bank
    // calls the same payment by the issuer alone.
    const old = monthly(8, 17)
      .slice(0, -1)
      .map((d, i) =>
        tx(
          bank,
          d,
          (900 + i * 10).toFixed(2),
          `CAPITAL ONE CRCARDPMT ${refs[i % refs.length]}${i} WEB ID: 9541719318`,
          "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
          "LOAN_PAYMENTS",
        ),
      );
    const moved = tx(
      savings,
      monthly(8, 17).at(-1) ?? "",
      "1000.00",
      "CAPITAL ONE",
      "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
      "LOAN_PAYMENTS",
    );
    expect(merchantKey(old[0]?.payee ?? "")).toBe(merchantKey(old[1]?.payee ?? ""));
    const r = analyzeSpending(household(), [], TODAY, "USD", { payments: [...old, moved] });
    expect(r.payments).toHaveLength(1);
    expect(r.payments[0]).toMatchObject({
      key: "capital-one-crcardpmt-web",
      aliases: ["capital-one"],
      kind: "card_payment",
      list: "cards",
      payee: "Capital One card payment",
      active: true,
      accounts: [{ id: "savings-1" }],
      next_from: { account_id: "savings-1", basis: "last_charge" },
      last_date: moved.date,
    });
    expect(String(r.payments[0]?.next_date) > TODAY).toBe(true);
    // A move recorded under the name the bank used then still applies.
    const recorded = analyzeSpending(household(), [], TODAY, "USD", {
      payments: [...old, moved],
      sources: [
        {
          merchant: "capital-one",
          account_id: "elsewhere",
          by_hand: true,
          set_by: "agent" as const,
          set_at: `${moved.date} 12:00:00+00`,
        },
      ],
    });
    expect(recorded.payments[0]?.next_from).toMatchObject({
      account_id: "elsewhere",
      basis: "recorded",
    });
  });

  it("counts a moved card payment its new bank files as a plain transfer, once the move is known", () => {
    const savings = {
      account_id: "savings-1",
      account_type: "depository",
      account_name: "Savings",
    };
    const days = monthly(8, 2);
    const old = days
      .slice(0, -1)
      .map((d) =>
        tx(
          bank,
          d,
          "180.00",
          "Gemini CardPymt",
          "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
          "LOAN_PAYMENTS",
        ),
      );
    const transfer = (date: string, where = savings) =>
      tx(where, date, "80.00", "Gemini", "TRANSFER_OUT_ACCOUNT_TRANSFER", "TRANSFER_OUT");
    const paid = transfer(days.at(-1) ?? "");
    const sources = [
      {
        merchant: "gemini-cardpymt",
        account_id: "savings-1",
        by_hand: false,
        set_by: "agent" as const,
        set_at: `${ago(20)} 12:00:00+00`,
      },
    ];
    const read = (issuer_transfers: SpendTxn[], known = sources) =>
      analyzeSpending(household(), [], TODAY, "USD", {
        payments: old,
        issuer_transfers,
        sources: known,
      }).payments;
    // One in the middle of the month is something else, and doesn't hide the payment.
    const [r, ...rest] = read([transfer(ago(14)), paid]);
    expect(rest).toEqual([]);
    expect(r).toMatchObject({
      key: "gemini-cardpymt",
      last_date: paid.date,
      amount: "80.00",
      accounts: [{ id: "savings-1" }],
    });
    expect(String(r?.next_date) > ago(-20)).toBe(true);
    // Not from another account, in the middle of the month, or with no move known.
    const still = { last_date: old.at(-1)?.date, amount: "180.00" };
    expect(read([transfer(paid.date, bank)])[0]).toMatchObject(still);
    expect(read([transfer(ago(14))])[0]).toMatchObject(still);
    expect(read([paid], [])[0]).toMatchObject(still);
    // Nor for far less than the card's payment, or when that name was paid from there before.
    expect(read([{ ...paid, amount: "15.00" }])[0]).toMatchObject(still);
    expect(read([transfer(ago(50)), paid])[0]).toMatchObject(still);
  });

  it("joins only a payment that takes the series' turn, and keeps another card's apart", () => {
    const savings = {
      account_id: "savings-1",
      account_type: "depository",
      account_name: "Savings",
    };
    const days = monthly(8, 17);
    const old = days.map((d, i) =>
      tx(
        bank,
        d,
        "900.00",
        `CAPITAL ONE CRCARDPMT CA0D4C05${i}7C06C9 WEB ID: 9541719318`,
        "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
        "LOAN_PAYMENTS",
      ),
    );
    const last = days.at(-1) ?? "";
    const plus = (n: number) => new Date(Date.parse(last) + n * DAY_MS).toISOString().slice(0, 10);
    // An extra payment a week after the last one isn't the series moving.
    const extra = tx(
      savings,
      plus(7),
      "150.00",
      "CAPITAL ONE",
      "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
      "LOAN_PAYMENTS",
    );
    const r1 = analyzeSpending(household(), [], TODAY, "USD", { payments: [...old, extra] });
    expect(r1.payments.find((x) => x.key === "capital-one-crcardpmt-web")).toMatchObject({
      accounts: [{ id: "bank-1" }],
      last_date: last,
    });
    expect(r1.payments.find((x) => x.key === "capital-one-crcardpmt-web")?.aliases).toBeUndefined();
    // Nor is one that lands about when the old account's next payment is due, before it missed it.
    const due = monthly(8, 5).map((d) =>
      tx(
        bank,
        d,
        "900.00",
        "CAPITAL ONE CRCARDPMT CA0D4C0517C06C9 WEB ID: 9541719318",
        "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
        "LOAN_PAYMENTS",
      ),
    );
    const early = tx(
      savings,
      TODAY,
      "150.00",
      "CAPITAL ONE",
      "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
      "LOAN_PAYMENTS",
    );
    const r3 = analyzeSpending(household(), [], TODAY, "USD", { payments: [...due, early] });
    expect(r3.payments.find((x) => x.key === "capital-one-crcardpmt-web")).toMatchObject({
      accounts: [{ id: "bank-1" }],
      amount: "900.00",
    });
    // A second card from the same issuer with its own monthly payments stays its own.
    const other = monthly(8, 2).map((d) =>
      tx(savings, d, "40.00", "CAPITAL ONE", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS"),
    );
    const r2 = analyzeSpending(household(), [], TODAY, "USD", { payments: [...old, ...other] });
    expect(r2.payments.map((x) => x.key).sort()).toEqual([
      "capital-one",
      "capital-one-crcardpmt-web",
    ]);
    expect(r2.payments.find((x) => x.key === "capital-one-crcardpmt-web")?.accounts).toMatchObject([
      { id: "bank-1" },
    ]);
  });

  it("settles a card payment's move by the new bank's own name for it", () => {
    const t = (
      account_id: string,
      payee: string,
      category: string | null,
      date = "2026-12-17",
    ) => ({
      payee,
      account_id,
      category_detailed: category,
      date,
    });
    const card = "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT";
    const txns = [
      t("bank-1", "CAPITAL ONE CRCARDPMT CA0D4C0517C06C9 WEB ID: 9541719318", card, "2026-11-17"),
      t("savings-1", "CAPITAL ONE", card),
      t("savings-1", "CAPITAL ONE", null),
      t("other-1", "CAPITAL ONE", card),
      t("savings-1", "Gemini CardPymt", card),
    ];
    const key = merchantKey(txns[0]?.payee ?? "");
    expect(switchCharges(txns, key, "savings-1", "2026-12-01")).toEqual([txns[0], txns[1]]);
    // Not when that name already paid another card from there before the move.
    const venture = t("savings-1", "CAPITAL ONE", card, "2026-11-20");
    expect(switchCharges([...txns, venture], key, "savings-1", "2026-12-01")).toEqual([txns[0]]);
    // A payee that isn't a known card's payment matches only itself.
    expect(
      switchCharges(
        [t("bank-1", "Acme Loan", card), t("savings-1", "Acme", card)],
        "acme-loan",
        "savings-1",
        "2026-12-01",
      ),
    ).toHaveLength(1);
  });

  it("names a card's payment by its issuer, not the bank's code for it", () => {
    expect(cardPaymentName("Gemini CardPymt")).toBe("Gemini card payment");
    expect(cardPaymentName("Payment to Chase card ending in 1882")).toBe(
      "Chase card payment (••1882)",
    );
    expect(cardPaymentName("AMEX EPAYMENT ACH PMT")).toBe("American Express card payment");
    expect(cardPaymentName("Applecard Gsbank Payment")).toBe("Apple Card payment");
    expect(cardPaymentName("Some Credit Union Visa")).toBe("Some Credit Union Visa");
  });

  it("names a payee the way a person would", () => {
    expect(cleanPayee("ACME CARDPYMT 5550123 WEB ID: R100000001")).toBe("Acme Cardpymt");
    expect(cleanPayee("PF SPRINGFIELD CLUB FEES PPD ID: G100000002")).toBe(
      "PF Springfield Club Fees",
    );
    expect(cleanPayee("Netflix")).toBe("Netflix");
    expect(cleanPayee("12345678")).toBe("12345678");
  });

  it("keys a payee by its words, whatever the bank adds", () => {
    expect(merchantKey("NETFLIX.COM 866-579-7172")).toBe("netflix");
    expect(merchantKey("Netflix")).toBe("netflix");
    expect(merchantKey("Spotify USA Inc")).toBe("spotify-usa");
    expect(merchantKey("Café Zürich")).toBe("café-zürich");
    // A bank's reference code goes; a name with digits in it stays.
    expect(merchantKey("CAPITAL ONE CRCARDPMT CA0D4C0517C06C9 WEB ID: 9541719318")).toBe(
      merchantKey("CAPITAL ONE CRCARDPMT CA0ABC939D7D63C WEB ID: 9541719318"),
    );
    expect(merchantKey("23andMe")).toBe("23andme");
    expect(merchantKey("Forever21")).toBe("forever21");
    expect(merchantKey("1800 A1B2C3D4E")).toBe("a1b2c3d4e");
    expect(merchantKey("Hotel1888 Downtown")).toBe("hotel1888-downtown");
  });
});

describe("spending findings", () => {
  it("prices a price rise and a service paid twice, but not a rent rise", () => {
    const r = analyzeSpending(household(), [], TODAY, "USD");
    const found = spendingFindings(r);
    expect(found.map((f) => [f.key, f.annual_cost])).toEqual([
      ["duplicate_recurring:spotify", "155.88"],
      ["price_increase:netflix", "24.00"],
    ]);
    expect(found.every((f) => f.category === "spending")).toBe(true);
    expect(found[1]?.summary).toBe(
      "Netflix went up from $17.99 to $19.99 a month, $24 more a year.",
    );
  });

  it("follows the agent: cancel replaces the rest, cheaper is capped, a fresh keep quiets a rise", () => {
    const txns = household();
    const r = analyzeSpending(
      txns,
      [
        review("spotify", "cancel", { amount: "12.99" }),
        review("xcel-energy", "cheaper", { annual_saving: "5000.00", amount: "71.00" }),
        review("netflix", "keep", { amount: "19.99" }),
      ],
      TODAY,
      "USD",
    );
    const found = Object.fromEntries(spendingFindings(r).map((f) => [f.key, f]));
    expect(Object.keys(found).sort()).toEqual([
      "recurring_cancel:spotify",
      "recurring_cheaper:xcel-energy",
    ]);
    expect(found["recurring_cancel:spotify"]?.annual_cost).toBe("311.76");
    expect(found["recurring_cheaper:xcel-energy"]?.annual_cost).toBe("1068.00");
    // A keep from before the price moved is out of date: the rise is found again.
    const later = analyzeSpending(
      txns,
      [review("netflix", "keep", { amount: "17.99" })],
      TODAY,
      "USD",
    );
    expect(later.recurring.find((x) => x.key === "netflix")?.review?.stale).toBe(true);
    expect(spendingFindings(later).map((f) => f.key)).toContain("price_increase:netflix");
  });

  it("drafts steps the owner's agent carries out, coming back before any plan changes", () => {
    const r = analyzeSpending(household(), [review("netflix", "cancel")], TODAY, "USD");
    for (const f of spendingFindings(r)) {
      const steps = stepsFor(
        {
          detector: f.detector,
          inputs: f.inputs,
          accountIds: f.account_ids,
          action: f.action,
          annualCost: f.annual_cost,
        } as Parameters<typeof stepsFor>[0],
        () => null,
      );
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.every((s) => s.by === "agent" && s.needs_you)).toBe(true);
    }
  });

  it("counts a finding as acted on when the charge stopped or got cheaper", () => {
    const row = (detector: string, inputs: Record<string, unknown>) => ({
      detector,
      inputs,
      accountIds: [],
      productId: null,
    });
    const now = {
      card_ids: [],
      cash_institutions: [],
      recurring: { netflix: { amount: "19.99", accounts: 1 } },
    };
    expect(actedOn(row("recurring_cancel", { merchant: "spotify" }), now)).toBe(true);
    expect(actedOn(row("recurring_cancel", { merchant: "netflix" }), now)).toBe(false);
    expect(actedOn(row("price_increase", { merchant: "netflix", amount: "19.99" }), now)).toBe(
      false,
    );
    expect(actedOn(row("price_increase", { merchant: "netflix", amount: "22.99" }), now)).toBe(
      true,
    );
    expect(
      actedOn(row("duplicate_recurring", { merchant: "netflix", accounts: [1, 2] }), now),
    ).toBe(true);
  });

  it("asks the daily check-in to review what repeats", () => {
    expect(agentPrompt([])).toMatch(/get_spending.*review_recurring/s);
  });
});

describe("spending through the database", () => {
  const owner = connect(inject("databaseUrl"));
  const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });
  const pools: { end(): Promise<void> }[] = [];
  const clients: Client[] = [];
  let me: {
    id: string;
    agentDb: ReturnType<typeof connectAgent>;
    proposer: ReturnType<typeof connectProposer>;
  };
  let other: typeof me;

  async function newUser(name: string) {
    const [u] = await owner.db
      .insert(appUser)
      .values({ displayName: name })
      .returning({ id: appUser.id });
    if (!u) throw new Error("no user");
    await activatePolicy(owner.db, u.id, policy);
    const agentDb = connectAgent(inject("databaseUrl"), u.id);
    const proposer = connectProposer(inject("databaseUrl"), u.id);
    pools.push(agentDb, proposer);
    const [it] = await owner.db
      .insert(item)
      .values({
        userId: u.id,
        source: "plaid",
        plaidItemId: `spend-${u.id}`,
        institutionName: "Chase",
      })
      .returning();
    if (!it) throw new Error("no item");
    const [acct] = await owner.db
      .insert(account)
      .values({
        userId: u.id,
        itemId: it.id,
        name: "Sapphire",
        type: "credit",
        subtype: "credit card",
      })
      .returning();
    if (!acct) throw new Error("no account");
    await owner.db.insert(transaction).values(
      monthly(13).map((date, i) => ({
        userId: u.id,
        accountId: acct.id,
        date,
        amount: i < 9 ? "15.49" : "17.99",
        name: "NETFLIX.COM",
        merchantName: "Netflix",
        categoryPrimary: "ENTERTAINMENT",
        categoryDetailed: "ENTERTAINMENT_TV_AND_MOVIES",
        pending: false,
      })),
    );
    return { id: u.id, agentDb, proposer };
  }

  async function agentOf(u: typeof me) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createTidysumMcpServer(
      u.agentDb,
      { proposer: u.proposer, loadPolicy: async () => policy, today: () => TODAY },
      { loadCatalog: async () => ({ version: 1, products: [] }) as never, today: () => TODAY },
    ).connect(serverSide);
    const client = new Client({ name: "claude-code", version: "0" });
    await client.connect(clientSide);
    clients.push(client);
    return async (tool: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name: tool, arguments: args });
      const [first] = res.content as { type: string; text: string }[];
      if (res.isError) throw new Error(first?.text);
      return JSON.parse(first?.text ?? "null");
    };
  }

  beforeAll(async () => {
    me = await newUser("Spending test");
    other = await newUser("Spending test, someone else");
  });

  afterAll(async () => {
    for (const c of clients) await c.close();
    for (const p of pools) await p.end();
    await owner.close();
  });

  it("gives the cash buffer the spending this page counts, plus loan payments", async () => {
    const u = await newUser("Buffer months");
    const [it] = await owner.db
      .insert(item)
      .values({
        userId: u.id,
        source: "plaid",
        plaidItemId: `bank-${u.id}`,
        institutionName: "Chase",
      })
      .returning();
    if (!it) throw new Error("no item");
    const [bank] = await owner.db
      .insert(account)
      .values({
        userId: u.id,
        itemId: it.id,
        name: "Checking",
        type: "depository",
        subtype: "checking",
      })
      .returning();
    const [sapphire] = await owner.db
      .select({ id: account.id })
      .from(account)
      .where(sql`${account.userId} = ${u.id} and ${account.type} = 'credit'`);
    if (!bank || !sapphire) throw new Error("no accounts");
    const row = (accountId: string, amount: string, primary: string, detailed: string) => ({
      userId: u.id,
      accountId,
      date: "2026-11-15",
      amount,
      name: detailed,
      categoryPrimary: primary,
      categoryDetailed: detailed,
      pending: false,
    });
    await owner.db.insert(transaction).values([
      row(sapphire.id, "100.00", "FOOD_AND_DRINK", "FOOD_AND_DRINK_GROCERIES"),
      // A refund nets out, the way the Spending page counts it.
      row(sapphire.id, "-20.00", "FOOD_AND_DRINK", "FOOD_AND_DRINK_GROCERIES"),
      row(bank.id, "500.00", "TRANSFER_OUT", "TRANSFER_OUT_ACCOUNT_TRANSFER"),
      row(bank.id, "300.00", "LOAN_PAYMENTS", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"),
      row(bank.id, "1000.00", "LOAN_PAYMENTS", "LOAN_PAYMENTS_MORTGAGE_PAYMENT"),
      row(bank.id, "-2000.00", "INCOME", "INCOME_WAGES"),
      row(bank.id, "5.00", "BANK_FEES", "BANK_FEES_OTHER_BANK_FEES"),
    ]);
    const snapshot = await readSnapshot(u.agentDb, TODAY);
    const november = snapshot.spending.find((m) => m.month === "2026-11");
    // Netflix 17.99 and groceries 80 net of the refund; the mortgage on top, for the buffer.
    expect(november).toEqual({
      month: "2026-11",
      spending: "97.9900",
      loan_payments: "1000.0000",
      outflow: "1097.9900",
    });
    expect(snapshot.spending.map((m) => m.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
  });

  it("lets the agent review a charge, which becomes a finding, for its own owner only", async () => {
    const call = await agentOf(me);
    const before = await call("get_spending");
    expect(before.recurring.map((r: { key: string }) => r.key)).toEqual(["netflix"]);
    expect(before.to_review).toEqual(["netflix"]);

    await expect(
      call("review_recurring", { merchant: "hulu", verdict: "cancel", reason: "Not used." }),
    ).resolves.toMatchObject({ saved: false });
    await expect(
      call("review_recurring", { merchant: "netflix", verdict: "cheaper", reason: "Ad plan." }),
    ).resolves.toMatchObject({ saved: false, reason: /annual_saving/ });
    const saved = await call("review_recurring", {
      merchant: "netflix",
      verdict: "cancel",
      reason: "You said you stopped watching in the summer.",
    });
    expect(saved).toMatchObject({ saved: true, verdict: "cancel" });
    expect((await call("get_spending")).to_review).toEqual([]);

    const detection = await detectMisallocations(me.agentDb, {}, TODAY);
    const spending = detection.items.filter((m) => m.category === "spending");
    expect(spending.map((m) => [m.key, m.annual_cost])).toEqual([
      ["recurring_cancel:netflix", "215.88"],
    ]);
    expect(detection.holdings.recurring).toEqual({ netflix: { amount: "17.99", accounts: 1 } });

    // The other owner's data is untouched, and their agent can't see this review.
    const theirs = await (await agentOf(other))("get_spending");
    expect(theirs.recurring[0].review).toBeNull();
    const { rows } = await other.agentDb.query("select * from recurring_review");
    expect(rows).toEqual([]);
  });

  it("leaves a review the owner wrote alone, and never writes one as theirs", async () => {
    const { rowCount } = await owner.db.execute(
      sql`update recurring_review set reviewed_by = 'owner', verdict = 'keep' where user_id = ${me.id}`,
    );
    expect(rowCount).toBe(1);
    const call = await agentOf(me);
    await expect(
      call("review_recurring", { merchant: "netflix", verdict: "cancel", reason: "Unused." }),
    ).resolves.toMatchObject({ saved: false, reason: /owner reviewed/ });
    await expect(
      me.proposer.query(
        `insert into recurring_review (user_id, merchant, verdict, reason, reviewed_by)
         values (tidysum_session_user(), 'x', 'keep', 'y', 'owner')`,
      ),
    ).rejects.toThrow();
    // The ledger takes the new category.
    await owner.db.insert(misallocation).values({
      userId: me.id,
      key: "price_increase:netflix",
      category: "spending",
      detector: "price_increase",
      summary: "Netflix went up.",
      annualCost: "30.00",
      accountIds: [],
      action: "Ask for the old price.",
      inputs: { merchant: "netflix" },
    });
  });

  it("moves an autopay to the account the owner picks, and confirms it from the next charge", async () => {
    const [it0] = await owner.db
      .insert(item)
      .values({
        userId: me.id,
        source: "plaid",
        plaidItemId: `bank-${me.id}`,
        institutionName: "SoFi",
      })
      .returning();
    if (!it0) throw new Error("no item");
    const [checking] = await owner.db
      .insert(account)
      .values({
        userId: me.id,
        itemId: it0.id,
        name: "SoFi Checking",
        type: "depository",
        subtype: "checking",
        mask: "4321",
      })
      .returning();
    if (!checking) throw new Error("no account");
    // A card's payment from the checking account, every month: an autopay that isn't spending.
    await owner.db.insert(transaction).values(
      monthly(6, 20).map((date, i) => ({
        userId: me.id,
        accountId: checking.id,
        date,
        amount: (300 + i * 41).toFixed(2),
        name: `CAPITAL ONE MOBILE PMT ${80000 + i}`,
        categoryPrimary: "LOAN_PAYMENTS",
        categoryDetailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
        pending: false,
      })),
    );
    const report = () => readSpendingReport(me.agentDb, TODAY, "USD");
    const r0 = await report();
    expect(r0.payments.map((x) => [x.key, x.payee])).toEqual([
      ["capital-one-mobile-pmt", "Capital One card payment"],
    ]);
    expect(r0.pay_from.map((a) => a.name).sort()).toEqual(["Sapphire", "SoFi Checking"]);
    const sapphire = r0.pay_from.find((a) => a.type === "credit");
    if (!sapphire) throw new Error("no card");

    // A card can't pay a card.
    await expect(
      switchAutopay(
        owner.db,
        me.agentDb,
        me.id,
        r0,
        { merchant: "capital-one-mobile-pmt", to_account_id: sapphire.id },
        TODAY,
      ),
    ).resolves.toMatchObject({ ok: false, reason: /bank account/ });

    // The owner moves Netflix from the card to the checking account: approved at once.
    const moved = await switchAutopay(
      owner.db,
      me.agentDb,
      me.id,
      r0,
      { merchant: "netflix", to_account_id: checking.id },
      TODAY,
    );
    expect(moved).toMatchObject({ ok: true });
    if (!moved.ok || !moved.action_id) throw new Error("not moved");
    const { rows } = await me.agentDb.query<{ state: string; source: string; steps: unknown }>(
      "select state, source, steps from proposal where id = $1",
      [moved.action_id],
    );
    expect(rows[0]).toMatchObject({ state: "approved", source: "owner" });
    expect(JSON.stringify(rows[0]?.steps)).toMatch(/Netflix.*Sapphire.*SoFi Checking \(••4321\)/);
    const r1 = await report();
    expect(r1.switches).toEqual([
      expect.objectContaining({
        merchant: "netflix",
        to_account_id: checking.id,
        state: "approved",
      }),
    ]);

    // The agent leaves the owner's pick alone, and can't suggest it for someone else's data.
    const loaded = await loadActivePolicy(me.agentDb);
    await expect(
      suggestAutopaySwitchAsAgent(
        me.proposer,
        r1,
        { merchant: "netflix", to_account_id: sapphire.id, reason: "Earns on the card." },
        loaded.versionId,
        "mcp:test",
      ),
    ).resolves.toMatchObject({ ok: false, reason: /owner already chose/ });
    const call = await agentOf(other);
    await expect(
      call("suggest_autopay_switch", {
        merchant: "netflix",
        to_account_id: checking.id,
        reason: "Move it.",
      }),
    ).resolves.toMatchObject({ ok: false });

    // Picking the card it's paid from now takes the move back.
    const back = await switchAutopay(
      owner.db,
      me.agentDb,
      me.id,
      r1,
      { merchant: "netflix", to_account_id: sapphire.id },
      TODAY,
    );
    expect(back).toMatchObject({ ok: true, action_id: null });
    expect((await report()).switches).toEqual([]);

    // Now the agent may suggest it; that waits for the owner.
    const mine = await agentOf(me);
    const suggested = await mine("suggest_autopay_switch", {
      merchant: "netflix",
      to_account_id: checking.id,
      reason: "Your instructions say bills come from SoFi.",
    });
    expect(suggested).toMatchObject({ ok: true });
    expect((await report()).switches).toEqual([
      expect.objectContaining({ merchant: "netflix", state: "proposed" }),
    ]);

    // The owner picks it too: approved, and the next Netflix charge lands on the checking account.
    const again = await switchAutopay(
      owner.db,
      me.agentDb,
      me.id,
      await report(),
      { merchant: "netflix", to_account_id: checking.id },
      TODAY,
    );
    if (!again.ok || !again.action_id) throw new Error("not moved");
    await owner.db.execute(
      sql`update proposal set decided_at = '2026-12-01T12:00:00Z' where id = ${again.action_id}`,
    );
    expect(await settleAutopaySwitches(owner.db, me.agentDb, me.id, "2026-12-08")).toBe(0);
    await owner.db.insert(transaction).values({
      userId: me.id,
      accountId: checking.id,
      date: "2026-12-09",
      amount: "17.99",
      name: "NETFLIX.COM",
      merchantName: "Netflix",
      categoryPrimary: "ENTERTAINMENT",
      categoryDetailed: "ENTERTAINMENT_TV_AND_MOVIES",
      pending: false,
    });
    expect(await settleAutopaySwitches(owner.db, me.agentDb, me.id, "2026-12-10")).toBe(1);
    const { rows: done } = await me.agentDb.query<{ state: string }>(
      "select state from proposal where id = $1",
      [again.action_id],
    );
    expect(done[0]?.state).toBe("confirmed");
    // Confirmed, it's recorded: the next one comes from there even once the old charges age out.
    const { rows: src } = await me.agentDb.query<{ account_id: string; set_by: string }>(
      "select account_id, set_by from autopay_source where merchant = 'netflix'",
    );
    expect(src).toEqual([{ account_id: checking.id, set_by: "tidysum" }]);
  });

  it("lets the agent record where an autopay is paid from now, never over the owner", async () => {
    const mine = await agentOf(me);
    const r0 = await readSpendingReport(me.agentDb, TODAY, "USD");
    const sofi = r0.pay_from.find((a) => a.name === "SoFi Checking");
    if (!sofi) throw new Error("no account");
    await expect(
      mine("record_autopay_source", { merchant: "capital-one-mobile-pmt" }),
    ).resolves.toMatchObject({ saved: false, reason: /which account/ });
    const card = r0.pay_from.find((a) => a.type === "credit");
    await expect(
      mine("record_autopay_source", { merchant: "capital-one-mobile-pmt", account_id: card?.id }),
    ).resolves.toMatchObject({ saved: false, reason: /bank account/ });
    await expect(
      mine("record_autopay_source", { merchant: "netflix", by_hand: true }),
    ).resolves.toMatchObject({ saved: true });
    const netflix = (await readSpendingReport(me.agentDb, TODAY, "USD")).recurring.find(
      (x) => x.key === "netflix",
    );
    expect(netflix?.next_from).toEqual({ account_id: null, by_hand: true, basis: "recorded" });
    // Another owner's agent sees none of it.
    await expect(
      (await agentOf(other))("record_autopay_source", {
        merchant: "capital-one-mobile-pmt",
        account_id: sofi.id,
      }),
    ).resolves.toMatchObject({ saved: false });
    // What the owner said stands.
    await owner.db.execute(
      sql`update autopay_source set set_by = 'owner' where user_id = ${me.id} and merchant = 'netflix'`,
    );
    await expect(
      mine("record_autopay_source", { merchant: "netflix", account_id: sofi.id }),
    ).resolves.toMatchObject({ saved: false, reason: /owner said/ });
    // And the proposer can't write one as the owner's.
    await expect(
      me.proposer.query(
        `insert into autopay_source (user_id, merchant, account_id, set_by)
         values (tidysum_session_user(), 'x', $1, 'owner')`,
        [sofi.id],
      ),
    ).rejects.toThrow();
  });
});

describe("a debit card suggestion", () => {
  it("opens the account it spends from instead of applying for credit", () => {
    const steps = (kind: string) =>
      stepsFor(
        {
          detector: "card_wallet",
          inputs: { card_name: "Wallet Card", kind, spends_from: "Wallet Money" },
          accountIds: [],
          action: "Get the Wallet Card",
          annualCost: "40.00",
        } as unknown as Parameters<typeof stepsFor>[0],
        () => null,
      );
    expect(steps("debit")[0]).toMatchObject({
      text: "Open Wallet Money and order its Wallet Card (skip the opening if Wallet Money is already open)",
      needs_you: "Identity check and signature",
    });
    expect(steps("credit")[0]).toMatchObject({
      text: "Apply for the Wallet Card",
      needs_you: "Credit check consent and signature",
    });
  });
});
