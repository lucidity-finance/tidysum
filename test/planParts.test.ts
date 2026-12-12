import { describe, expect, it } from "vitest";
import { type Misallocation, withoutParts } from "../src/misallocation/detect.js";

// Decision 0030: a finding the planner trims loses only the pieces settled elsewhere.

const usage = {
  key: "card_usage",
  category: "card",
  detector: "card_usage",
  summary: "",
  annual_cost: "80.64",
  currency: "USD",
  account_ids: [],
  product_id: null,
  action: "Pay these bills and purchases with your best card, then pay the card in full.",
  inputs: {
    from_bank_card_payable: "2231.88",
    rewards: { current: "100.00", with_bank_spending_on_cards: "180.64" },
    payees: [
      { payee: "GEICO", merchant: "geico", amount: "1692.00", reward: "33.84" },
      { payee: "Anytime Fitness", merchant: "anytime-fitness", amount: "539.88", reward: "10.80" },
    ],
  },
} as unknown as Misallocation;

const gym = {
  kind: "payee",
  payee: "anytime-fitness",
  name: "Anytime Fitness",
  change: "move",
  part: true,
} as const;

describe("findings without the pieces settled elsewhere", () => {
  it("takes a cancelled bill out of the bills moving to a card, with its rewards", () => {
    const { items, held } = withoutParts(
      [usage],
      [{ key: "card_usage", label: usage.action, parts: [gym], reason: "r", behind: "x" }],
      "USD",
    );
    expect(held).toEqual([]);
    expect(items[0]?.annual_cost).toBe("69.84");
    expect(items[0]?.summary).toBe(
      "$1,692 a year paid from a bank account to a payee that takes your cards, earning no rewards.",
    );
    expect(items[0]?.inputs).toMatchObject({
      payees: [{ payee: "GEICO" }],
      from_bank_card_payable: "1692.00",
      rewards: { with_bank_spending_on_cards: "169.84" },
      left_out: ["Anytime Fitness"],
    });
  });

  it("holds the plan back when nothing is left to move", () => {
    const geico = { ...gym, payee: "geico", name: "GEICO" };
    const { items, held } = withoutParts(
      [usage],
      [{ key: "card_usage", label: usage.action, parts: [gym, geico], reason: "r", behind: "x" }],
      "USD",
    );
    expect(items).toEqual([]);
    expect(held.map((h) => [h.key, h.reason])).toEqual([["card_usage", "r"]]);
  });

  it("keeps a fund swap's exchange and drops its paycheck step", () => {
    const swap = {
      ...usage,
      key: "fund_fee:a:f",
      detector: "fund_fee",
      inputs: { plan_name: "P", paychecks_too: true },
    } as unknown as Misallocation;
    const { items } = withoutParts(
      [swap],
      [
        {
          key: swap.key,
          label: "Swap",
          parts: [{ kind: "elections", plan: "p", name: "P", part: true }],
          reason: "r",
          behind: "new_money",
        },
      ],
      "USD",
    );
    expect(items[0]?.inputs).toEqual({ plan_name: "P", paychecks_too: false });
  });
});
