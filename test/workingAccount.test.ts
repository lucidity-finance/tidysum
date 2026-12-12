import Big from "big.js";
import { describe, expect, it } from "vitest";
import { stepsFor } from "../src/actions/actions.js";
import { parseCatalog } from "../src/products/catalog.js";
import { type CashAccountFacts, compareProducts } from "../src/products/compare.js";

// An everyday account kept open on purpose (src/accounts.ts): its job keeps a floor, what its bank
// needs to waive the monthly fee or what the bills drawn from it need. Tidysum suggests moving only
// what is above it, and never closing the account.

const TODAY = "2026-12-03";
const catalog = parseCatalog({
  version: 1,
  products: [
    {
      id: "pay-bank",
      provider: "PayBank, N.A.",
      institutions: ["paybank"],
      name: "PayBank Savings",
      kind: "savings",
      insurance: "FDIC",
      apy: [{ from: "0", apy: "0.50" }],
      conditional_apy: {
        apy: [{ from: "0", apy: "3.30" }],
        requires: "Eligible Direct Deposit",
        direct_deposit_enough: true,
      },
      monthly_fee: "0",
      overdraft_fees: false,
      source_url: "https://paybank.example/rates",
      rates_as_of: "2026-12-01",
      verified_on: "2026-12-01",
    },
    {
      id: "fee-bank",
      provider: "Fee Bank",
      institutions: ["fee bank"],
      name: "Fee Bank Savings",
      kind: "savings",
      insurance: "FDIC",
      apy: [{ from: "0", apy: "4.00" }],
      monthly_fee: "5",
      overdraft_fees: false,
      source_url: "https://feebank.example/rates",
      rates_as_of: "2026-12-01",
      verified_on: "2026-12-01",
    },
  ],
});

function checking(over: Partial<CashAccountFacts> = {}): CashAccountFacts {
  return {
    id: "00000000-0000-4000-8000-000000000301",
    name: "TOTAL CHECKING",
    institution_name: "Chase",
    subtype: "checking",
    currency: "USD",
    latest_balance: "11300.00",
    today_balance: "11300.00",
    average_balance: "10000.00",
    balance_days: 90,
    first_transaction: "2024-01-01",
    interest: "0",
    maintenance_fees: "0",
    overdraft_fees: "0",
    chosen_product_id: "pay-bank",
    ...over,
  };
}

describe("an everyday account that keeps a floor", () => {
  it("compares only what is above the floor, and keeps its own fees out of it", () => {
    const [kept] = compareProducts(catalog, [checking({ keep: "1500" })], TODAY).accounts;
    expect(kept).toMatchObject({ keep: "1500.00", movable: "8500.00", balance: "10000.00" });
    // The owner's pick leads, priced on the 8,500 above the floor at its direct-deposit rate.
    expect(kept?.alternatives[0]).toMatchObject({
      product_id: "pay-bank",
      apy: "3.30",
      annual_interest: "280.50",
      annual_fees: "0.00",
      annual_gain: "280.50",
    });
    // Moving part of an account that stays open adds no monthly fee of the new bank's either.
    expect(kept?.alternatives.find((a) => a.product_id === "fee-bank")).toMatchObject({
      annual_fees: "0.00",
      annual_gain: "340.00",
    });
  });

  it("is compared whole without a floor, as before", () => {
    const [whole] = compareProducts(catalog, [checking()], TODAY).accounts;
    expect(whole?.keep).toBeUndefined();
    expect(whole?.alternatives[0]).toMatchObject({ product_id: "pay-bank", annual_gain: "330.00" });
  });

  it("suggests nothing while the balance is at or under the floor", () => {
    const [low] = compareProducts(
      catalog,
      [checking({ keep: "12000", average_balance: "10000.00" })],
      TODAY,
    ).accounts;
    expect(low).toMatchObject({ movable: "0.00", alternatives: [] });
    expect(low?.skipped).toBeUndefined();
  });

  it("leaves what the interest it earns on the part that moves out of the gain", () => {
    // 1% observed on 10,000 is 100 a year; the 8,500 that moves stops earning 85 of it.
    const [paying] = compareProducts(
      catalog,
      [checking({ keep: "1500", interest: "100" })],
      TODAY,
    ).accounts;
    expect(new Big(paying?.alternatives[0]?.annual_gain ?? 0).toFixed(2)).toBe("195.50");
  });

  it("moves only what is above the floor in the action's last step", () => {
    const steps = stepsFor(
      {
        detector: "deposit_rate",
        accountIds: ["00000000-0000-4000-8000-000000000301"],
        inputs: {
          balance: "10000.00",
          keep: "1500.00",
          movable: "8500.00",
          alternative: { provider: "PayBank, N.A.", name: "PayBank Savings", requires: null },
        },
      } as unknown as Parameters<typeof stepsFor>[0],
      () => "TOTAL CHECKING",
    );
    expect(steps.at(-1)?.text).toBe(
      "Move about $8,500 from TOTAL CHECKING into it, leaving the $1,500 TOTAL CHECKING keeps",
    );
  });
});
