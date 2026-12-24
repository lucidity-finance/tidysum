import Big from "big.js";
import { describe, expect, it } from "vitest";
import { newMoneyDraft, stepsFor } from "../src/actions/actions.js";
import { evaluatePolicy } from "../src/policy/engine.js";
import { PolicySchema, parsePolicy } from "../src/policy/policy.js";
import type { Snapshot, SnapshotAccount, SnapshotHolding } from "../src/policy/snapshot.js";
import { applyStyle, changesBetween, glance, listStyles } from "../src/policy/styles.js";
import { allocationForPage, buildAllocationReport } from "../src/portfolio/allocation.js";
import { brokerageFindings } from "../src/portfolio/brokerage.js";
import { cashElsewhere, freeToInvest } from "../src/portfolio/freeToInvest.js";
import { loadSecurityCatalogFile } from "../src/portfolio/securityCatalog.js";
import { regionOf } from "../src/region.js";
import { backdoorConduit, type IraYear } from "../src/retirement/ira.js";

const BANK = "00000000-0000-4000-8000-000000000001";
const BROKER = "00000000-0000-4000-8000-000000000002";
const ROTH = "00000000-0000-4000-8000-000000000003";
const TRAD = "00000000-0000-4000-8000-000000000004";
const PLAN = "00000000-0000-4000-8000-000000000005";
const TODAY = "2026-12-24";

const catalog = await loadSecurityCatalogFile("catalog/securities.json");

const account = (
  id: string,
  name: string,
  type: string,
  subtype: string,
  current: string | null = null,
): SnapshotAccount => ({
  id,
  name,
  type,
  subtype,
  currency: "USD",
  current,
  available: current,
  balance_as_of: null,
  institution_name: "Robinhood",
});

const holding = (
  account_id: string,
  ticker: string | null,
  type: string,
  value: string,
): SnapshotHolding => ({
  account_id,
  security_id: `${account_id}-${ticker}`,
  ticker_symbol: ticker,
  security_name: ticker,
  is_cash_equivalent: type === "cash",
  security_type: type,
  institution_value: value,
  cost_basis: null,
});

const snapshot: Snapshot = {
  today: TODAY,
  currency: "USD",
  country: "US",
  investing_enabled: true,
  accounts: [
    account(BANK, "Savings", "depository", "savings", "7000.00"),
    account(BROKER, "Individual", "investment", "brokerage"),
    account(ROTH, "Roth IRA", "investment", "roth"),
    account(TRAD, "Traditional IRA", "investment", "ira"),
    account(PLAN, "401(k)", "investment", "401k"),
  ],
  liabilities: [],
  holdings: [
    holding(BROKER, "NVDA", "equity", "20000.00"),
    holding(BROKER, "CUR:USD", "cash", "1500.00"),
    holding(BROKER, "VMFXX", "cash", "500.00"),
    holding(ROTH, "SGOV", "etf", "7600.00"),
    holding(ROTH, "CUR:USD", "cash", "0.40"),
    holding(TRAD, "CUR:USD", "cash", "7500.00"),
    holding(PLAN, "CUR:USD", "cash", "300.00"),
  ],
  spending: [],
};

const base = parsePolicy({
  version: 1,
  style: { id: "adviser_standard", age: 35 },
  cash: { buffer: { amount: "5000.00" } },
  allocation: {
    buckets: {
      us_stocks: { target: "0.54", tickers: ["VOO"], security_types: ["equity"] },
      intl_stocks: { target: "0.36", tickers: ["VXUS"] },
      bonds_and_cash: { target: "0.10", tickers: ["BND"], cash_equivalents: true },
    },
  },
}).policy;
const mine = parsePolicy({ ...base, style: undefined, preferences: { own_picks: true } }).policy;

describe("owners who pick their own investments", () => {
  it("shows the mix with no target, drift, split or moves", () => {
    const before = buildAllocationReport(base, snapshot, catalog);
    const r = buildAllocationReport(mine, snapshot, catalog);
    if ("empty" in r || "empty" in before) throw new Error("no report");
    expect(before).toMatchObject({ own_picks: false, rebalance: true });
    expect(r).toMatchObject({
      own_picks: true,
      rebalance: false,
      moves: [],
      new_money: { basis: "own_picks", catch_up: null, split: [] },
    });
    expect(r.buckets.map((b) => [b.target, b.drift, b.status])).toEqual([
      [null, null, "ok"],
      [null, null, "ok"],
      [null, null, "ok"],
    ]);
    expect(r.buckets.map((b) => b.current)).toEqual(before.buckets.map((b) => b.current));
    expect(newMoneyDraft({ state: "ready", ...before })).not.toBeNull();
    expect(newMoneyDraft({ state: "ready", ...r })).toBeNull();
    expect(evaluatePolicy(base, snapshot, catalog).some((f) => f.check === "allocation")).toBe(
      true,
    );
    expect(evaluatePolicy(mine, snapshot, catalog).some((f) => f.check === "allocation")).toBe(
      false,
    );
  });

  it("finds the cash that is free to invest and says where it is", () => {
    const r = freeToInvest(mine, snapshot, catalog, {
      planAccountIds: [PLAN],
      skip: (a) => a.id === TRAD,
      bankClaimed: new Big("400"),
    });
    // The settlement fund counts with the account's cash; the plan, the backdoor's IRA and a few
    // cents don't count.
    expect(r).toEqual({
      total: "11200.00",
      currency: "USD",
      places: [
        {
          account_id: ROTH,
          name: "Roth IRA",
          institution: "Robinhood",
          amount: "7600.00",
          kind: "cash_fund",
          fund: "SGOV",
        },
        {
          account_id: BROKER,
          name: "Individual",
          institution: "Robinhood",
          amount: "2000.00",
          kind: "cash",
          fund: null,
        },
        {
          account_id: null,
          name: "Bank cash above your buffer",
          institution: null,
          amount: "1600.00",
          kind: "bank",
          fund: null,
        },
      ],
    });
    const inDebt = freeToInvest(mine, snapshot, catalog, { bankClaimed: "all" });
    expect(inDebt.places.some((p) => p.kind === "bank")).toBe(false);
  });

  it("shows all the cash outside the bank, by the amounts free to invest uses", () => {
    const wallet = account(
      "00000000-0000-4000-8000-000000000006",
      "PayPal",
      "depository",
      "paypal",
      "100.00",
    );
    const s = { ...snapshot, accounts: [...snapshot.accounts, wallet] };
    const skip = (a: SnapshotAccount) => a.id === TRAD;
    const r = cashElsewhere(s, catalog, {
      planAccountIds: [PLAN],
      backdoor: new Set([TRAD]),
      bankIds: new Set([BANK]),
    });
    // Backdoor Roth money is cash though not free to invest; the workplace plan and the bank
    // account listed above it are left out.
    expect(r.total).toBe("17200.00");
    expect(r.places.map((p) => [p.account_id, p.amount, p.kind, p.to_roth])).toEqual([
      [ROTH, "7600.00", "cash_fund", false],
      [TRAD, "7500.00", "cash", true],
      [BROKER, "2000.00", "cash", false],
      [wallet.id, "100.00", "wallet", false],
    ]);
    expect(JSON.stringify(r)).not.toContain("SGOV");
    const free = freeToInvest(mine, s, catalog, { planAccountIds: [PLAN], skip });
    for (const p of free.places.filter((x) => x.kind !== "bank"))
      expect(r.places.find((x) => x.account_id === p.account_id)?.amount).toBe(p.amount);
  });

  it("shows two cash funds in one account as one line of cash", () => {
    const funds = [
      holding(BROKER, "SGOV", "etf", "200.00"),
      holding(BROKER, "VMFXX", "etf", "100.00"),
    ];
    const s = { ...snapshot, holdings: funds };
    expect(cashElsewhere(s, catalog).places).toMatchObject([
      { account_id: BROKER, amount: "300.00", kind: "cash_fund" },
    ]);
  });

  it("leaves out what a bank account keeps on purpose", () => {
    const bank = (keep: string | null) =>
      freeToInvest(mine, snapshot, catalog, { keeps: new Map([[BANK, keep]]) }).places.find(
        (p) => p.kind === "bank",
      )?.amount;
    expect(bank(null)).toBe("2000.00");
    expect(bank("1200.00")).toBe("800.00");
    expect(bank("2000.00")).toBeUndefined();
  });

  it("pays a margin loan back before calling the account's cash fund free", () => {
    const places = (owed: string) =>
      freeToInvest(
        mine,
        {
          ...snapshot,
          holdings: [
            holding(BROKER, "SGOV", "etf", "10000.00"),
            holding(BROKER, "CUR:USD", "cash", owed),
          ],
        },
        catalog,
      ).places.filter((p) => p.account_id === BROKER);
    expect(places("-8000.00")).toMatchObject([{ kind: "cash_fund", amount: "2000.00" }]);
    expect(places("-12000.00")).toEqual([]);
  });

  it("tells backdoor Roth money from an old rollover IRA", () => {
    const year = (tax_year: number, traditional: string): IraYear => ({
      tax_year,
      roth_contributed: "0",
      traditional_contributed: traditional,
      converted: "0",
      as_of: TODAY,
    });
    const conduit = (balance: string, years: Map<number, IraYear>) =>
      backdoorConduit({
        today: TODAY,
        accounts: snapshot.accounts.map((a) =>
          a.id === TRAD ? { ...a, current: balance, available: balance } : a,
        ),
        holdings: snapshot.holdings,
        planAccountIds: [PLAN],
        years,
      });
    expect(conduit("7500.00", new Map([[2026, year(2026, "7500")]]))).toBe(TRAD);
    expect(conduit("60000.00", new Map([[2025, year(2025, "7000")]]))).toBeNull();
    expect(conduit("7500.00", new Map())).toBeNull();
  });

  it("gives the page the places without naming a fund, and only for these owners", () => {
    const free = freeToInvest(mine, snapshot, catalog);
    const page = (policy: typeof mine) => {
      const r = buildAllocationReport(policy, snapshot, catalog);
      if ("empty" in r) throw new Error("no report");
      return allocationForPage({ state: "ready", ...r, free_to_invest: free });
    };
    expect(page(mine)).toMatchObject({ own_picks: true, free_to_invest: { total: free.total } });
    expect(JSON.stringify(page(mine))).not.toContain("SGOV");
    expect(page(base)).not.toHaveProperty("free_to_invest");
  });

  it("prices idle brokerage cash without naming a fund, and finds no drift", () => {
    const run = (policy: typeof mine) =>
      brokerageFindings({
        today: TODAY,
        region: regionOf("US"),
        snapshot,
        policy,
        catalog,
        secFees: new Map(),
        benchmark: {
          name: "13-week (3-month) US Treasury bill yield",
          yield: "4.26",
          as_of: TODAY,
          source_url: "https://home.treasury.gov/",
        },
        memberships: [],
        planAccountIds: [PLAN],
      });
    const idle = (policy: typeof mine) =>
      run(policy).items.find((m) => m.key === `brokerage_cash:${BROKER}`);
    const was = idle(base);
    const now = idle(mine);
    if (!was || !now) throw new Error("no finding");
    expect(now.annual_cost).toBe(was.annual_cost);
    expect(was.summary).toContain("SGOV");
    expect(now.summary).toContain("is free to invest");
    expect(`${now.summary} ${now.action}`).not.toMatch(/SGOV|target|mix/);
    expect(run(base).ran).toContain("allocation_drift");
    expect(run(mine).ran).not.toContain("allocation_drift");

    const steps = stepsFor(
      {
        detector: "brokerage_cash",
        accountIds: [BROKER],
        inputs: now.inputs,
        action: now.action,
      } as unknown as Parameters<typeof stepsFor>[0],
      () => "Individual",
      true,
    );
    expect(steps.map((s) => s.by)).toEqual(["you", "agent"]);
    expect(JSON.stringify(steps)).not.toMatch(/SGOV|new-money/);
  });

  it("is dropped by a style with a mix, and kept by one without", () => {
    expect(glance(mine).mix).toBeNull();
    expect(listStyles(mine)).toMatchObject({ current: null, own_picks: true });
    const back = applyStyle(mine, "adviser_standard", { age: 35 });
    expect(back).not.toHaveProperty("preferences");
    expect(parsePolicy(back).versionId).toBe(
      parsePolicy(PolicySchema.parse(JSON.parse(JSON.stringify(back)))).versionId,
    );
    expect(changesBetween(mine, back)).toContainEqual({
      rule: "Target mix",
      from: "none, you pick your own investments",
      to: "54% US stocks, 36% international stocks, 10% bonds and cash",
    });
    expect(applyStyle(mine, "safety_first").preferences).toEqual({ own_picks: true });
  });
});
