import { describe, expect, it } from "vitest";
import { arbitrate, type PlanHousehold, type PlanItem } from "../src/plan/arbitrate.js";
import { claimsOf, type Institutions, namesInstitution } from "../src/plan/claims.js";
import { cashRooms } from "../src/plan/household.js";
import { parsePolicy } from "../src/policy/policy.js";
import type { Snapshot } from "../src/policy/snapshot.js";

// Decision 0030: the planner weighs every suggestion against the household and what's under way.
// The made-up household here has the collisions the planner exists for: the same checking
// account's cash promised to a Roth IRA, a brokerage and a savings account at once, a sign-up
// bonus at a bank the owner already uses, and three card applications lined up together.

const CHECKING = "11111111-1111-4111-8111-111111111111";
const SAVINGS = "22222222-2222-4222-8222-222222222222";

const household: PlanHousehold = {
  institutions: ["riverbank", "harbor", "broker"],
  card_ids: ["riverbank-flex"],
  cash: [
    { account_id: CHECKING, name: "Total Checking", room: "11500.00", free: "11500.00" },
    { account_id: SAVINGS, name: "Harbor Savings", room: "300.00", free: "4000.00" },
  ],
  paycheck: "4500.00",
};

const inst: Institutions = Object.assign(
  (id: string) =>
    (
      ({
        "harbor-dd-400": ["harbor"],
        "maple-checking-300": ["maple bank"],
        "oak-checking-500": ["oak bank"],
        "harbor-savings": ["harbor"],
      }) as Record<string, string[]>
    )[id] ?? null,
  { debit: (id: string) => id === "wallet-debit" },
);

const item = (key: string, value: string, claims: PlanItem["claims"], committed = false) => ({
  key,
  label: key,
  value,
  claims,
  committed,
});

describe("planner (decision 0030)", () => {
  it("holds back what reaches for cash, a paycheck or a credit check that's already taken", () => {
    const r = arbitrate(household, [
      item(
        "card_wallet:broker-card",
        "113",
        [{ kind: "credit_check", product: "Broker Card" }],
        true,
      ),
      item(
        "welcome_bonus:harbor-dd-400",
        "0",
        [{ kind: "paycheck", amount: null, from: "2026-12-04", until: "2026-12-18", to: "Harbor" }],
        true,
      ),
      item("roth_ira:2026", "250", [
        { kind: "cash", account_id: CHECKING, amount: "7500", to: "Roth IRA" },
      ]),
      item("spare_cash", "170", [
        { kind: "cash", account_id: CHECKING, amount: "4000.00", to: "Broker" },
        { kind: "cash", account_id: SAVINGS, amount: "300.00", to: "Broker" },
      ]),
      item(`deposit_rate:${CHECKING}`, "400", [
        {
          kind: "cash",
          account_id: CHECKING,
          amount: "11500",
          to: "Harbor Savings",
          within_bank: true,
        },
      ]),
      item("welcome_bonus:riverbank-everyday-200", "200", [
        { kind: "credit_check", product: "Riverbank Everyday Card" },
      ]),
      item("welcome_bonus:maple-checking-300", "247", [
        { kind: "paycheck", amount: "1000", from: "2026-12-21", until: "2027-01-20", to: "Maple" },
      ]),
      item("welcome_bonus:oak-checking-500", "380", [
        { kind: "paycheck", amount: "3340", from: "2026-12-21", until: "2027-02-19", to: "Oak" },
      ]),
      item("welcome_bonus:pine", "100", [
        { kind: "paycheck", amount: "1000", from: "2026-12-10", until: "2027-01-10", to: "H" },
      ]),
      item("welcome_bonus:trader", "700", [{ kind: "spare", amount: "20000", to: "Trader" }]),
    ]);
    const held = Object.fromEntries(r.held.map((h) => [h.key, h]));
    expect(Object.keys(held).sort()).toEqual([
      `deposit_rate:${CHECKING}`,
      "welcome_bonus:pine",
      "welcome_bonus:riverbank-everyday-200",
      "welcome_bonus:trader",
    ]);
    // The bank move gives way even though it's worth more: the money leaving the bank comes first.
    expect(held[`deposit_rate:${CHECKING}`]?.reason).toContain('"roth_ira:2026" and "spare_cash"');
    expect(held["welcome_bonus:riverbank-everyday-200"]?.behind).toBe("card_wallet:broker-card");
    expect(held["welcome_bonus:pine"]?.behind).toBe("welcome_bonus:harbor-dd-400");
    expect(r.clashes).toEqual([]);
  });

  it("holds back a Roth contribution drawn from the account that only holds the buffer", () => {
    const r = arbitrate(household, [
      item("roth_ira:2026", "250", [
        { kind: "cash", account_id: SAVINGS, amount: "7500", to: "Roth IRA" },
      ]),
    ]);
    expect(r.held[0]?.reason).toBe(
      "It needs $7,500 from Harbor Savings, but only $300 there is above what it keeps for your bills.",
    );
  });

  it("splits a paycheck only as far as it goes", () => {
    const r = arbitrate(household, [
      item("a", "300", [
        { kind: "paycheck", amount: "3340", from: "2026-12-21", until: "2027-02-19", to: "A" },
      ]),
      item("b", "200", [
        { kind: "paycheck", amount: "2000", from: "2027-01-01", until: "2027-03-01", to: "B" },
      ]),
      item("c", "100", [
        { kind: "paycheck", amount: "2000", from: "2027-03-02", until: "2027-04-01", to: "C" },
      ]),
    ]);
    expect(r.held.map((h) => h.key)).toEqual(["b"]);
  });

  it("never offers an account at a bank the owner already uses, or a card they hold", () => {
    const bonus = claimsOf(
      {
        detector: "welcome_bonus",
        key: "welcome_bonus:harbor-dd-400",
        account_ids: [],
        product_id: "harbor-dd-400",
        inputs: { kind: "bank", status: "next", name: "Harbor Checking" },
      },
      inst,
      "2026-12-04",
    );
    const card = claimsOf(
      {
        detector: "card_wallet",
        key: "card_wallet:riverbank-flex",
        account_ids: [],
        product_id: null,
        inputs: { card_name: "Riverbank Flex Card" },
      },
      inst,
      "2026-12-04",
    );
    const r = arbitrate(household, [
      item("welcome_bonus:harbor-dd-400", "304", bonus),
      item("card_wallet:riverbank-flex", "50", card),
    ]);
    expect(r.held.map((h) => h.reason)).toEqual([
      "You already have an account there, so this isn't a new account for you.",
      "You already have the Riverbank Flex Card.",
    ]);
  });

  it("asks for no credit check for a debit card, and lets two balances move to one new bank", () => {
    const debit = claimsOf(
      {
        detector: "card_wallet",
        key: "card_wallet:wallet-debit",
        account_ids: [],
        product_id: null,
        inputs: { card_name: "Wallet Debit Card" },
      },
      inst,
      "2026-12-04",
    );
    expect(debit.map((c) => c.kind)).toEqual(["opens"]);
    const move = () => ({
      kind: "opens" as const,
      account: "bank" as const,
      product: "Fast Savings",
      institutions: ["fast savings"],
    });
    const r = arbitrate(household, [
      item("card_wallet:blue-cash", "300", [{ kind: "credit_check", product: "Blue Cash" }]),
      item("card_wallet:wallet-debit", "40", debit),
      item("deposit_rate:a", "200", [move()]),
      item("deposit_rate:b", "100", [move()]),
    ]);
    expect(r.held).toEqual([]);
  });

  it("reports two approved actions that reach for the same cash as a clash, not a hold", () => {
    const r = arbitrate(household, [
      item("x", "10", [{ kind: "cash", account_id: CHECKING, amount: "8000", to: "A" }], true),
      item("y", "10", [{ kind: "cash", account_id: CHECKING, amount: "8000", to: "B" }], true),
    ]);
    expect(r.held).toEqual([]);
    expect(r.clashes.map((c) => c.key)).toEqual(["y"]);
  });
});

describe("cash rooms", () => {
  it("keeps what each account keeps apart from the buffer, which sits in the accounts that keep nothing set", () => {
    const snapshot = {
      today: "2026-12-04",
      accounts: [
        {
          id: CHECKING,
          name: "Total Checking",
          type: "depository",
          subtype: "checking",
          currency: "USD",
          current: "12000.00",
          available: "12000.00",
          balance_as_of: "2026-12-04",
        },
        {
          id: SAVINGS,
          name: "Harbor Savings",
          type: "depository",
          subtype: "savings",
          currency: "USD",
          current: "4000.00",
          available: "4000.00",
          balance_as_of: "2026-12-04",
        },
      ],
      liabilities: [],
      holdings: [],
      manual_holdings: [],
      spending: [],
    } as unknown as Snapshot;
    const { policy } = parsePolicy({
      version: 1,
      cash: { buffer: { amount: "4200.00" }, tolerance: "500" },
    });
    const rooms = cashRooms(
      policy,
      snapshot,
      new Map([
        [CHECKING, "500"],
        [SAVINGS, null],
      ]),
    );
    expect(rooms.map((r) => [r.name, r.free, r.room])).toEqual([
      ["Total Checking", "11500.00", "11300.00"],
      ["Harbor Savings", "4000.00", "0.00"],
    ]);
  });

  it("keeps the buffer where the bills are paid from, even when another account is bigger", () => {
    const snapshot = {
      today: "2026-12-04",
      accounts: [
        {
          id: CHECKING,
          name: "Total Checking",
          type: "depository",
          subtype: "checking",
          currency: "USD",
          current: "9000.00",
          available: "9000.00",
          balance_as_of: "2026-12-04",
        },
        {
          id: SAVINGS,
          name: "Harbor Savings",
          type: "depository",
          subtype: "savings",
          currency: "USD",
          current: "3000.00",
          available: "3000.00",
          balance_as_of: "2026-12-04",
        },
      ],
      liabilities: [],
      holdings: [],
      manual_holdings: [],
      spending: [],
      bills: [
        {
          key: "power",
          payee: "Power Co",
          kind: "autopay",
          date: "2026-12-20",
          amount: "120.00",
          account_id: SAVINGS,
          by_hand: false,
        },
      ],
    } as unknown as Snapshot;
    const { policy } = parsePolicy({
      version: 1,
      cash: { buffer: { amount: "1000.00" }, tolerance: "500" },
    });
    const rooms = cashRooms(
      policy,
      snapshot,
      new Map([
        [CHECKING, null],
        [SAVINGS, null],
      ]),
    );
    expect(rooms.map((r) => [r.name, r.room])).toEqual([
      ["Total Checking", "9000.00"],
      ["Harbor Savings", "2000.00"],
    ]);
  });
});

describe("planner details (decision 0030)", () => {
  it("matches a provider by whole words only", () => {
    expect(namesInstitution("citibank", "citi")).toBe(false);
    expect(namesInstitution("citi", "citi")).toBe(true);
    expect(namesInstitution("citizens bank", "citi")).toBe(false);
    expect(namesInstitution("riverbank national bank", "riverbank")).toBe(true);
    expect(namesInstitution("ally bank", "ally")).toBe(true);
    expect(namesInstitution("totally bank", "ally")).toBe(false);
  });

  it("keeps the next card waiting for a while after the last application", () => {
    const r = arbitrate(household, [
      {
        ...item(
          "card_wallet:broker-card",
          "0",
          [{ kind: "credit_check", product: "Broker Card" }],
          true,
        ),
        done_on: "2026-12-01",
      },
      item("welcome_bonus:riverbank-everyday-200", "200", [
        { kind: "credit_check", product: "Riverbank Everyday Card" },
      ]),
    ]);
    expect(r.held[0]?.reason).toContain("was done on 2026-12-01, so this waits until 2027-03-01");
  });
});

describe("changes to one bill or one plan's paycheck elections (decision 0030)", () => {
  const cancel = (committed = false) =>
    item(
      "recurring_cancel:anytime-fitness",
      "540",
      claimsOf(
        {
          detector: "recurring_cancel",
          key: "recurring_cancel:anytime-fitness",
          account_ids: [],
          product_id: null,
          inputs: { merchant: "anytime-fitness", payee: "Anytime Fitness" },
        },
        inst,
        "2026-12-12",
      ),
      committed,
    );
  const toCard = (committed = false) =>
    item(
      "card_usage",
      "80",
      claimsOf(
        {
          detector: "card_usage",
          key: "card_usage",
          account_ids: [],
          product_id: null,
          inputs: {
            payees: [
              { payee: "GEICO", merchant: "geico", amount: "1692.00" },
              // An older finding without the key: it is worked out from the name.
              { payee: "Anytime Fitness", amount: "539.88" },
            ],
          },
        },
        inst,
        "2026-12-12",
      ),
      committed,
    );
  const swap = (paychecks_too: boolean) =>
    item(
      "fund_fee:plan:freedom-2055",
      "370",
      claimsOf(
        {
          detector: "fund_fee",
          key: "fund_fee:plan:freedom-2055",
          account_ids: [],
          product_id: null,
          inputs: { plan_name: "Larkspur 401(k) Plan", paychecks_too },
        },
        inst,
        "2026-12-12",
      ),
    );

  it("drops a bill being cancelled from the bills moving to a card, whichever is worth more", () => {
    for (const [a, b] of [
      [cancel(), toCard()],
      [toCard(), cancel()],
    ] as const) {
      const r = arbitrate(household, [{ ...a, value: "10" }, b]);
      expect(r.held).toEqual([]);
      expect(r.trimmed).toHaveLength(1);
      expect(r.trimmed[0]?.key).toBe("card_usage");
      expect(r.trimmed[0]?.parts).toMatchObject([{ payee: "anytime-fitness" }]);
      expect(r.trimmed[0]?.reason).toBe(
        '"recurring_cancel:anytime-fitness" cancels Anytime Fitness, so nothing else needs to change about it.',
      );
    }
  });

  it("keeps a cancel waiting while an approved move of the same bill is under way", () => {
    const r = arbitrate(household, [toCard(true), cancel()]);
    expect(r.trimmed).toEqual([]);
    expect(r.held.map((h) => [h.key, h.behind])).toEqual([
      ["recurring_cancel:anytime-fitness", "card_usage"],
    ]);
    expect(r.held[0]?.reason).toContain("cancelling it waits until that's done or dropped");
  });

  it("keeps an approved plan as approved: a bill it was approved without stays out", () => {
    // Approved with GEICO only; the fresh finding has the gym again, as a piece not yet approved.
    const approved = toCard(true);
    approved.claims = approved.claims.map((c) =>
      c.kind === "payee" && c.payee === "anytime-fitness" ? { ...c, pending: true } : c,
    );
    const r = arbitrate(household, [approved, cancel()]);
    expect(r.held).toEqual([]);
    expect(r.clashes).toEqual([]);
    expect(
      r.trimmed.map((t) => [t.key, t.parts.map((p) => p.kind === "payee" && p.payee)]),
    ).toEqual([["card_usage", ["anytime-fitness"]]]);
  });

  it("says a cancel waits for a price ask under way, without the label's full stop", () => {
    const ask = item(
      "price_increase:anytime-fitness",
      "60",
      [{ kind: "payee", payee: "anytime-fitness", name: "Anytime Fitness", change: "price" }],
      true,
    );
    const r = arbitrate(household, [{ ...ask, label: "Ask for the old price back." }, cancel()]);
    expect(r.held[0]?.reason).toBe(
      "\"Ask for the old price back\" is already working on Anytime Fitness's price; cancelling it waits until that's done or dropped.",
    );
  });

  it("lets two fund swaps in one plan each stop paychecks to their own fund", () => {
    const other = { ...swap(true), key: "fund_fee:plan:other-fund" };
    expect(arbitrate(household, [swap(true), other]).trimmed).toEqual([]);
  });

  it("puts a suggestion this pass can't hold back first: a cancel waits for the agent's move", () => {
    const move = {
      ...item("autopay_switch:anytime-fitness:x", "0", [
        { kind: "payee", payee: "anytime-fitness", name: "Anytime Fitness", change: "move" },
      ]),
      first: true,
    };
    const r = arbitrate(household, [cancel(), move]);
    expect(r.held.map((h) => [h.key, h.behind])).toEqual([
      ["recurring_cancel:anytime-fitness", "autopay_switch:anytime-fitness:x"],
    ]);
  });

  it("keeps a done cancel's bill out of the card plan, unless it charged again since", () => {
    const done = { ...cancel(true), done_on: "2026-11-01" };
    const plan = (last: string) => {
      const p = toCard();
      p.claims = p.claims.map((c) => (c.kind === "payee" ? { ...c, last_date: last } : c));
      return p;
    };
    expect(arbitrate(household, [done, plan("2026-10-28")]).trimmed).toHaveLength(1);
    expect(arbitrate(household, [done, plan("2026-12-03")]).trimmed).toEqual([]);
  });

  it("moves one bill to one place at a time, and lets a cheaper price go with a move", () => {
    const move = (key: string, committed = false) =>
      item(key, "5", [{ kind: "payee", payee: "geico", name: "GEICO", change: "move" }], committed);
    const r = arbitrate(household, [
      move("autopay_switch:geico:x", true),
      toCard(),
      item("price_increase:anytime-fitness", "60", [
        { kind: "payee", payee: "anytime-fitness", name: "Anytime Fitness", change: "price" },
      ]),
    ]);
    expect(r.held).toEqual([]);
    expect(
      r.trimmed.map((t) => [t.key, t.parts.map((p) => p.kind === "payee" && p.payee)]),
    ).toEqual([["card_usage", ["geico"]]]);
    expect(arbitrate(household, [move("a"), move("b")]).held.map((h) => h.key)).toEqual(["b"]);
  });

  it("leaves a plan's paycheck elections to the new-money action that already sets them", () => {
    const newMoney = item(
      "new_money",
      "0",
      [{ kind: "elections", plan: "larkspur 401(k) plan", name: "Larkspur 401(k) Plan" }],
      true,
    );
    const r = arbitrate(household, [newMoney, swap(true)]);
    expect(r.held).toEqual([]);
    expect(r.trimmed.map((t) => [t.key, t.reason])).toEqual([
      [
        "fund_fee:plan:freedom-2055",
        '"new_money" already sets how Larkspur 401(k) Plan invests each paycheck.',
      ],
    ]);
    // A swap that leaves paychecks alone sets nothing.
    expect(arbitrate(household, [newMoney, swap(false)]).trimmed).toEqual([]);
  });
});
