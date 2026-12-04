import Big from "big.js";
import { beforeAll, describe, expect, it } from "vitest";
import { SUBMIT, stepsFor } from "../src/actions/actions.js";
import { actedOn } from "../src/misallocation/ledger.js";
import type { SnapshotAccount } from "../src/policy/snapshot.js";
import { cashFund } from "../src/portfolio/brokerage.js";
import { loadSecurityCatalogFile, type SecurityCatalog } from "../src/portfolio/securityCatalog.js";
import { type SpareCashInput, spareCash, withSpareCash } from "../src/portfolio/spareCash.js";
import type { AccountComparison, Alternative, Comparison } from "../src/products/compare.js";
import { regionOf } from "../src/region.js";

const CHASE = "00000000-0000-4000-8000-000000000201";
const SOFI = "00000000-0000-4000-8000-000000000202";
const CASHPLUS = "00000000-0000-4000-8000-000000000203";
const ROBINHOOD = "00000000-0000-4000-8000-000000000204";
const ROTH = "00000000-0000-4000-8000-000000000205";

const BENCHMARK = {
  name: "13-week (3-month) US Treasury bill yield",
  yield: "4.31",
  as_of: "2026-11-30",
  source_url: "https://home.treasury.gov/",
};

let catalog: SecurityCatalog;
beforeAll(async () => {
  catalog = await loadSecurityCatalogFile("catalog/securities.json");
});

function alt(product_id: string, provider: string, name: string, apy: string, gain: string) {
  return {
    product_id,
    provider,
    name,
    apy,
    annual_gain: gain,
    annual_gain_without_conditions: gain,
  } as Alternative;
}

function acct(
  id: string,
  name: string,
  institution: string,
  balance: string,
  apy: string,
  extra: Partial<AccountComparison> = {},
): AccountComparison {
  return {
    account_id: id,
    account_name: name,
    today: balance,
    institution_name: institution,
    subtype: "checking",
    balance,
    balance_basis: "average",
    current: {
      annual_interest: "0",
      annual_fees: "0",
      effective_apy: apy,
      observed_days: 365,
      basis: "",
    },
    alternatives: [],
    chosen_product_id: null,
    ...extra,
  };
}

/** Checking at 0% headed to a picked savings account, and a little in a cash sweep. */
const OWNER: AccountComparison[] = [
  acct(CHASE, "Everyday Checking", "First Bank", "8000.00", "0.00", {
    chosen_product_id: "sofi-savings",
    alternatives: [alt("sofi-savings", "SoFi Bank, N.A.", "SoFi Savings", "3.30", "264.00")],
  }),
  acct(SOFI, "SoFi Savings", "SoFi", "2000.00", "3.30", { holds_choice: true }),
  acct(CASHPLUS, "Vanguard Cash Plus Account", "Vanguard", "10.00", "3.86"),
];

function broker(id: string, name: string, subtype: string, current: string): SnapshotAccount {
  return {
    id,
    name,
    institution_name: "Robinhood",
    type: "investment",
    subtype,
    currency: "USD",
    current,
    available: null,
    balance_as_of: "2026-12-02",
  };
}

function run(over: Partial<SpareCashInput> = {}) {
  const region = regionOf("US");
  const comparison = { accounts: over.comparison?.accounts ?? OWNER } as Comparison;
  // What the shared cash position would say when today's balances equal the averages.
  const buffer = over.buffer === undefined ? new Big("5000") : over.buffer;
  const total = comparison.accounts.reduce((s, a) => s.plus(a.balance), new Big(0));
  return spareCash({
    region,
    comparison,
    cashAccountIds: null,
    buffer,
    aboveBuffer: buffer && total.gt(buffer) ? total.minus(buffer) : new Big(0),
    tolerance: "500",
    debtFirst: false,
    fund: cashFund({
      region,
      catalog,
      secFees: new Map([["SGOV", { expense_ratio: "0.09", as_of: null, source_url: null }]]),
      benchmark: BENCHMARK,
    }),
    benchmark: BENCHMARK,
    brokerages: [
      broker(ROTH, "Roth IRA", "roth", "40000"),
      broker(ROBINHOOD, "Robinhood individual", "brokerage", "20000"),
    ],
    investTowardMix: true,
    ...over,
  });
}

describe("spare_cash", () => {
  it("keeps the buffer at the owner's pick and prices the rest at the Treasury bill fund", () => {
    const r = run();
    expect(r.ran).toBe(true);
    expect(r.spare).toBe("5010.00");
    const f = r.item;
    expect(f).toMatchObject({
      key: "spare_cash",
      detector: "spare_cash",
      category: "securities",
      action: "Move the cash above your buffer to Robinhood individual",
      account_ids: [CHASE, ROBINHOOD],
    });
    // 5,010 × (4.31 − 0.09 − 0)% = 211.42: it goes straight from checking to the fund, and the
    // move to SoFi no longer counts it (withSpareCash), so nothing is counted twice.
    expect(f?.annual_cost).toBe("211.42");
    expect(f?.inputs).toMatchObject({
      spare: "5010.00",
      buffer: "5000.00",
      keep_in: "SoFi Savings",
      bank_apy: "0.00",
      from: [{ account_id: CHASE, amount: "5010.00", apy_now: "0.00", apy_after_move: "3.30" }],
      to: { id: ROBINHOOD, name: "Robinhood individual" },
      alternative: { ticker: "SGOV", yield: "4.22" },
      invest_toward_mix: true,
    });
  });

  it("leaves out the cash a Roth IRA contribution takes first, and says amounts as money", () => {
    const r = run({ setAside: { amount: new Big("3000"), for: "your Roth IRA" } });
    expect(r.spare).toBe("2010.00");
    expect(r.item?.inputs).toMatchObject({
      spare: "2010.00",
      set_aside: { amount: "3000.00", for: "your Roth IRA" },
    });
    expect(r.item?.summary).toMatch(
      /^About \$2,010 of the cash above your \$5,000 buffer, besides the \$3,000 for your Roth IRA, can be invested; it earns about 0% in the bank\./,
    );
    // All of it set aside: nothing is spare.
    expect(run({ setAside: { amount: new Big("6000"), for: "your Roth IRA" } }).item).toBeNull();
  });

  it("takes from an everyday account only what is above what it keeps", () => {
    const [chase, ...rest] = OWNER;
    if (!chase) throw new Error("no checking");
    const r = run({
      comparison: {
        accounts: [{ ...chase, keep: "6000.00", movable: "2000.00" }, ...rest],
      } as Comparison,
    });
    expect(r.item?.inputs).toMatchObject({
      from: [
        { account_id: CHASE, amount: "2000.00" },
        { account_id: SOFI, amount: "2000.00" },
      ],
    });
    // $10 from one more account isn't worth a transfer of its own (decision 0030).
    expect((r.item?.inputs as { from?: unknown[] } | undefined)?.from).toHaveLength(2);
  });

  it("takes from today's balances when the buffer is measured on them", () => {
    const [chase, ...rest] = OWNER;
    if (!chase) throw new Error("no checking");
    // A paycheck landed: 12,000 in checking today, 8,000 on average, 500 kept for checks.
    const r = run({
      comparison: {
        accounts: [{ ...chase, today: "12000.00", keep: "500.00", movable: "7500.00" }, ...rest],
      } as Comparison,
      buffer: new Big("1000"),
      aboveBuffer: new Big("13010"),
      todayOnly: true,
    });
    expect(r.item?.inputs).toMatchObject({
      spare: "13010.00",
      from: [
        { account_id: CHASE, amount: "11500.00" },
        { account_id: SOFI, amount: "1510.00" },
      ],
    });
  });

  it("sends spare cash to the brokerage account the owner picked", () => {
    const other = "00000000-0000-4000-8000-000000000206";
    const r = run({
      brokerages: [
        broker(ROBINHOOD, "Robinhood individual", "brokerage", "20000"),
        broker(other, "Big brokerage", "brokerage", "90000"),
      ],
    });
    expect(r.item?.inputs).toMatchObject({ to: { id: other } });
    const picked = run({
      brokerages: [
        broker(ROBINHOOD, "Robinhood individual", "brokerage", "20000"),
        broker(other, "Big brokerage", "brokerage", "90000"),
      ],
      spareTo: ROBINHOOD,
    });
    expect(picked.item?.inputs).toMatchObject({ to: { id: ROBINHOOD } });
  });

  it("leaves a bank move only for the cash that stays behind", () => {
    const chase = acct(CHASE, "Everyday Checking", "First Bank", "8000.00", "0.00", {
      chosen_product_id: "sofi-savings",
      alternatives: [alt("sofi-savings", "SoFi Bank, N.A.", "SoFi Savings", "3.30", "264.00")],
    });
    const comparison = {
      accounts: [chase, OWNER[1]],
      annual_loss: "264.00",
      monthly_loss: "22.00",
      annual_loss_without_conditions: "264.00",
    } as Comparison;
    const to = { name: "Robinhood individual" };
    const part = withSpareCash(comparison, {
      from: [{ account_id: CHASE, amount: "6000.00" }],
      to,
    });
    expect(part.accounts[0]?.alternatives[0]?.annual_gain).toBe("66.00");
    expect(part.accounts[0]?.to_brokerage).toEqual({
      amount: "6000.00",
      to: "Robinhood individual",
    });
    expect(part.annual_loss).toBe("66.00");
    const all = withSpareCash(comparison, { from: [{ account_id: CHASE, amount: "9000.00" }], to });
    expect(all.accounts[0]?.alternatives).toEqual([]);
    expect(all.annual_loss).toBe("0.00");
    expect(withSpareCash(comparison, null)).toBe(comparison);
  });

  it("counts what stays behind from today's balance, not the higher average", () => {
    // Average $15,000 (movable $14,500 above a $500 keep), but only $11,264 there today, all of
    // it above the keep heading to the brokerage: no bank move is left for this account.
    const chase = acct(CHASE, "Everyday Checking", "First Bank", "15000.00", "0.00", {
      today: "11264.00",
      keep: "500.00",
      movable: "14500.00",
      chosen_product_id: "sofi-savings",
      alternatives: [alt("sofi-savings", "SoFi Bank, N.A.", "SoFi Savings", "3.30", "478.50")],
    });
    const comparison = {
      accounts: [chase, OWNER[1]],
      annual_loss: "478.50",
      monthly_loss: "39.88",
      annual_loss_without_conditions: "478.50",
    } as Comparison;
    const out = withSpareCash(comparison, {
      from: [{ account_id: CHASE, amount: "10764.00" }],
      to: { name: "Robinhood individual" },
    });
    expect(out.accounts[0]?.alternatives).toEqual([]);
    expect(out.annual_loss).toBe("0.00");
  });

  it("says nothing while the cash above the buffer is within the tolerance", () => {
    const r = run({ buffer: new Big("10000") });
    expect(r.ran).toBe(true);
    expect(r.spare).toBe("10.00");
    expect(r.item).toBeNull();
  });

  it("leaves spare cash to debt when an extra payment claims it", () => {
    expect(run({ debtFirst: true })).toMatchObject({ ran: false, item: null });
  });

  it("doesn't run without a buffer or a yardstick", () => {
    expect(run({ buffer: null }).ran).toBe(false);
    expect(run({ benchmark: null }).ran).toBe(false);
  });

  it("leaves money where the bank already pays what the fund would", () => {
    const r = run({
      comparison: {
        accounts: [acct(SOFI, "High Savings", "Somebank", "20000", "4.50")],
      } as Comparison,
    });
    expect(r.spare).toBe("15000.00");
    expect(r.item).toBeNull();
  });

  it("names opening a brokerage when the owner has only retirement accounts", () => {
    const r = run({ brokerages: [broker(ROTH, "Roth IRA", "roth", "40000")] });
    expect(r.item?.action).toBe("Move the cash above your buffer to a brokerage account");
    expect(r.item?.inputs.to).toBeNull();
  });

  it("counts as acted on once most of the spare cash left the bank", () => {
    const row = {
      detector: "spare_cash",
      inputs: { spare: "5010.00" },
      accountIds: [CHASE],
      productId: null,
    };
    const holdings = { card_ids: [], cash_institutions: [] };
    expect(actedOn(row, { ...holdings, spare_cash: "400.00" })).toBe(true);
    expect(actedOn(row, { ...holdings, spare_cash: "5000.00" })).toBe(false);
    expect(actedOn(row, holdings)).toBe(false);
  });

  it("drafts steps that keep the buffer in the bank and invest the rest toward the mix", () => {
    const f = run().item;
    const steps = stepsFor(
      { detector: "spare_cash", inputs: f?.inputs, accountIds: f?.account_ids } as Parameters<
        typeof stepsFor
      >[0],
      () => null,
    );
    expect(steps).toEqual([
      {
        text: "Move about $5,010 from Everyday Checking to Robinhood individual. What stays covers your $5,000 buffer: $2,990 in Everyday Checking and $2,000 in SoFi Savings",
        by: "agent",
        needs_you: "Two-factor code",
      },
      {
        text: "In Robinhood individual, invest it the way the new-money action splits each paycheck, and buy SGOV with any part you want to keep as cash",
        by: "agent",
        needs_you: SUBMIT,
      },
    ]);
  });
});
