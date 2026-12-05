import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { AVERAGE_BALANCE_DAYS, readAverageBalances } from "../policy/balances.js";
import {
  lessOnItsWay,
  readOnItsWay,
  restartsAverage,
  totalsByAccount,
} from "../policy/onItsWay.js";
import { regionOf } from "../region.js";
import { apyFor, atInstitution, type Catalog, type Product } from "./catalog.js";
import { DISCLOSURE } from "./disclosure.js";

// What each cash account earns and pays today, from its own transactions, against what the
// catalog's products would pay on the same balance. The difference is the money lost each year
// by not switching. Interest and fees are observed, not assumed: Plaid tags interest credits as
// INCOME_INTEREST_EARNED and fees as BANK_FEES_*, so an account that paid nothing for a year
// shows 0, and one that charged a monthly fee shows it. An account that is itself a catalog
// product earns at least that product's published rate, since a new one has no interest yet.

/** Rates older than this are flagged so they get re-checked at the source. */
export const STALE_AFTER_DAYS = 30;
const WINDOW_DAYS = 365;
/**
 * Banks post interest once a month, so a few weeks of history annualizes one payment over a
 * handful of days (SoFi's first $2.67 over 8 days read as 6.38%). Below this, an account Tidysum
 * recognizes takes its published rate.
 */
const SHORT_HISTORY_DAYS = 60;
const DAY_MS = 86_400_000;

const MAINTENANCE_FEES = ["BANK_FEES_OTHER_BANK_FEES"];
const OVERDRAFT_FEES = ["BANK_FEES_OVERDRAFT_FEES", "BANK_FEES_INSUFFICIENT_FUNDS"];

/** Which products can stand in for an account of each subtype. */
export const CANDIDATES: Record<string, readonly Product["kind"][]> = {
  checking: ["checking", "savings", "cash_management"],
  savings: ["savings", "cash_management"],
  "money market": ["savings", "cash_management"],
  "cash management": ["savings", "cash_management"],
};

export interface CashAccountFacts {
  id: string;
  name: string;
  /** The deposit product the owner picked for this account's spare money, if any. */
  chosen_product_id?: string | null;
  /**
   * Money to leave in this account (src/accounts.ts): an everyday account kept open on purpose
   * keeps its bank's fee waiver or its bills. Only what is above it is compared.
   */
  keep?: string | null;
  institution_name: string | null;
  subtype: string;
  currency: string | null;
  latest_balance: string | null;
  /**
   * What an approved action already sent from here that the bank doesn't show yet
   * (src/policy/onItsWay.ts); latest_balance and today_balance are already net of it.
   */
  on_its_way?: string;
  /**
   * What the account holds today, the lower of current and available (src/policy/cash.ts): the
   * balance the page shows, the same one the cash position adds up.
   */
  today_balance?: string | null;
  /**
   * Mean of the daily balances over the past 90 days: rebuilt from transactions when they cover
   * all 90 days, otherwise each day's last snapshot. null without either.
   */
  average_balance: string | null;
  balance_days: number;
  /** The day most of the balance moved out, when average_balance starts there. */
  balance_since?: string;
  /** Whether average_balance was rebuilt from transactions rather than snapshots. */
  balance_rebuilt?: boolean;
  /** Earliest transaction date on the account, or null with no history. */
  first_transaction: string | null;
  interest: string;
  maintenance_fees: string;
  overdraft_fees: string;
}

export async function readCashAccounts(db: AgentDb, today: string): Promise<CashAccountFacts[]> {
  const { rows } = await db.query<CashAccountFacts & { latest_balance_on: string | null }>(
    `select a.id, a.name, i.institution_name, a.subtype, a.currency,
       dc.product_id as chosen_product_id,
       a.keep::text as keep,
       latest.current::text as latest_balance,
       least(latest.current, coalesce(latest.available, latest.current))::text as today_balance,
       to_char(latest.as_of at time zone 'UTC', 'YYYY-MM-DD') as latest_balance_on,
       first_t.first_date::text as first_transaction,
       coalesce(flows.interest, 0)::text as interest,
       coalesce(flows.maintenance, 0)::text as maintenance_fees,
       coalesce(flows.overdraft, 0)::text as overdraft_fees
     from account a
     join item i on i.id = a.item_id
     left join deposit_choice dc on dc.account_id = a.id
     left join lateral (
       select s.current, s.available, s.as_of from balance_snapshot s
       where s.account_id = a.id and s.current is not null
       order by s.as_of desc limit 1
     ) latest on true
     left join lateral (
       select min(t.date) as first_date from transaction t
       where t.account_id = a.id and t.removed_at is null
     ) first_t on true
     left join lateral (
       select
         -sum(t.amount) filter (where t.category_detailed = 'INCOME_INTEREST_EARNED') as interest,
         sum(t.amount) filter (where t.category_detailed = any($2::text[])) as maintenance,
         sum(t.amount) filter (where t.category_detailed = any($3::text[])) as overdraft
       from transaction t
       where t.account_id = a.id and t.removed_at is null and not t.pending
         and t.date > $1::date - ${WINDOW_DAYS} and t.date <= $1::date
     ) flows on true
     where a.type = 'depository' and a.subtype = any($4::text[])
     order by i.institution_name nulls last, a.name`,
    [today, MAINTENANCE_FEES, OVERDRAFT_FEES, Object.keys(CANDIDATES)],
  );
  // The same 90-day average the shared cash position uses (src/policy/balances.ts).
  const averages = await readAverageBalances(
    db,
    today,
    rows.map((r) => r.id),
  );
  // The same money on its way out that the shared cash position leaves out (readSnapshot).
  const away = totalsByAccount(
    await readOnItsWay(db).catch((err) => {
      console.warn(`Couldn't read the money on its way out: ${String(err)}`);
      return [];
    }),
  );
  return rows.map(({ latest_balance_on: _, ...row }): CashAccountFacts => {
    const out = away.get(row.id);
    const f = out
      ? {
          ...row,
          latest_balance: lessOnItsWay(row.latest_balance, out),
          today_balance: lessOnItsWay(row.today_balance ?? null, out),
          on_its_way: out.toFixed(2),
        }
      : row;
    const a = averages.get(f.id);
    // Most of it is on its way out: the usual balance starts again from what's left today.
    if (restartsAverage(row.latest_balance, out))
      return {
        ...f,
        average_balance: f.latest_balance,
        balance_days: 1,
        balance_since: today,
      };
    return a
      ? {
          ...f,
          average_balance: a.average_balance,
          balance_days: a.balance_days,
          ...(a.balance_rebuilt ? { balance_rebuilt: true } : {}),
          ...(a.balance_since ? { balance_since: a.balance_since } : {}),
        }
      : { ...f, average_balance: null, balance_days: 0 };
  });
}

const money = (b: Big) => b.toFixed(2);

export interface Alternative {
  product_id: string;
  provider: string;
  /** Institution names that mean the user holds an account with this provider. */
  institutions: string[];
  name: string;
  kind: Product["kind"];
  insurance: string;
  /** APY used for annual_gain: the conditional rate when the product has one. */
  apy: string;
  requires: string | null;
  annual_interest: string;
  annual_fees: string;
  /** Extra money per year over the current account, with any condition met. */
  annual_gain: string;
  monthly_gain: string;
  /** The same without meeting the condition (equals annual_gain when there is none). */
  annual_gain_without_conditions: string;
  notes: string | null;
  source_url: string;
  rates_as_of: string;
  verified_on: string;
  stale: boolean;
}

export interface AccountComparison {
  account_id: string;
  account_name: string;
  institution_name: string | null;
  subtype: string;
  /**
   * The 90-day average balance the yearly interest is worked out on: a year's interest follows
   * the usual balance, not the day a paycheck landed.
   */
  balance: string;
  balance_basis: string;
  /** What the account holds today (the lower of current and available): what the page shows. */
  today: string;
  /** Sent by an approved action, not shown by the bank yet; `today` is already net of it. */
  on_its_way?: string;
  current: {
    annual_interest: string;
    annual_fees: string;
    effective_apy: string;
    /** Days of transactions the interest and fees were observed over, up to 365. */
    observed_days: number;
    basis: string;
  };
  /**
   * Products that would earn more, best first, except that the owner's pick comes first when
   * they made one. Empty when nothing beats the account.
   */
  alternatives: Alternative[];
  /** The owner's pick for this account's spare money (deposit_choice), when they made one. */
  chosen_product_id: string | null;
  /**
   * Money the account keeps (its job's floor: a fee waiver, the bills drawn from it). The account
   * stays open, so alternatives are worked out on `movable`, what is above it, and its own fees
   * are left as they are.
   */
  keep?: string;
  /** The balance above `keep`, never below zero. */
  movable?: string;
  /**
   * The account is the product the owner picked for their spare cash (their SoFi Savings, once
   * they chose SoFi): the money is where they want it, so nothing is offered in its place.
   */
  holds_choice?: boolean;
  /**
   * A product that pays clearly more than the owner's pick, shown on the account that holds the
   * pick (or, before it's open, the account whose money goes there). Only for the owner to look
   * at: it isn't counted as money lost, and no finding or action comes from it.
   */
  worth_a_look?: WorthALook;
  /**
   * Cash above the owner's buffer leaving this account for a brokerage (spare_cash,
   * src/portfolio/spareCash.ts withSpareCash): alternatives cover only what stays behind.
   */
  to_brokerage?: { amount: string; to: string | null };
  skipped?: string;
}

/** See `AccountComparison.worth_a_look`. */
export interface WorthALook {
  product_id: string;
  provider: string;
  name: string;
  insurance: string;
  /** Its best rate on `on_balance`, with `requires` met. */
  apy: string;
  /** Its rate with no conditions. */
  base_apy: string;
  requires: string | null;
  pick_product_id: string;
  pick_name: string;
  pick_provider: string;
  /** The pick's rate on `on_balance`, with what it needs met. */
  pick_apy: string;
  /** The cash the owner keeps at their pick, or is moving there. */
  on_balance: string;
  /** What `on_balance` earns more there in a year. */
  annual_gain: string;
  notes: string | null;
  source_url: string;
  verified_on: string;
}

/**
 * How much more a product must pay than the owner's pick, in percentage points and dollars a
 * year, before Tidysum mentions it: small differences aren't worth second-guessing a choice.
 */
export const WORTH_A_LOOK_POINTS = "1.00";
export const WORTH_A_LOOK_MIN_GAIN = "50";

export interface Comparison {
  as_of: string;
  /** Sum over accounts of the best alternative's annual_gain. */
  annual_loss: string;
  monthly_loss: string;
  /** Same, using only rates that need no direct deposit or other condition. */
  annual_loss_without_conditions: string;
  accounts: AccountComparison[];
  warnings: string[];
  assumptions: string[];
  disclosure: string;
}

const ASSUMPTIONS = [
  "Gains are before tax; interest is taxed as ordinary income.",
  "Balances shown are today's. Yearly interest and gains are worked out on each account's " +
    `${AVERAGE_BALANCE_DAYS}-day average balance instead, so a paycheck that just landed doesn't ` +
    "inflate them, and assume that average and today's APY hold for a year.",
  "Current interest and fees come from this account's own transactions over the last year " +
    "(Plaid categories INCOME_INTEREST_EARNED, BANK_FEES_OTHER_BANK_FEES, BANK_FEES_OVERDRAFT_FEES " +
    "and BANK_FEES_INSUFFICIENT_FUNDS), annualized when there is less than a year of history.",
  "Limited-time promotional rates and sign-up bonuses are left out.",
  "An account Tidysum recognizes as one of the products it compares earns at least that " +
    "product's published rate, even before its first interest shows up: the rate that needs a " +
    "direct deposit when the owner picked that product for their spare cash, the plain rate " +
    `otherwise. With under ${SHORT_HISTORY_DAYS} days of history it earns exactly that rate, since ` +
    "one monthly interest payment says little about a year.",
  "Where the owner picked a product for their spare cash, nothing else is offered in its place. " +
    `One that pays at least ${WORTH_A_LOOK_POINTS} percentage point more on the cash kept or ` +
    `going there, and at least ${WORTH_A_LOOK_MIN_GAIN} dollars a year more, is mentioned once ` +
    "for them to look at, and isn't counted as money lost.",
  "Checking balances are also compared with savings and cash management products, since money " +
    "held as a cash buffer doesn't need to sit in checking.",
  "An everyday account kept open on purpose keeps the amount its job says (what its bank needs " +
    "to waive the monthly fee, or the bills drawn from it): only the money above that is " +
    "compared, and the account's own fees stay as they are, since it isn't closed.",
];

/** The account's own subtype as a catalog kind. */
const OWN_KIND: Record<string, Product["kind"]> = {
  checking: "checking",
  savings: "savings",
  "money market": "savings",
  "cash management": "cash_management",
};

/**
 * Whether the account probably is this product: same provider, same kind. A new account has no
 * interest history yet, so without this it would be told to switch to itself.
 */
function isThisProduct(f: CashAccountFacts, p: Product): boolean {
  return atInstitution(f.institution_name, p.institutions) && OWN_KIND[f.subtype] === p.kind;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
}

export function compareProducts(
  catalog: Catalog,
  facts: CashAccountFacts[],
  today: string,
): Comparison {
  const warnings: string[] = [];
  const stale = new Set<string>();
  const catalogCurrencies = new Set(catalog.products.map((p) => regionOf(p.country).currency));
  for (const p of catalog.products) {
    const age = daysBetween(p.verified_on, today);
    if (age > STALE_AFTER_DAYS) {
      stale.add(p.id);
      warnings.push(
        `${p.name} was last verified ${age} days ago (${p.verified_on}); re-check ${p.source_url}.`,
      );
    }
  }

  // Products the owner picked for their spare cash: an account that already is one is where they
  // want the money, and they set up what its best rate needs (the paycheck moves there).
  const picked = new Set(facts.flatMap((f) => (f.chosen_product_id ? [f.chosen_product_id] : [])));

  let annualLoss = new Big(0);
  let annualLossNoConditions = new Big(0);
  const ownProduct = new Map<string, string>();
  const accounts = facts.map((f): AccountComparison => {
    const avg = f.average_balance ? new Big(f.average_balance) : null;
    const balance = avg ?? new Big(f.latest_balance ?? 0);
    // An everyday account kept open on purpose: only what is above its floor can move.
    const keep = f.keep != null ? new Big(f.keep) : null;
    const movable = keep ? (balance.gt(keep) ? balance.minus(keep) : new Big(0)) : balance;
    const balanceBasis = f.balance_since
      ? `average since most of it moved out on ${f.balance_since}, over ${f.balance_days} day${f.balance_days === 1 ? "" : "s"}`
      : f.balance_rebuilt
        ? `average of the last ${f.balance_days} days' balances, rebuilt from transactions`
        : avg
          ? `average of ${f.balance_days} daily balance${f.balance_days === 1 ? "" : "s"} in the last ${AVERAGE_BALANCE_DAYS} days`
          : f.latest_balance
            ? "latest balance"
            : "no balance synced";

    const observedDays = f.first_transaction
      ? Math.min(WINDOW_DAYS, daysBetween(f.first_transaction, today) + 1)
      : 0;
    const annualize = (s: string) =>
      observedDays > 0 ? new Big(s).times(WINDOW_DAYS).div(observedDays) : new Big(0);
    const observed = annualize(f.interest);
    const overdraft = annualize(f.overdraft_fees);
    const fees = annualize(f.maintenance_fees).plus(overdraft);
    // A new account has little or no interest history, so observed interest alone would say a
    // product the owner just opened pays nothing. When the account is a catalog product, it earns
    // at least that product's published rate.
    const own = catalog.products.find((p) => isThisProduct(f, p));
    const holdsChoice = !!own && picked.has(own.id);
    if (own) ownProduct.set(f.id, own.id);
    const ownTiers = own && holdsChoice && own.conditional_apy ? own.conditional_apy.apy : own?.apy;
    const publishedApy = ownTiers ? apyFor(ownTiers, balance) : null;
    const published = publishedApy ? balance.times(publishedApy).div(100) : new Big(0);
    const shortHistory = observedDays < SHORT_HISTORY_DAYS;
    const fromPublished = !!publishedApy && (shortHistory || published.gt(observed));
    const interest = fromPublished ? published : observed;
    const net = interest.minus(fees);
    const observedBasis =
      observedDays === 0
        ? "no transactions synced yet, so current interest and fees are taken as 0"
        : observedDays < WINDOW_DAYS
          ? `${observedDays} days of transactions, annualized`
          : "the last 365 days of transactions";
    const condition =
      holdsChoice && own?.conditional_apy ? ` (with ${own.conditional_apy.requires})` : "";
    const current = {
      annual_interest: money(interest),
      annual_fees: money(fees),
      effective_apy: balance.gt(0) ? interest.div(balance).times(100).toFixed(2) : "0.00",
      observed_days: observedDays,
      basis:
        fromPublished && own && publishedApy
          ? `${own.name}'s published ${publishedApy.toFixed(2)}% APY${condition}, since ` +
            (shortHistory
              ? `the interest seen so far covers too little time to annualize (${observedBasis})`
              : `the interest seen so far is lower (${observedBasis})`)
          : observedBasis,
    };
    const base = {
      chosen_product_id: f.chosen_product_id ?? null,
      account_id: f.id,
      account_name: f.name,
      institution_name: f.institution_name,
      subtype: f.subtype,
      balance: money(balance),
      balance_basis: balanceBasis,
      today: money(new Big(f.today_balance ?? f.latest_balance ?? 0)),
      ...(f.on_its_way ? { on_its_way: f.on_its_way } : {}),
      current,
      ...(holdsChoice ? { holds_choice: true } : {}),
      ...(keep ? { keep: money(keep), movable: money(movable) } : {}),
    };
    if (!catalogCurrencies.has(f.currency ?? "USD")) {
      return {
        ...base,
        alternatives: [],
        skipped: catalog.products.length
          ? `the catalog has no accounts in ${f.currency}`
          : "the catalog has no accounts in your country yet",
      };
    }
    if (balance.lte(0)) return { ...base, alternatives: [], skipped: "no positive balance" };
    // Everything in it is what it keeps: nothing to move.
    if (movable.lte(0)) return { ...base, alternatives: [] };
    // The owner chose this product for their cash: offering another in its place goes against it.
    if (holdsChoice) return { ...base, alternatives: [] };
    if (observedDays > 0 && observedDays < 28) {
      warnings.push(
        `${f.name}: only ${observedDays} days of transactions, so its current interest and fees are rough.`,
      );
    }

    const kinds = CANDIDATES[f.subtype] ?? [];
    const alternatives = catalog.products
      .filter((p) => kinds.includes(p.kind) && !isThisProduct(f, p))
      .map((p): Alternative => {
        // Moving part of an account that stays open: the new product's fees come on top only if
        // the whole account would move, and what stays keeps earning and paying what it does.
        const annualFees = keep
          ? new Big(0)
          : new Big(p.monthly_fee).times(12).plus(p.overdraft_fees ? overdraft : 0);
        const lost = keep
          ? balance.gt(0)
            ? interest.times(movable).div(balance)
            : new Big(0)
          : net;
        const gainAt = (apy: Big) => movable.times(apy).div(100).minus(annualFees).minus(lost);
        const baseApy = apyFor(p.apy, movable);
        const bestApy = p.conditional_apy ? apyFor(p.conditional_apy.apy, movable) : baseApy;
        const gain = gainAt(bestApy);
        return {
          product_id: p.id,
          provider: p.provider,
          institutions: p.institutions,
          name: p.name,
          kind: p.kind,
          insurance: p.insurance,
          apy: bestApy.toFixed(2),
          requires: p.conditional_apy?.requires ?? null,
          annual_interest: money(movable.times(bestApy).div(100)),
          annual_fees: money(annualFees),
          annual_gain: money(gain),
          monthly_gain: money(gain.div(12)),
          annual_gain_without_conditions: money(gainAt(baseApy)),
          notes: p.notes ?? null,
          source_url: p.source_url,
          rates_as_of: p.rates_as_of,
          verified_on: p.verified_on,
          stale: stale.has(p.id),
        };
      })
      .filter((a) => new Big(a.annual_gain).gt(0))
      .sort(
        (a, b) =>
          // The owner's pick leads: it's where the money is going, even if another pays more.
          Number(b.product_id === f.chosen_product_id) -
            Number(a.product_id === f.chosen_product_id) ||
          new Big(b.annual_gain).cmp(a.annual_gain),
      );

    if (alternatives[0]) annualLoss = annualLoss.plus(alternatives[0].annual_gain);
    const bestNoConditions = alternatives.reduce(
      (best, a) =>
        new Big(a.annual_gain_without_conditions).gt(best)
          ? new Big(a.annual_gain_without_conditions)
          : best,
      new Big(0),
    );
    annualLossNoConditions = annualLossNoConditions.plus(bestNoConditions);
    return { ...base, alternatives };
  });

  for (const id of picked) worthALook(catalog, id, accounts, ownProduct, stale);

  return {
    as_of: today,
    annual_loss: money(annualLoss),
    monthly_loss: money(annualLoss.div(12)),
    annual_loss_without_conditions: money(annualLossNoConditions),
    accounts,
    warnings,
    assumptions: ASSUMPTIONS,
    disclosure: DISCLOSURE,
  };
}

/** The subtype whose candidates a product of this kind is compared with. */
const KIND_SUBTYPE: Record<Product["kind"], string> = {
  checking: "checking",
  savings: "savings",
  cash_management: "cash management",
};

/**
 * Finds a product that pays clearly more than the owner's pick (`WORTH_A_LOOK_POINTS` more on the
 * cash kept or going there, and at least `WORTH_A_LOOK_MIN_GAIN` a year), and puts the best one
 * on the account that holds the pick, else the first account whose money goes there.
 */
function worthALook(
  catalog: Catalog,
  pickId: string,
  accounts: AccountComparison[],
  ownProduct: Map<string, string>,
  stale: Set<string>,
): void {
  const pick = catalog.products.find((p) => p.id === pickId);
  if (!pick) return;
  const usable = accounts.filter((a) => !a.skipped);
  const holders = usable.filter((a) => a.holds_choice && ownProduct.get(a.account_id) === pickId);
  const movers = usable.filter(
    (a) =>
      a.chosen_product_id === pickId &&
      !(a.holds_choice && ownProduct.get(a.account_id) === pickId),
  );
  const target = holders[0] ?? movers[0];
  if (!target) return;
  const pool = holders
    .reduce((s, a) => s.plus(a.balance), new Big(0))
    .plus(movers.reduce((s, a) => s.plus(a.movable ?? a.balance), new Big(0)));
  if (pool.lte(0)) return;
  const pickApy = apyFor(pick.conditional_apy?.apy ?? pick.apy, pool);
  const kinds = CANDIDATES[KIND_SUBTYPE[pick.kind]] ?? [];
  let best: { p: Product; apy: Big; gain: Big } | null = null;
  for (const p of catalog.products) {
    if (p.id === pickId || p.country !== pick.country || !kinds.includes(p.kind) || stale.has(p.id))
      continue;
    const apy = apyFor(p.conditional_apy?.apy ?? p.apy, pool);
    if (apy.minus(pickApy).lt(WORTH_A_LOOK_POINTS)) continue;
    const gain = pool
      .times(apy.minus(pickApy))
      .div(100)
      .minus(new Big(p.monthly_fee).minus(pick.monthly_fee).times(12));
    if (gain.lt(WORTH_A_LOOK_MIN_GAIN)) continue;
    if (!best || gain.gt(best.gain)) best = { p, apy, gain };
  }
  if (!best) return;
  const { p } = best;
  target.worth_a_look = {
    product_id: p.id,
    provider: p.provider,
    name: p.name,
    insurance: p.insurance,
    apy: best.apy.toFixed(2),
    base_apy: apyFor(p.apy, pool).toFixed(2),
    requires: p.conditional_apy?.requires ?? null,
    pick_product_id: pick.id,
    pick_name: pick.name,
    pick_provider: pick.provider,
    pick_apy: pickApy.toFixed(2),
    on_balance: money(pool),
    annual_gain: money(best.gain),
    notes: p.notes ?? null,
    source_url: p.source_url,
    verified_on: p.verified_on,
  };
}

/**
 * "Wealthfront Cash Account" or "SoFi Savings", not "Wealthfront Brokerage LLC Wealthfront Cash
 * Account" or "SoFi Bank, N.A. SoFi Savings": the provider's legal name only when the product
 * name doesn't already carry the brand.
 */
export function productLabel(provider: string | null | undefined, name: string | null | undefined) {
  const p = provider?.trim() ?? "";
  if (!name) return p;
  const brand = p.split(/[\s,]+/)[0]?.toLowerCase() ?? "";
  return brand && name.toLowerCase().includes(brand) ? name : `${p} ${name}`.trim();
}

export async function readAndCompare(db: AgentDb, catalog: Catalog, today: string) {
  return compareProducts(catalog, await readCashAccounts(db, today), today);
}
