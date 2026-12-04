import { describe, expect, it } from "vitest";
import { parseCatalog } from "../src/products/catalog.js";
import { type CashAccountFacts, compareProducts } from "../src/products/compare.js";

// The owner picked where their spare cash goes, so Tidysum offers nothing in its place. A product
// that pays clearly more than that pick still gets one line on the account that holds it, never
// counted as money lost; one that pays only a little more stays out.

const TODAY = "2026-12-03";

function product(id: string, name: string, apy: string, conditional?: string) {
  return {
    id,
    provider: `${name} Inc.`,
    institutions: [id],
    name,
    kind: id === "big-yield" || id === "bit-more" ? "cash_management" : "savings",
    insurance: "FDIC",
    apy: [{ from: "0", apy }],
    ...(conditional
      ? { conditional_apy: { apy: [{ from: "0", apy: conditional }], requires: "a paycheck" } }
      : {}),
    monthly_fee: "0",
    overdraft_fees: false,
    source_url: `https://${id}.example/rates`,
    rates_as_of: "2026-12-01",
    verified_on: "2026-12-01",
  };
}

const pickBank = product("pick-bank", "Pick Savings", "0.80", "3.30");
const bitMore = product("bit-more", "Bit More Cash", "3.55", "3.80");
const bigYield = product("big-yield", "Big Yield", "4.00", "6.00");

function acct(over: Partial<CashAccountFacts>): CashAccountFacts {
  return {
    id: "00000000-0000-4000-8000-000000000401",
    name: "Savings",
    institution_name: "pick-bank",
    subtype: "savings",
    currency: "USD",
    latest_balance: "4000.00",
    today_balance: "4000.00",
    average_balance: "4000.00",
    balance_days: 90,
    first_transaction: "2024-01-01",
    interest: "0",
    maintenance_fees: "0",
    overdraft_fees: "0",
    chosen_product_id: null,
    ...over,
  };
}

const held = acct({});
const checking = acct({
  id: "00000000-0000-4000-8000-000000000402",
  name: "TOTAL CHECKING",
  institution_name: "Chase",
  subtype: "checking",
  average_balance: "8000.00",
  keep: "1000",
  chosen_product_id: "pick-bank",
});

describe("an option that pays clearly more than the owner's pick", () => {
  it("shows on the account holding the pick, priced on all the cash going there", () => {
    const catalog = parseCatalog({ version: 1, products: [pickBank, bitMore, bigYield] });
    const c = compareProducts(catalog, [held, checking], TODAY);
    const [sav, chk] = c.accounts;
    expect(sav?.holds_choice).toBe(true);
    expect(sav?.alternatives).toEqual([]);
    // 4,000 held plus the 7,000 above the checking floor, at 6.00% instead of 3.30%.
    expect(sav?.worth_a_look).toMatchObject({
      product_id: "big-yield",
      apy: "6.00",
      base_apy: "4.00",
      requires: "a paycheck",
      pick_product_id: "pick-bank",
      pick_apy: "3.30",
      on_balance: "11000.00",
      annual_gain: "297.00",
    });
    expect(chk?.worth_a_look).toBeUndefined();
    // Not money lost: the checking account's move to the pick is all the headline counts.
    expect(c.annual_loss).toBe(chk?.alternatives[0]?.annual_gain);
  });

  it("leaves out an option only a little better than the pick", () => {
    const catalog = parseCatalog({ version: 1, products: [pickBank, bitMore] });
    const [sav] = compareProducts(catalog, [held, checking], TODAY).accounts;
    expect(sav?.worth_a_look).toBeUndefined();
  });

  it("shows on the account whose money goes to the pick before the pick is open", () => {
    const catalog = parseCatalog({ version: 1, products: [pickBank, bigYield] });
    const [chk] = compareProducts(catalog, [checking], TODAY).accounts;
    expect(chk?.worth_a_look).toMatchObject({ product_id: "big-yield", on_balance: "7000.00" });
  });

  it("says nothing when the owner made no pick", () => {
    const catalog = parseCatalog({ version: 1, products: [pickBank, bigYield] });
    const c = compareProducts(catalog, [acct({}), { ...checking, chosen_product_id: null }], TODAY);
    expect(c.accounts.every((a) => a.worth_a_look === undefined)).toBe(true);
  });

  it("leaves out a rate that hasn't been checked in a while", () => {
    const old = { ...bigYield, verified_on: "2026-09-01" };
    const catalog = parseCatalog({ version: 1, products: [pickBank, old] });
    const [sav] = compareProducts(catalog, [held, checking], TODAY).accounts;
    expect(sav?.worth_a_look).toBeUndefined();
  });
});
