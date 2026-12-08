import Big from "big.js";
import { describe, expect, it } from "vitest";
import { parseCatalog } from "../src/products/catalog.js";
import { type CashAccountFacts, compareProducts } from "../src/products/compare.js";
import { watchList } from "../src/products/watching.js";

// What your agent is watching: every catalog account the owner doesn't hold, priced in dollars a
// year on the bank cash that stays in the bank, even beside the owner's own pick, with what its
// rate needs and the catches.

const TODAY = "2026-12-08";

function product(
  id: string,
  name: string,
  apy: string,
  conditional?: string,
  verified = "2026-12-01",
) {
  return {
    id,
    provider: `${name} Inc.`,
    institutions: [id],
    name,
    kind: "savings",
    insurance: "FDIC",
    apy: [{ from: "0", apy }],
    ...(conditional
      ? { conditional_apy: { apy: [{ from: "0", apy: conditional }], requires: "A paycheck" } }
      : {}),
    monthly_fee: "0",
    overdraft_fees: false,
    source_url: `https://${id}.example/rates`,
    rates_as_of: "2026-12-01",
    verified_on: verified,
  };
}

const pick = product("pick-bank", "Pick Savings", "0.80", "3.30");
const big = product("big-yield", "Big Yield", "4.00", "6.00");
const low = product("low-bank", "Low Savings", "1.00");
const old = product("old-bank", "Old Savings", "5.00", undefined, "2026-09-01");
const catalog = parseCatalog({ version: 1, products: [pick, big, low, old] });

const SAVINGS = "00000000-0000-4000-8000-000000000501";
const savings: CashAccountFacts = {
  id: SAVINGS,
  name: "Pick Savings",
  institution_name: "pick-bank",
  subtype: "savings",
  currency: "USD",
  latest_balance: "2000.00",
  today_balance: "2000.00",
  average_balance: "2000.00",
  balance_days: 90,
  first_transaction: "2024-01-01",
  interest: "0",
  maintenance_fees: "0",
  overdraft_fees: "0",
  chosen_product_id: null,
};
const checking: CashAccountFacts = {
  ...savings,
  id: "00000000-0000-4000-8000-000000000502",
  name: "TOTAL CHECKING",
  institution_name: "Chase",
  subtype: "checking",
  chosen_product_id: "pick-bank",
  latest_balance: "0.00",
  today_balance: "0.00",
  average_balance: "0.00",
};

const compare = () => compareProducts(catalog, [savings, checking], TODAY);

describe("what your agent is watching", () => {
  it("prices every product beside the pick on the cash that stays, against what it earns now", () => {
    const w = watchList(catalog, compare(), new Map(), [], new Map(), TODAY);
    // The pick earns its 3.30% on 2,000: 66 a year.
    expect(w).toMatchObject({
      on_balance: "2000.00",
      current_interest: "66.00",
      current_apy: "3.30",
    });
    expect(w.held).toEqual([
      { product_id: "pick-bank", name: "Pick Savings", provider: "Pick Savings Inc.", apy: "3.30" },
    ]);
    // Best first on what needs nothing more: 5.00% plain beats 4.00% plain (6.00% with a paycheck).
    expect(
      w.products.map((p) => [p.product_id, p.annual_gain_without_conditions, p.annual_gain]),
    ).toEqual([
      ["old-bank", "34.00", "34.00"],
      ["big-yield", "14.00", "54.00"],
      ["low-bank", "-46.00", "-46.00"],
    ]);
    expect(w.products[1]).toMatchObject({
      apy: "6.00",
      base_apy: "4.00",
      requires: "A paycheck",
      annual_gain_without_conditions: "14.00",
      catches: [],
    });
    expect(w.products[0]?.stale).toBe(true);
    expect(w.products[0]?.catches[0]).toMatch(/last checked on 2026-09-01/);
  });

  it("leaves out cash the plan sends elsewhere", () => {
    const w = watchList(
      catalog,
      compare(),
      new Map([[SAVINGS, new Big("1500")]]),
      [],
      new Map(),
      TODAY,
    );
    expect(w.on_balance).toBe("500.00");
    expect(w.products.find((p) => p.product_id === "big-yield")?.annual_gain).toBe("13.50");
  });

  it("names a sign-up bonus under way as a catch", () => {
    const w = watchList(
      catalog,
      compare(),
      new Map(),
      [{ account_id: SAVINGS, until: "2026-12-31" }],
      new Map([[SAVINGS, "Pick Savings"]]),
      TODAY,
    );
    // Said once for the whole list, not on every product.
    expect(w.catches).toEqual([
      "A sign-up bonus is under way at Pick Savings until 2026-12-31: moving its money or your paycheck before then could cost it.",
    ]);
    expect(w.bonuses).toEqual([{ account_name: "Pick Savings", until: "2026-12-31" }]);
    expect(w.products.find((p) => p.product_id === "big-yield")?.catches).toEqual([]);
  });

  it("says nothing would add up when no cash stays in the bank", () => {
    const w = watchList(
      catalog,
      compare(),
      new Map([[SAVINGS, new Big("2000")]]),
      [],
      new Map(),
      TODAY,
    );
    expect(w.on_balance).toBe("0.00");
    expect(w.products.every((p) => p.annual_gain === "0.00")).toBe(true);
  });

  it("prices what the bank holds today when that is below its usual balance", () => {
    const low = { ...savings, latest_balance: "900.00", today_balance: "900.00" };
    const w = watchList(
      catalog,
      compareProducts(catalog, [low, checking], TODAY),
      new Map(),
      [],
      new Map(),
      TODAY,
    );
    expect(w.on_balance).toBe("900.00");
  });
});
