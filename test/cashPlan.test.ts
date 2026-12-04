import Big from "big.js";
import { describe, expect, it } from "vitest";
import { cashPlan, type PlanSource, rothTakes, withoutLeaving } from "../src/plan/cashPlan.js";
import { withSpareCash } from "../src/portfolio/spareCash.js";
import type { AccountComparison, Comparison } from "../src/products/compare.js";

// Decision 0030: the Cash page shows every move of bank cash as one plan, from the same open
// findings as the Actions page, and nothing else claims the dollars those moves take.

const account = (over: Partial<AccountComparison>): AccountComparison =>
  ({
    account_id: "x",
    account_name: "X",
    institution_name: null,
    subtype: "checking",
    balance: "0",
    balance_basis: "",
    today: "0",
    current: {
      annual_interest: "0",
      annual_fees: "0",
      effective_apy: "0.00",
      observed_days: 90,
      basis: "",
    },
    alternatives: [],
    chosen_product_id: null,
    ...over,
  }) as AccountComparison;

const alt = (gain: string) => ({
  product_id: "good-savings",
  provider: "Good Bank",
  name: "Savings",
  apy: "3.30",
  annual_gain: gain,
  monthly_gain: "0",
  annual_gain_without_conditions: gain,
  institutions: ["good bank"],
});

const comparison = {
  accounts: [
    account({
      account_id: "chk",
      account_name: "Everyday Checking",
      balance: "9000",
      today: "12000",
      keep: "500",
      movable: "8500",
      chosen_product_id: "good-savings",
      alternatives: [alt("280.50")] as AccountComparison["alternatives"],
    }),
    account({
      account_id: "sav",
      account_name: "Good Savings",
      balance: "4000",
      today: "4000",
      holds_choice: true,
      current: {
        annual_interest: "132",
        annual_fees: "0",
        effective_apy: "3.30",
        observed_days: 90,
        basis: "",
      },
      worth_a_look: {
        product_id: "better",
        provider: "Better",
        name: "Cash",
        insurance: "FDIC insured",
        apy: "6.00",
        base_apy: "1.00",
        requires: null,
        pick_product_id: "good-savings",
        pick_name: "Savings",
        pick_provider: "Good Bank",
        pick_apy: "3.30",
        on_balance: "12500.00",
        annual_gain: "337.50",
        notes: null,
        source_url: "https://example.com",
        verified_on: "2026-12-01",
      },
    }),
  ],
} as unknown as Comparison;

const findings: PlanSource[] = [
  {
    key: "roth_ira:2026",
    detector: "roth_ira",
    action: "Do a $7,500 backdoor Roth IRA for 2026",
    annual_cost: "250.00",
    account_ids: [],
    inputs: {
      kind: "contribute",
      from_account: { id: "chk", name: "Everyday Checking" },
      traditional_account: { id: "ira", name: "Broker traditional IRA" },
      available_now: "7500.00",
    },
  },
  {
    key: "spare_cash",
    detector: "spare_cash",
    action: "Move the cash above your buffer to Broker individual",
    annual_cost: "169.20",
    account_ids: ["chk"],
    inputs: {
      from: [{ account_id: "chk", name: "Everyday Checking", amount: "4000.00" }],
      to: { name: "Broker individual" },
    },
  },
  {
    key: "deposit_rate:chk",
    detector: "deposit_rate",
    action: "Move what's above the $500 it keeps to Good Bank Savings.",
    annual_cost: "280.50",
    account_ids: ["chk"],
    inputs: {},
  },
];

describe("cash plan (decision 0030)", () => {
  it("shows each move once, and no bank move for cash that is already leaving", () => {
    const roth = rothTakes(findings);
    const spare = { from: [{ account_id: "chk", amount: "4000.00" }], to: { name: "Broker" } };
    const leaving = new Map(roth);
    leaving.set("chk", (leaving.get("chk") ?? new Big(0)).plus("4000"));
    const adjusted = withoutLeaving(withSpareCash(comparison, spare, roth), leaving);
    const plan = cashPlan(adjusted, findings);
    expect(plan.moves.map((m) => [m.from, m.to, m.amount])).toEqual([
      ["Everyday Checking", "Broker traditional IRA", "7500.00"],
      ["Everyday Checking", "Broker individual", "4000.00"],
    ]);
    // Everything above what checking keeps is spoken for: no "could earn more at Good Bank".
    expect(adjusted.accounts[0]?.alternatives).toEqual([]);
    expect(plan.stays).toEqual([
      {
        account_id: "chk",
        name: "Everyday Checking",
        institution: null,
        amount: "500.00",
        keep: "500",
      },
      { account_id: "sav", name: "Good Savings", institution: null, amount: "4000.00", keep: null },
    ]);
    // The product worth a look beside the pick is priced on what still goes there.
    expect(adjusted.accounts[1]?.worth_a_look?.on_balance).toBe("4000.00");
    expect(adjusted.accounts[1]?.worth_a_look?.annual_gain).toBe("108.00");
  });

  it("moves only what's left to the better bank", () => {
    const only = findings.filter((f) => f.detector !== "spare_cash");
    const roth = rothTakes(only);
    const adjusted = withSpareCash(comparison, null, roth);
    const plan = cashPlan(adjusted, only);
    expect(plan.moves.map((m) => [m.to, m.amount])).toEqual([
      ["Broker traditional IRA", "7500.00"],
      ["Good Bank Savings", "4000.00"],
    ]);
  });
});
