import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { cashPosition } from "../policy/cash.js";
import type { Policy } from "../policy/policy.js";
import { readSnapshot, type Snapshot, type SnapshotHolding } from "../policy/snapshot.js";
import { loadActivePolicy } from "../policy/store.js";
import { fundMarket } from "../region.js";
import { type FreeToInvest, readFreeToInvest } from "./freeToInvest.js";
import {
  BANK_CASH_ID,
  hasCashBucket,
  investableHoldings,
  sleevePosition,
  splitSleeve,
} from "./investable.js";
import type { Overlap } from "./overlap.js";
import { classMix, type SecurityCatalog, targetDateMix } from "./securityCatalog.js";

export { manualAsHoldings } from "./investable.js";

// How the user's investments are split across the policy's buckets, how far each is from its
// target, and where new money should go to close the gap without selling (the recommendation).
// The moves that would rebalance now by selling are kept for agents to discuss when asked.
// Investment advice, so it only runs for users with investing enabled (decision 0003).
//
// The report is in percentages: shares of the portfolio, percentage points of drift, and the
// share of a position to sell. Percentages are enough to act on in a brokerage, and Tidysum is
// calm by design, so amounts are left out unless the person turned them on
// (app_user.show_investment_amounts); then `amounts` carries what each bucket holds.

type Allocation = NonNullable<Policy["allocation"]>;
type Bucket = Allocation["buckets"][string];

/** Plaid investment subtypes where selling realizes no taxable gain. */
const TAX_ADVANTAGED = new Set([
  "401a",
  "401k",
  "403b",
  "457b",
  "529",
  "education savings account",
  "health reimbursement arrangement",
  "hsa",
  "ira",
  "keogh",
  "lira",
  "lrif",
  "lrsp",
  "non-taxable brokerage account",
  "pension",
  "prif",
  "profit sharing plan",
  "qshr",
  "rdsp",
  "resp",
  "retirement",
  "rlif",
  "roth",
  "roth 401k",
  "rrif",
  "rrsp",
  "sarsep",
  "sep ira",
  "simple ira",
  "tfsa",
  "thrift savings plan",
]);

/**
 * Plan names that mark a retirement account whatever subtype the institution reports: a 401(k)
 * recordkeeper may call the plan a "stock plan" or "profit sharing plan". UK ISAs and SIPPs,
 * Canadian TFSAs, RRSPs and FHSAs and the French PEA are tax-sheltered the same way.
 */
const RETIREMENT_NAME =
  /\b(401\s*\(?k\)?|403\s*\(?b\)?|457\s*\(?b\)?|ira|roth|retirement|pension|thrift|hsa|isa|sipp|tfsa|rrsp|fhsa|pea)\b/i;

export function isTaxAdvantaged(a: {
  subtype: string | null;
  name: string;
  official_name?: string | null;
}): boolean {
  return (
    TAX_ADVANTAGED.has(a.subtype ?? "") ||
    RETIREMENT_NAME.test(a.name) ||
    RETIREMENT_NAME.test(a.official_name ?? "")
  );
}

/** Moves smaller than this many points are rounding noise. */
const MIN_MOVE_POINTS = new Big("0.5");

const ZERO = new Big(0);
const pct = (fraction: Big) => fraction.times(100).toFixed(1);

/** The asset classes a bucket holds: its own list, or the classes in its name. */
export function bucketClasses(name: string, bucket: Bucket): string[] {
  return bucket.asset_classes ?? name.split("_and_");
}

export interface Classified {
  holding: SnapshotHolding;
  /** The share of this holding counted in each bucket. */
  parts: { bucket: string; fraction: Big }[];
  /** The share no bucket covers. */
  unclassified: Big;
  via:
    | "manual"
    | "policy"
    | "catalog"
    | "plan_lineup"
    | "target_date"
    | "cash_equivalent"
    | "security_type"
    | null;
}

/**
 * Puts each holding in buckets. In order: a ticker the policy lists; the catalog's split by asset
 * class (a global fund lands partly in US and partly in international stocks); a workplace-plan
 * fund by its recorded lineup mix; a target-date fund by the year in its name; a cash equivalent; then the Plaid security type a bucket names
 * as a fallback. `year` is the current year, for target-date funds.
 */
export function classifyHoldings(
  allocation: Allocation,
  holdings: SnapshotHolding[],
  catalog?: SecurityCatalog,
  year: number = new Date().getUTCFullYear(),
): Classified[] {
  const buckets = Object.entries(allocation.buckets);
  const byTicker = new Map(catalog?.securities.map((s) => [s.ticker, s]) ?? []);
  const cashBucket =
    buckets.find(([, b]) => b.cash_equivalents)?.[0] ??
    buckets.find(([name, b]) => bucketClasses(name, b).includes("cash"))?.[0];
  const bucketFor = (cls: string) =>
    buckets.find(([name, b]) => bucketClasses(name, b).includes(cls))?.[0] ??
    (cls === "cash" ? cashBucket : undefined);

  return holdings.map((h): Classified => {
    const ticker = h.ticker_symbol?.toUpperCase();
    const whole = (bucket: string, via: Classified["via"]): Classified => ({
      holding: h,
      parts: [{ bucket, fraction: new Big(1) }],
      unclassified: ZERO,
      via,
    });
    const split = (mix: Record<string, Big.BigSource>, via: Classified["via"]): Classified => {
      const parts = new Map<string, Big>();
      let unclassified = ZERO;
      for (const [cls, share] of Object.entries(mix)) {
        const bucket = bucketFor(cls);
        if (bucket) parts.set(bucket, (parts.get(bucket) ?? ZERO).plus(share));
        else unclassified = unclassified.plus(share);
      }
      return {
        holding: h,
        parts: [...parts].map(([bucket, fraction]) => ({ bucket, fraction })),
        unclassified,
        via,
      };
    };
    if (h.asset_class) return split({ [h.asset_class]: 1 }, "manual");
    const listed = buckets.find(
      ([, b]) => ticker && b.tickers.some((t) => t.toUpperCase() === ticker),
    );
    if (listed) return whole(listed[0], "policy");
    const known = ticker ? byTicker.get(ticker) : undefined;
    if (known) return split(classMix(known.mix), "catalog");
    if (h.plan_mix) return split(classMix(h.plan_mix), "plan_lineup");
    const dated = targetDateMix(catalog, h.security_name, year);
    if (dated) return split(dated, "target_date");
    if ((h.is_cash_equivalent || h.security_type === "cash") && cashBucket) {
      return whole(cashBucket, "cash_equivalent");
    }
    const typed = buckets.find(
      ([, b]) => h.security_type && (b.security_types as string[]).includes(h.security_type),
    );
    if (typed) return whole(typed[0], "security_type");
    return { holding: h, parts: [], unclassified: new Big(1), via: null };
  });
}

export interface AllocationBucket {
  key: string;
  label: string;
  /** The asset classes it holds, from catalog/securities.json. */
  classes: string[];
  /** Percent of the classified portfolio, like "41.2". */
  current: string;
  /** Null when the owner picks their own investments: there is no target. */
  target: string | null;
  /** Percentage points off target; negative is under. Null without a target. */
  drift: string | null;
  status: "ok" | "over" | "under";
  /** The biggest holdings counted here, with the percent of the portfolio each adds. */
  holdings: { ticker: string | null; name: string | null; percent: string }[];
}

export interface Sell {
  ticker: string | null;
  name: string | null;
  account_id: string;
  account_name: string;
  tax_advantaged: boolean;
  /** Share of this position to sell, like "35". */
  percent_of_position: string;
  /** Gain or loss on the position in percent of cost, when the brokerage reports cost basis. */
  gain: string | null;
}

export interface Move {
  from: string;
  to: string;
  /** Percentage points of the portfolio to move. */
  points: string;
  sell: Sell[];
  /** Points of the move no single-bucket position covers; sell from other holdings. */
  uncovered: string;
  buy: { ticker: string; name: string | null; held: boolean } | null;
}

/**
 * Where new money (paychecks) should go so the mix moves toward the target without selling
 * anything. While some buckets are under target, contributions go only to them, split so they
 * all reach their targets together; after that, contributions follow the targets.
 */
export interface NewMoney {
  /** own_picks: the owner decides what to buy, so there is no split. */
  basis: "catch_up" | "target" | "own_picks";
  /**
   * How much new money closing the gap takes, as a percent of today's portfolio, like "39".
   * Null when it can't be closed by contributions alone or there is no gap.
   */
  catch_up: string | null;
  /** Whole percents of each contribution, adding up to 100. */
  split: { bucket: string; percent: string; buy: Move["buy"] }[];
  /** The policy's cap on one bucket's share of a contribution, like "0.6", when it has one. */
  max_share?: string;
  /**
   * Buckets new money never buys (taxable_new_money: false), like bonds kept in a 401(k): other
   * accounts fill them. Present only when there are some.
   */
  kept_out?: string[];
}

/** Whole percents that add up to 100, by largest remainder. */
function wholePercents(shares: Big[]): number[] {
  const total = shares.reduce((s, x) => s.plus(x), ZERO);
  if (total.lte(0)) return shares.map(() => 0);
  const raw = shares.map((x) => x.div(total).times(100));
  const floors = raw.map((x) => Number(x.round(0, Big.roundDown)));
  let left = 100 - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((x, i) => ({ i, rem: x.minus(floors[i] ?? 0) }))
    .sort((a, b) => b.rem.cmp(a.rem));
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] = (floors[i] ?? 0) + 1;
    left--;
  }
  return floors;
}

/**
 * Caps each bucket's share of a contribution at `cap`, handing the excess to the buckets below
 * the cap in proportion to their targets, so no single bucket takes all of every paycheck.
 */
export function capShares(
  rows: { key: string; share: Big }[],
  targets: { key: string; target: Big }[],
  cap: Big,
): { key: string; share: Big }[] {
  const total = rows.reduce((s, r) => s.plus(r.share), ZERO);
  if (total.lte(0)) return rows;
  const share = new Map(targets.map((t) => [t.key, ZERO]));
  for (const r of rows) share.set(r.key, r.share.div(total));
  const capped = new Set<string>();
  for (let i = 0; i < targets.length; i++) {
    let excess = ZERO;
    for (const [key, s] of share) {
      if (s.gt(cap)) {
        excess = excess.plus(s.minus(cap));
        share.set(key, cap);
        capped.add(key);
      }
    }
    if (excess.lte(0)) break;
    const takers = targets.filter((t) => !capped.has(t.key) && t.target.gt(0));
    const weight = takers.reduce((s, t) => s.plus(t.target), ZERO);
    if (weight.lte(0)) break;
    for (const t of takers) {
      share.set(t.key, (share.get(t.key) ?? ZERO).plus(excess.times(t.target).div(weight)));
    }
  }
  return targets.map((t) => ({ key: t.key, share: share.get(t.key) ?? ZERO }));
}

export function newMoneySplit(
  weights: { key: string; target: Big; weight: Big }[],
  buyFor: (key: string) => Move["buy"],
  /** The most of each contribution one bucket may take, like 0.6; none means no cap. */
  maxShare?: Big,
): NewMoney {
  const result = newMoneyUncapped(weights, buyFor, maxShare);
  return maxShare ? { ...result, max_share: maxShare.toString() } : result;
}

/**
 * new_money.catch_up before rounding: the new money, as a share of today's portfolio, that brings
 * every underweight bucket to its target. Null when there is no gap or contributions can't close it.
 */
function catchUpShare(weights: { target: Big; weight: Big }[]): Big | null {
  const under = weights.filter((w) => w.target.minus(w.weight).gte(MIN_MOVE_POINTS.div(100)));
  const targets = under.reduce((s, w) => s.plus(w.target), ZERO);
  if (under.length === 0 || targets.gte(1)) return null;
  const gap = under.reduce((s, w) => s.plus(w.target.minus(w.weight)), ZERO);
  return gap.div(new Big(1).minus(targets));
}

function newMoneyUncapped(
  weights: { key: string; target: Big; weight: Big }[],
  buyFor: (key: string) => Move["buy"],
  maxShare?: Big,
): NewMoney {
  const minGap = MIN_MOVE_POINTS.div(100);
  const under = weights.filter((w) => w.target.minus(w.weight).gte(minGap));
  // The cap is for catching up; once on target, contributions simply follow the targets.
  const shape = (uncapped: { key: string; share: Big }[], capped = true) => {
    const rows = maxShare && capped ? capShares(uncapped, weights, maxShare) : uncapped;
    const kept = rows.filter((r) => r.share.gt(0));
    const whole = wholePercents(kept.map((r) => r.share));
    return kept
      .map((r, i) => ({ bucket: r.key, percent: String(whole[i] ?? 0), buy: buyFor(r.key) }))
      .filter((r) => r.percent !== "0");
  };
  if (under.length === 0) {
    return {
      basis: "target",
      catch_up: null,
      split: shape(
        weights.map((w) => ({ key: w.key, share: w.target })),
        false,
      ),
    };
  }
  const targets = under.reduce((s, w) => s.plus(w.target), ZERO);
  const gap = under.reduce((s, w) => s.plus(w.target.minus(w.weight)), ZERO);
  if (targets.gte(1)) {
    // Every bucket that holds anything is meant to hold nothing: only selling closes the gap.
    return {
      basis: "catch_up",
      catch_up: null,
      split: shape(under.map((w) => ({ key: w.key, share: w.target.minus(w.weight) }))),
    };
  }
  // New money n (a share of today's portfolio) brings each underweight bucket to its target
  // when t(1 + n) - w goes to it, which sums to n when n = gap / (1 - their targets).
  const n = gap.div(new Big(1).minus(targets));
  return {
    basis: "catch_up",
    catch_up: n.times(100).toFixed(0),
    split: shape(
      under.map((w) => ({ key: w.key, share: w.target.times(n.plus(1)).minus(w.weight) })),
    ),
  };
}

export interface SleeveSummary {
  /** Percent of investable assets, like "5.0". */
  cap: string;
  current: string;
  /** Points left under the cap; "0.0" when at or over it. */
  room: string;
  over: boolean;
  /** What the sleeve holds, with the percent of investable assets each is. */
  holdings: { ticker: string | null; name: string | null; percent: string }[];
}

export function sleeveSummary(policy: Policy, snapshot: Snapshot): SleeveSummary | null {
  const p = sleevePosition(policy, snapshot);
  if (!p) return null;
  const room = p.cap.minus(p.share);
  return {
    cap: pct(p.cap),
    current: pct(p.share),
    room: pct(room.gt(0) ? room : ZERO),
    over: p.share.gt(p.cap),
    holdings: p.investable.gt(0)
      ? topBySecurity(
          p.holdings.map((h) => ({ h, value: new Big(h.institution_value) })),
          p.investable,
          20,
        )
      : [],
  };
}

export interface AllocationReport {
  as_of: string;
  /**
   * The owner picks their own investments (decision 0043): the mix is shown as it is, with no
   * target, drift, split of new money or moves.
   */
  own_picks: boolean;
  drift_band: string;
  /** Whether any bucket is outside the drift band. */
  rebalance: boolean;
  buckets: AllocationBucket[];
  /** What to do with new money: the recommendation, since it needs no selling. */
  new_money: NewMoney;
  /** Selling to rebalance now, for when the owner asks; the page doesn't offer it. */
  moves: Move[];
  /** Percent of holdings no bucket covers; they're left out of the percentages above. */
  unclassified: {
    percent: string;
    holdings: { ticker: string | null; name: string | null; percent: string }[];
  };
  /** Positions left out because they are another account counted a second time. */
  counted_once: Overlap[];
  /** How bank cash is counted: the buffer stays out, cash above it is in the mix. */
  bank_cash: BankCash;
  /**
   * The research sleeve against its cap, in percent of investable assets; null when the policy
   * has none. Its positions are left out of the buckets above.
   */
  sleeve: SleeveSummary | null;
  concentration: {
    /** Percent of all holdings in individual stocks. */
    single_stocks: string;
    largest: { ticker: string | null; name: string | null; percent: string }[];
  };
  notes: string[];
  /** Money amounts, in the user's currency; only when they asked to see them. */
  amounts?: AllocationAmounts;
}

/** What the mix holds in money. Decimal strings to the cent. */
export interface AllocationAmounts {
  currency: string;
  /** Everything counted: the buckets, the research sleeve, and holdings no bucket covers. */
  invested: string;
  /** What the buckets hold together: the base the percentages above are of. */
  in_mix: string;
  /** Each bucket's value, by bucket key. */
  buckets: Record<string, string>;
  /** The research sleeve's value; null when the policy has none. */
  sleeve: string | null;
  /** Holdings no bucket covers. */
  unclassified: string;
  /** new_money.catch_up as money: about how much new money brings the mix to its target. */
  catch_up: string | null;
}

const labelOf = (key: string, catalog?: SecurityCatalog) =>
  catalog?.classes[key] ??
  key
    .split("_")
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ")
    .replace(/\bintl\b/, "international")
    .replace(/\bus\b/i, "US");

/** Groups positions by security across accounts, for "what's in here" lists. */
function topBySecurity(
  rows: { h: SnapshotHolding; value: Big }[],
  total: Big,
  limit: number,
): { ticker: string | null; name: string | null; percent: string }[] {
  const groups = new Map<string, { h: SnapshotHolding; value: Big }>();
  for (const r of rows) {
    const id = r.h.ticker_symbol ?? r.h.security_id ?? r.h.security_name ?? "";
    const g = groups.get(id);
    groups.set(id, { h: r.h, value: (g?.value ?? ZERO).plus(r.value) });
  }
  return [...groups.values()]
    .sort((a, b) => b.value.cmp(a.value))
    .slice(0, limit)
    .map((g) => ({
      ticker: g.h.ticker_symbol,
      name: g.h.security_name,
      percent: pct(g.value.div(total)),
    }));
}

type Empty = "no_target" | "no_holdings" | "nothing_classified";

/**
 * The mix, measured once: what each bucket holds, what no bucket covers and what the research
 * sleeve holds, out of everything investable (src/portfolio/investable.ts). The allocation report
 * and the policy engine's allocation checks both read it, so the page, the agent's policy check
 * and the actions see the same percentages.
 */
export interface Mix {
  /** Every investable holding with a positive value, research sleeve included. */
  all: SnapshotHolding[];
  /** What `all` is worth. */
  grand: Big;
  /** `all` without the research sleeve: what the buckets measure. */
  core: SnapshotHolding[];
  classified: Classified[];
  /** Each bucket's value, by key. */
  values: Map<string, Big>;
  inBucket: Map<string, { h: SnapshotHolding; value: Big }[]>;
  /** The parts of holdings no bucket covers. */
  loose: { h: SnapshotHolding; value: Big }[];
  unclassifiedValue: Big;
  sleeveValue: Big;
  /** What the buckets hold together: the base every percentage of the mix is of. */
  total: Big;
  accountIds: Set<string>;
  overlaps: Overlap[];
}

/** Whether the owner picks their own investments, so no target applies (decision 0043). */
export const picksOwn = (policy: Policy | null): boolean => policy?.preferences?.own_picks === true;

export function measureMix(
  policy: Policy,
  snapshot: Snapshot,
  catalog?: SecurityCatalog,
): Mix | null {
  const allocation = policy.allocation;
  if (!allocation) return null;
  const investable = investableHoldings(policy, snapshot);
  const all = investable.holdings.filter((h) => new Big(h.institution_value).gt(0));
  const grand = all.reduce((s, h) => s.plus(h.institution_value), ZERO);
  // Research-sleeve positions count toward the sleeve's cap, not toward any bucket.
  const core = splitSleeve(policy, all).core;
  const classified = classifyHoldings(
    allocation,
    core,
    catalog,
    Number(snapshot.today.slice(0, 4)),
  );
  const values = new Map(Object.keys(allocation.buckets).map((k) => [k, ZERO]));
  const inBucket = new Map<string, { h: SnapshotHolding; value: Big }[]>();
  const loose: { h: SnapshotHolding; value: Big }[] = [];
  for (const c of classified) {
    const value = new Big(c.holding.institution_value);
    for (const p of c.parts) {
      const v = value.times(p.fraction);
      values.set(p.bucket, (values.get(p.bucket) ?? ZERO).plus(v));
      inBucket.set(p.bucket, [...(inBucket.get(p.bucket) ?? []), { h: c.holding, value: v }]);
    }
    if (c.unclassified.gt(0)) loose.push({ h: c.holding, value: value.times(c.unclassified) });
  }
  const unclassifiedValue = loose.reduce((s, r) => s.plus(r.value), ZERO);
  const sleeveValue = grand.minus(core.reduce((s, h) => s.plus(h.institution_value), ZERO));
  return {
    all,
    grand,
    core,
    classified,
    values,
    inBucket,
    loose,
    unclassifiedValue,
    sleeveValue,
    total: grand.minus(unclassifiedValue).minus(sleeveValue),
    accountIds: investable.accountIds,
    overlaps: investable.overlaps,
  };
}

/**
 * How bank cash is counted (decision 0021): the buffer stays outside the mix as emergency money,
 * and cash above it counts in the bucket that holds cash. Amounts are cash, which the Cash page
 * shows anyway; `percent` is of the mix.
 */
export interface BankCash {
  /** The bucket bank cash above the buffer counts in; null when no bucket holds cash. */
  bucket: string | null;
  /** The policy's buffer, or null when it can't be worked out yet. */
  buffer: string | null;
  /** How the buffer is set: a fixed amount or months of spending. */
  buffer_basis:
    | { fixed: string }
    | { months_of_spending: number }
    | { while_in_debt: string }
    | {
        /** The next payday, or null when none is known. */
        payday: string | null;
        /** The bills due through this day (just past the next payday) are in the buffer. */
        bills_until: string;
        payday_basis: "workplace" | "deposits" | "month";
        plus: string;
        bills_total: string;
        bills: {
          payee: string;
          kind: string;
          date: string;
          amount: string;
          already_left?: string;
        }[];
      };
  /** Measured against today's balance alone (decision 0028), not its 90-day average too. */
  today_only: boolean;
  /** Bank cash, spendable today and on average over 90 days. */
  today: string;
  average: string;
  /** Counted in the mix: above the buffer both today and on average. */
  counted: string;
  /** `counted` as a percent of the mix, like "2.1". */
  percent: string;
  /** above: some counts; within: it's all buffer; short: below the buffer both ways. */
  state: "above" | "within" | "short" | "unknown";
  /** Short of the buffer both today and on average. */
  short: string;
}

function bankCash(policy: Policy, snapshot: Snapshot, mix: Mix, catalog?: SecurityCatalog) {
  const cash = cashPosition(policy, snapshot);
  const counted = mix.all.find((h) => h.account_id === BANK_CASH_ID)?.institution_value ?? "0.00";
  const allocation = policy.allocation;
  const bucket = allocation
    ? (classifyHoldings(
        allocation,
        [{ ...BANK_CASH_PROBE }],
        catalog,
        Number(snapshot.today.slice(0, 4)),
      )[0]?.parts[0]?.bucket ?? null)
    : null;
  const basis = cash.bufferBasis;
  const rule = policy.cash.buffer;
  const bills = basis.bills_until_payday as
    | {
        payday: string | null;
        until: string;
        payday_basis: "workplace" | "deposits" | "month";
        plus: string;
        bills_total: string;
        bills: {
          payee: string;
          kind: string;
          date: string;
          amount: string;
          already_left?: string;
        }[];
      }
    | undefined;
  return {
    bucket: hasCashBucket(policy) ? bucket : null,
    buffer: cash.buffer ? cash.buffer.toFixed(2) : null,
    buffer_basis:
      typeof basis.while_in_debt === "string"
        ? { while_in_debt: basis.while_in_debt }
        : bills
          ? {
              payday: bills.payday,
              bills_until: bills.until,
              payday_basis: bills.payday_basis,
              plus: bills.plus,
              bills_total: bills.bills_total,
              bills: bills.bills,
            }
          : "amount" in rule
            ? { fixed: rule.amount }
            : "months_of_spending" in rule
              ? { months_of_spending: rule.months_of_spending }
              : { fixed: cash.buffer ? cash.buffer.toFixed(2) : "0.00" },
    today_only: cash.todayOnly,
    today: cash.liquid.toFixed(2),
    average: cash.steady.toFixed(2),
    counted: new Big(counted).toFixed(2),
    percent: mix.total.gt(0) ? pct(new Big(counted).div(mix.total)) : "0.0",
    state: !cash.buffer
      ? "unknown"
      : cash.aboveBuffer.gt(0)
        ? "above"
        : cash.shortOfBuffer.gt(0)
          ? "short"
          : "within",
    short: cash.shortOfBuffer.toFixed(2),
  } satisfies BankCash;
}

/** A stand-in cash holding, to ask the classifier which bucket bank cash lands in. */
const BANK_CASH_PROBE: SnapshotHolding = {
  account_id: BANK_CASH_ID,
  ticker_symbol: null,
  security_name: null,
  is_cash_equivalent: true,
  security_type: "cash",
  institution_value: "1",
  asset_class: "cash",
};

export function buildAllocationReport(
  policy: Policy,
  snapshot: Snapshot,
  catalog?: SecurityCatalog,
  /** Add money amounts: only for a user who turned them on. */
  opts: { amounts?: boolean } = {},
): AllocationReport | { as_of: string; empty: Empty } {
  const allocation = policy.allocation;
  const mix = measureMix(policy, snapshot, catalog);
  if (!allocation || !mix) return { as_of: snapshot.today, empty: "no_target" };
  const accounts = new Map(snapshot.accounts.map((a) => [a.id, a]));
  const counted = { overlaps: mix.overlaps };
  const { all, grand, classified, values, inBucket, loose, unclassifiedValue, sleeveValue } = mix;
  const holdings = mix.core;
  if (grand.lte(0)) return { as_of: snapshot.today, empty: "no_holdings" };
  const total = mix.total;
  const notes: string[] = [];
  if (total.lte(0)) return { as_of: snapshot.today, empty: "nothing_classified" };

  const ownPicks = picksOwn(policy);
  const band = new Big(allocation.drift_band);
  const weights = Object.entries(allocation.buckets).map(([key, b]) => {
    const weight = (values.get(key) ?? ZERO).div(total);
    return { key, b, weight, drift: weight.minus(b.target) };
  });
  const rebalance = !ownPicks && weights.some((w) => w.drift.abs().gt(band));
  const buckets: AllocationBucket[] = weights.map((w) => ({
    key: w.key,
    label: labelOf(w.key, catalog),
    classes: bucketClasses(w.key, w.b),
    current: pct(w.weight),
    target: ownPicks ? null : pct(new Big(w.b.target)),
    drift: ownPicks ? null : pct(w.drift),
    status: ownPicks || w.drift.abs().lte(band) ? "ok" : w.drift.gt(0) ? "over" : "under",
    holdings: topBySecurity(inBucket.get(w.key) ?? [], total, 8),
  }));

  // Positions wholly in one bucket can be sold to fix it. Tax-advantaged accounts first (no tax
  // on the sale), then losses before gains, smallest gain first.
  const gainOf = (h: SnapshotHolding) =>
    h.cost_basis && new Big(h.cost_basis).gt(0)
      ? new Big(h.institution_value).div(h.cost_basis).minus(1)
      : null;
  const lots = new Map<string, { c: Classified; points: Big; left: Big }[]>();
  for (const c of classified) {
    const [only] = c.parts;
    if (c.parts.length !== 1 || !only || !only.fraction.eq(1)) continue;
    const share = new Big(c.holding.institution_value).div(total);
    lots.set(only.bucket, [...(lots.get(only.bucket) ?? []), { c, points: share, left: share }]);
  }
  const advantaged = (id: string) => {
    const a = accounts.get(id);
    return !!a && isTaxAdvantaged(a);
  };
  for (const list of lots.values()) {
    list.sort((x, y) => {
      const a = x.c.holding;
      const b = y.c.holding;
      const t = Number(advantaged(b.account_id)) - Number(advantaged(a.account_id));
      if (t !== 0) return t;
      const ga = gainOf(a);
      const gb = gainOf(b);
      if (ga && gb && !ga.eq(gb)) return ga.cmp(gb);
      if (ga && !gb) return -1;
      if (gb && !ga) return 1;
      return y.points.cmp(x.points);
    });
  }

  const held = new Set(
    all.map((h) => h.ticker_symbol?.toUpperCase()).filter((t): t is string => !!t),
  );
  const buyFor = (key: string): Move["buy"] => {
    const b = allocation.buckets[key];
    if (!b) return null;
    const listed = b.tickers.map((t) => t.toUpperCase());
    const fallback = bucketClasses(key, b)
      .map(
        (cls) =>
          catalog?.default_buy_by_country[fundMarket(snapshot.country)]?.[cls] ??
          catalog?.default_buy[cls],
      )
      .find((t): t is string => !!t);
    const ticker = listed.find((t) => held.has(t)) ?? listed[0] ?? fallback;
    if (!ticker) return null;
    const name =
      catalog?.securities.find((s) => s.ticker === ticker)?.name ??
      holdings.find((h) => h.ticker_symbol?.toUpperCase() === ticker)?.security_name ??
      null;
    return { ticker, name, held: held.has(ticker) };
  };

  // Buckets kept out of taxable accounts get no new money; their share stays with the accounts
  // that hold them, and the other buckets split each contribution.
  const newMoneyWeights = weights
    .filter((w) => w.b.taxable_new_money)
    .map((w) => ({ key: w.key, target: new Big(w.b.target), weight: w.weight }));
  const keptOut = weights.filter((w) => !w.b.taxable_new_money).map((w) => w.key);
  const newMoney: NewMoney = ownPicks
    ? { basis: "own_picks", catch_up: null, split: [] }
    : {
        ...newMoneySplit(
          newMoneyWeights,
          buyFor,
          allocation.new_money_max_share ? new Big(allocation.new_money_max_share) : undefined,
        ),
        ...(keptOut.length ? { kept_out: keptOut } : {}),
      };

  const moves: Move[] = [];
  if (rebalance) {
    const over = weights.filter((w) => w.drift.gt(0)).map((w) => ({ key: w.key, left: w.drift }));
    const under = weights
      .filter((w) => w.drift.lt(0))
      .map((w) => ({ key: w.key, left: w.drift.abs() }));
    over.sort((a, b) => b.left.cmp(a.left));
    under.sort((a, b) => b.left.cmp(a.left));
    let i = 0;
    let j = 0;
    while (i < over.length && j < under.length) {
      const o = over[i];
      const u = under[j];
      if (!o || !u) break;
      const amount = o.left.lt(u.left) ? o.left : u.left;
      o.left = o.left.minus(amount);
      u.left = u.left.minus(amount);
      if (amount.times(100).gte(MIN_MOVE_POINTS)) {
        const sell: Sell[] = [];
        let need = amount;
        for (const lot of lots.get(o.key) ?? []) {
          if (need.lte(0)) break;
          if (lot.left.lte(0)) continue;
          const take = lot.left.lt(need) ? lot.left : need;
          lot.left = lot.left.minus(take);
          need = need.minus(take);
          const h = lot.c.holding;
          const gain = gainOf(h);
          sell.push({
            ticker: h.ticker_symbol,
            name: h.security_name,
            account_id: h.account_id,
            // Bank cash and hand-entered holdings sit in no account: their own name says where.
            account_name: accounts.get(h.account_id)?.name ?? h.security_name ?? "",
            tax_advantaged: advantaged(h.account_id),
            percent_of_position: take.div(lot.points).times(100).toFixed(0),
            gain: gain ? gain.times(100).toFixed(0) : null,
          });
        }
        moves.push({
          from: o.key,
          to: u.key,
          points: pct(amount),
          sell,
          uncovered: pct(need),
          buy: buyFor(u.key),
        });
      }
      if (o.left.lte(0)) i++;
      if (u.left.lte(0)) j++;
    }
    const sells = moves.flatMap((m) => m.sell);
    if (sells.some((s) => !s.tax_advantaged && s.gain !== null && new Big(s.gain).gt(0))) {
      notes.push(
        "Selling at a gain in a taxable account is taxed. Putting new money into the underweight buckets instead avoids that.",
      );
    }
  }

  if (unclassifiedValue.gt(0)) {
    notes.push(
      "Some holdings match no bucket, so they're left out of the percentages. Add their tickers to the policy or the security catalog.",
    );
  }
  const stocks = all
    .filter((h) => h.security_type === "equity")
    .reduce((s, h) => s.plus(h.institution_value), ZERO);

  return {
    as_of: snapshot.today,
    own_picks: ownPicks,
    drift_band: pct(band),
    rebalance,
    buckets,
    new_money: newMoney,
    moves,
    unclassified: {
      percent: pct(unclassifiedValue.div(grand)),
      holdings: topBySecurity(loose, grand, 20),
    },
    counted_once: counted.overlaps,
    bank_cash: bankCash(policy, snapshot, mix, catalog),
    sleeve: sleeveSummary(policy, snapshot),
    concentration: {
      single_stocks: pct(stocks.div(grand)),
      largest: topBySecurity(
        all.map((h) => ({ h, value: new Big(h.institution_value) })),
        grand,
        5,
      ),
    },
    notes,
    ...(opts.amounts
      ? {
          amounts: {
            currency: snapshot.currency ?? "USD",
            invested: grand.toFixed(2),
            in_mix: total.toFixed(2),
            buckets: Object.fromEntries(
              weights.map((w) => [w.key, (values.get(w.key) ?? ZERO).toFixed(2)]),
            ),
            sleeve: policy.research_sleeve ? sleeveValue.toFixed(2) : null,
            unclassified: unclassifiedValue.toFixed(2),
            catch_up:
              newMoney.catch_up === null
                ? null
                : (catchUpShare(newMoneyWeights)?.times(total).toFixed(2) ?? null),
          },
        }
      : {}),
  };
}

export type AllocationResult =
  | (AllocationReport & {
      state: "ready";
      show_amounts?: boolean;
      /** The cash the owner could invest today, and where it is. */
      free_to_invest?: FreeToInvest;
    })
  | {
      state: "off" | "no_policy" | Empty;
      as_of: string;
      show_amounts?: boolean;
      /** Set for an owner who picks their own investments: there is free cash even with no mix. */
      own_picks?: true;
      free_to_invest?: FreeToInvest;
    };

/** The session user's allocation, read through row-level security. */
export async function readAllocation(
  db: AgentDb,
  catalog: SecurityCatalog | undefined,
  today: string,
): Promise<AllocationResult> {
  const snapshot = await readSnapshot(db, today);
  if (!snapshot.investing_enabled) return { state: "off", as_of: today };
  const { rows } = await db.query("select 1 from policy_version limit 1");
  if (rows.length === 0) return { state: "no_policy", as_of: today };
  const { policy } = await loadActivePolicy(db);
  const amounts = await showsInvestmentAmounts(db);
  const report = buildAllocationReport(policy, snapshot, catalog, { amounts });
  if ("empty" in report) {
    const none = { state: report.empty, as_of: today, show_amounts: amounts };
    if (!picksOwn(policy)) return none;
    const free_to_invest = await readFreeToInvest(db, policy, snapshot, catalog);
    return { ...none, own_picks: true, free_to_invest };
  }
  const free = await readFreeToInvest(db, policy, snapshot, catalog);
  return { state: "ready", show_amounts: amounts, ...report, free_to_invest: free };
}

/** The session user's choice to see investment amounts; row-level security leaves their row. */
export async function showsInvestmentAmounts(db: AgentDb): Promise<boolean> {
  const { rows } = await db.query<{ show_investment_amounts: boolean }>(
    "select show_investment_amounts from app_user",
  );
  return rows[0]?.show_investment_amounts ?? false;
}

/**
 * What the admin page shows: buckets and moves between them, nothing about single positions.
 * The owner doesn't want to see which stocks he holds or how much each is up or down, so the
 * page gets no tickers, names, per-position shares or gains, even with amounts turned on: those
 * are totals by bucket only. Agents still get the full report.
 */
export function allocationForPage(r: AllocationResult) {
  // Cash, which the Cash page shows anyway, so it needs no amounts switch. Only the fund's name
  // stays out: the page names no holdings.
  const free =
    r.own_picks && r.free_to_invest
      ? {
          free_to_invest: {
            ...r.free_to_invest,
            places: r.free_to_invest.places.map(({ fund: _, ...p }) => p),
          },
        }
      : {};
  if (r.state !== "ready") return { ...r, ...free };
  return {
    state: r.state,
    as_of: r.as_of,
    show_amounts: r.show_amounts ?? false,
    ...(r.amounts ? { amounts: r.amounts } : {}),
    own_picks: r.own_picks,
    ...free,
    drift_band: r.drift_band,
    rebalance: r.rebalance,
    buckets: r.buckets.map(({ holdings: _, ...b }) => b),
    new_money: r.new_money,
    unclassified: { percent: r.unclassified.percent },
    bank_cash: r.bank_cash,
    counted_once: r.counted_once.map((o) => ({
      account: o.same_as_account_name,
      institution: o.same_as_institution_name,
      inside: o.account_name,
      inside_institution: o.institution_name,
    })),
    concentration: { single_stocks: r.concentration.single_stocks },
    sleeve: r.sleeve && {
      cap: r.sleeve.cap,
      current: r.sleeve.current,
      room: r.sleeve.room,
      over: r.sleeve.over,
    },
  };
}
