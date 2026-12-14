import Big from "big.js";
import { apyFor, type Catalog, type Product } from "./catalog.js";
import { type Comparison, isThisProduct, STALE_AFTER_DAYS } from "./compare.js";

// What your agent is watching: every cash account in the catalog, held up against the bank cash
// that stays in the bank and could move, in dollars a year, with what each rate needs and its catches.
// It reads the same comparison the Cash page and deposit_rate read (compareWithSpare), after the
// plan's moves: cash heading to a brokerage or a Roth IRA isn't staying, so it isn't priced here.
// Nothing here is a finding or an action; it is the owner's view of what the agent keeps an eye on,
// so a product beside the owner's own pick is shown with its real numbers instead of hidden.

const DAY_MS = 86_400_000;
const ZERO = new Big(0);
const money = (b: Big) => b.toFixed(2);

export interface WatchedProduct {
  product_id: string;
  provider: string;
  name: string;
  kind: Product["kind"];
  insurance: string;
  /** Its best rate on `Watching.on_balance`, with `requires` met. */
  apy: string;
  /** Its rate with no conditions. */
  base_apy: string;
  requires: string | null;
  monthly_fee: string;
  /** What `on_balance` would earn there in a year, with `requires` met, less its fees. */
  annual_interest: string;
  /** Against what that cash earns where it sits now; negative when it pays less. */
  annual_gain: string;
  annual_gain_without_conditions: string;
  /** What to know before moving to this one: a rate not checked lately. */
  catches: string[];
  notes: string | null;
  source_url: string;
  rates_as_of: string;
  verified_on: string;
  stale: boolean;
}

export interface Watching {
  /**
   * The bank cash that could move: each account's balance today above what it keeps for its job,
   * less what the plan sends elsewhere, never more than its usual (average) balance.
   */
  on_balance: string;
  /** Where `on_balance` sits today, by account, largest first. */
  from: { account_id: string; name: string; amount: string }[];
  /** What `on_balance` earns where it sits now, a year, and as one rate. */
  current_interest: string;
  current_apy: string;
  /** Catalog products whose account holds some of `on_balance`, with the rate it earns now. */
  held: { product_id: string; name: string; provider: string; apy: string }[];
  /** Every catalog product the owner has no account at, best with no conditions first. */
  products: WatchedProduct[];
  /**
   * What holds for any move of this cash, whichever product: a sign-up bonus under way that
   * moving the money or the paycheck could cost. Said once, not on every product.
   */
  catches: string[];
  /** The sign-up bonuses behind `catches`, for a page to word with its own dates. */
  bonuses: { account_name: string | null; until: string | null }[];
  assumptions: string[];
}

export interface BonusUnderWay {
  account_id: string | null;
  /** The last day the money or the paycheck has to stay (keep_until, else the deadline). */
  until: string | null;
}

const ASSUMPTIONS = [
  "Each account is priced on the bank cash that could move: today's balance above what each " +
    "account keeps for its job (never more than its usual balance), less the moves your plan " +
    "already sends to a brokerage or a Roth IRA.",
  "What that cash earns now uses each account's current rate, the same one the Cash page shows.",
  "A product's monthly fee comes off what it would pay. Limited-time boosts and sign-up bonuses " +
    "are left out, from what your accounts earn now too; a bonus under way is named as a catch.",
  "Products are listed best first on what they pay with no conditions; what they pay with their " +
    "conditions met (often a paycheck moved there) is shown beside it.",
];

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
}

/**
 * The watch list for a comparison already adjusted for the plan's moves (withSpareCash), with
 * `leaving` the cash each account sends elsewhere and `bonuses` the sign-up bonuses under way.
 */
export function watchList(
  catalog: Catalog,
  comparison: Comparison,
  leaving: Map<string, Big>,
  bonuses: BonusUnderWay[],
  bonusAccountNames: Map<string, string>,
  today: string,
): Watching {
  const usable = comparison.accounts.filter((a) => !a.skipped && new Big(a.balance).gt(0));
  let pool = ZERO;
  let earning = ZERO;
  // Accounts that put cash in the pool, so the page names only where that cash sits now.
  const pooled: typeof usable = [];
  const from: Watching["from"] = [];
  for (const a of usable) {
    // What could move: today's balance above the account's keep, less what the plan already
    // sends elsewhere, and never more than the usual balance the yearly amounts use. The plan's
    // "what stays" lines read today's balances the same way (src/plan/cashPlan.ts).
    const base = new Big(a.movable ?? a.balance);
    const left = new Big(a.today).minus(a.keep ?? "0").minus(leaving.get(a.account_id) ?? ZERO);
    const stays = left.lte(0) ? ZERO : left.lt(base) ? left : base;
    if (stays.lte(0)) continue;
    pooled.push(a);
    from.push({ account_id: a.account_id, name: a.account_name, amount: money(stays) });
    pool = pool.plus(stays);
    earning = earning.plus(stays.times(a.current.effective_apy).div(100));
  }

  // Catalog products the owner already has an account at, never offered as something to watch.
  const heldIds = new Set(
    catalog.products
      .filter((p) => comparison.accounts.some((a) => isThisProduct(a, p)))
      .map((p) => p.id),
  );
  // Those that hold some of the pooled cash, with what that account earns now.
  const held = new Map<string, Big>();
  for (const a of pooled) {
    for (const p of catalog.products) {
      if (!isThisProduct(a, p)) continue;
      const rate = new Big(a.current.effective_apy);
      const before = held.get(p.id);
      if (!before || rate.gt(before)) held.set(p.id, rate);
    }
  }

  const bonusCatches = bonuses.map((b) => {
    const where = b.account_id ? bonusAccountNames.get(b.account_id) : null;
    return `A sign-up bonus is under way${where ? ` at ${where}` : ""}${b.until ? ` until ${b.until}` : ""}: moving its money or your paycheck before then could cost it.`;
  });

  const products = catalog.products
    // Every kind is listed, checking too: cash could sit in any of them, and the ones that pay
    // less fall to the end on their own.
    .filter((p) => !heldIds.has(p.id))
    .map((p): WatchedProduct => {
      const fees = new Big(p.monthly_fee).times(12);
      const baseApy = apyFor(p.apy, pool);
      const bestApy = p.conditional_apy ? apyFor(p.conditional_apy.apy, pool) : baseApy;
      const at = (apy: Big) => pool.times(apy).div(100).minus(fees);
      const stale = daysBetween(p.verified_on, today) > STALE_AFTER_DAYS;
      return {
        product_id: p.id,
        provider: p.provider,
        name: p.name,
        kind: p.kind,
        insurance: p.insurance,
        apy: bestApy.toFixed(2),
        base_apy: baseApy.toFixed(2),
        requires: p.conditional_apy?.requires ?? null,
        monthly_fee: p.monthly_fee,
        annual_interest: money(at(bestApy)),
        annual_gain: money(at(bestApy).minus(earning)),
        annual_gain_without_conditions: money(at(baseApy).minus(earning)),
        catches: stale
          ? [`Its rate was last checked on ${p.verified_on}; confirm it before moving money.`]
          : [],
        notes: p.notes ?? null,
        source_url: p.source_url,
        rates_as_of: p.rates_as_of,
        verified_on: p.verified_on,
        stale,
      };
    })
    // Best first on what needs nothing more: a better rate that needs the paycheck moved is worth
    // less to someone whose paycheck already has a job, so its conditional gain breaks ties.
    .sort(
      (a, b) =>
        new Big(b.annual_gain_without_conditions).cmp(a.annual_gain_without_conditions) ||
        new Big(b.annual_gain).cmp(a.annual_gain),
    );

  return {
    on_balance: money(pool),
    from: from.sort((x, y) => new Big(y.amount).cmp(x.amount)),
    current_interest: money(earning),
    current_apy: pool.gt(0) ? earning.div(pool).times(100).toFixed(2) : "0.00",
    held: catalog.products
      .filter((p) => held.has(p.id))
      .map((p) => ({
        product_id: p.id,
        name: p.name,
        provider: p.provider,
        apy: (held.get(p.id) ?? ZERO).toFixed(2),
      })),
    products,
    catches: bonusCatches,
    bonuses: bonuses.map((b) => ({
      account_name: (b.account_id && bonusAccountNames.get(b.account_id)) || null,
      until: b.until,
    })),
    assumptions: ASSUMPTIONS,
  };
}
