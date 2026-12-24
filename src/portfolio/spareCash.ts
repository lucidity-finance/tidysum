import Big from "big.js";
import type { Misallocation } from "../misallocation/detect.js";
import type { SnapshotAccount } from "../policy/snapshot.js";
import type { AccountComparison, Comparison } from "../products/compare.js";
import { productLabel } from "../products/compare.js";
import { formatPrice, type Region } from "../region.js";
import { isTaxAdvantaged } from "./allocation.js";
import type { CashFund } from "./brokerage.js";

// spare_cash: cash that sits in the bank above the owner's buffer, priced as what a Treasury bill
// fund would pay on it over the best rate the bank side offers (decision 0016).
//
// A bank is the right home for the buffer: the money is there the same day and FDIC insured. Money
// above the buffer doesn't need that, and a Treasury bill fund in a brokerage the owner already
// has pays about the T-bill yield less a small fee, which is usually more than any savings
// account. The cost is a day or two to get it back (the fund sells in market hours and the cash
// settles the next business day) and no FDIC cover, only US Treasury bills.
//
// It adds to deposit_rate rather than replacing it: deposit_rate prices moving each account to
// the bank the owner picked (or the best one), and this prices the step after, on the part above
// the buffer only, from the rate the bank side pays once deposit_rate's moves are made. The two
// never count the same percentage point twice.
//
// When the owner has a target mix, money above the buffer is new money: the action invests it the
// way the new-money action splits each paycheck and keeps in the fund only what should stay cash.
// It is still priced at the fund's yield, never at a forecast of what stocks would return.
//
// It only runs for users with investing enabled, since a fund is a security.

const ZERO = new Big(0);
const money = (b: Big) => b.toFixed(2);
const trim = (s: string) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);

/** Below this a move isn't worth the owner's time. */
const MIN_GAIN = new Big(1);
/** Below this, one account's part of the move is left where it is. */
const MIN_SOURCE = new Big(50);
/**
 * Below this a year, one account's part is left where it is too: a few dollars a year isn't worth
 * a transfer of its own, least of all out of the account that holds the bills buffer.
 */
const MIN_SOURCE_GAIN = new Big(10);

export interface SpareCashInput {
  region: Region;
  /** deposit_rate's comparison: each account's balance and its rate after deposit_rate's move. */
  comparison: Comparison;
  /** The policy's cash accounts, or null for every compared account. */
  cashAccountIds: string[] | null;
  /** The owner's cash buffer, or null when it can't be worked out yet. */
  buffer: Big | null;
  /**
   * Cash above the buffer from the shared cash position (src/policy/cash.ts): above it both today
   * and on average, the same amount the investment mix counts as cash.
   */
  aboveBuffer: Big;
  /** Ignore spare cash smaller than this. */
  tolerance: string;
  /** An extra-payment finding claims the spare cash for debt, which beats any yield. */
  debtFirst: boolean;
  fund: CashFund | null;
  benchmark: { name: string; yield: string; as_of: string; source_url: string } | null;
  /** Investment accounts outside workplace plans: the taxable ones can take the money. */
  brokerages: SnapshotAccount[];
  /** Whether the owner has a target mix, so the money is invested toward it. */
  investTowardMix: boolean;
  /** The owner picks their own investments (decision 0043): no fund is named as the place for it. */
  ownPicks?: boolean;
  /**
   * The buffer is measured against today's balances (a bills-until-payday buffer, decision 0028),
   * so what each account can give is what it holds today, not its 90-day average.
   */
  todayOnly?: boolean;
  /** The brokerage account the owner picked for spare cash (policy cash.spare_cash_to). */
  spareTo?: string | null;
  /**
   * Cash above the buffer another action already claims, and what for: a Roth IRA contribution
   * comes out of it first (src/retirement/ira.ts), so the same dollars aren't sent two places.
   */
  setAside?: { amount: Big; for: string } | null;
  /** What the set-aside takes from each account, by account id: it isn't staying there either. */
  setAsideFrom?: Map<string, Big> | null;
  /**
   * What each bank account can give, by account id, from the household the planner reads
   * (src/plan/household.ts: what it keeps and its share of the buffer are left), less what the
   * set-aside already takes from it (decision 0030). When given, these are the only rooms used, so
   * the move and the planner can't disagree about the same account.
   */
  rooms?: Map<string, Big> | null;
}

export interface SpareCashResult {
  item: Misallocation | null;
  /** Cash above the buffer, when it could be worked out: tells "moved" from "rates changed". */
  spare: string | null;
  /** Whether the detector ran (it needs the buffer, the fund and the yardstick). */
  ran: boolean;
  warnings: string[];
}

/**
 * The rate an account pays once deposit_rate's move is made: the alternative deposit_rate would
 * suggest, or what it earns now when nothing better is suggested (or the owner's pick is it).
 */
export function rateAfterMove(a: AccountComparison): { apy: Big; product: string | null } {
  const best = a.alternatives[0];
  const suggested =
    !!best &&
    new Big(best.annual_gain).gte(MIN_GAIN) &&
    (!a.chosen_product_id || best.product_id === a.chosen_product_id);
  return suggested && best
    ? { apy: new Big(best.apy), product: productLabel(best.provider, best.name) }
    : { apy: new Big(a.current.effective_apy), product: null };
}

const accountName = (a: AccountComparison) => a.account_name;

/**
 * The brokerage account the money goes to: the one the owner picked, else the biggest taxable one
 * they already have.
 */
function destination(
  brokerages: SnapshotAccount[],
  picked?: string | null,
): SnapshotAccount | null {
  const chosen = picked ? brokerages.find((b) => b.id === picked) : undefined;
  if (chosen) return chosen;
  return (
    brokerages
      .filter((b) => !isTaxAdvantaged(b))
      .sort((x, y) => new Big(y.current ?? 0).cmp(new Big(x.current ?? 0)))[0] ?? null
  );
}

/**
 * Where the buffer stays: the owner's pick when they made one, otherwise wherever the most bank
 * money is left once the spare cash and deposit_rate's moves are gone.
 */
function bufferHome(
  ranked: { a: AccountComparison; after: { product: string | null } }[],
  from: { account_id: string; amount: string }[],
  held: (a: AccountComparison) => Big,
): string | null {
  const holder = ranked.find((r) => r.a.holds_choice);
  if (holder) return accountName(holder.a);
  const picked = ranked.find(
    (r) => r.a.chosen_product_id && r.a.alternatives[0]?.product_id === r.a.chosen_product_id,
  );
  if (picked?.after.product) return picked.after.product;
  const left = new Map<string, Big>();
  for (const { a, after } of ranked) {
    const taken = from.find((f) => f.account_id === a.account_id)?.amount ?? "0";
    const where = after.product ?? accountName(a);
    left.set(where, (left.get(where) ?? ZERO).plus(held(a).minus(taken)));
  }
  return [...left].sort((x, y) => y[1].cmp(x[1]))[0]?.[0] ?? null;
}

export function spareCash(input: SpareCashInput): SpareCashResult {
  const out: SpareCashResult = { item: null, spare: null, ran: false, warnings: [] };
  const { fund, benchmark, buffer, comparison, region } = input;
  if (!fund || !benchmark || !buffer || input.debtFirst) return out;
  out.ran = true;

  const wanted = input.cashAccountIds ? new Set(input.cashAccountIds) : null;
  // What each account holds for this: today's balance when the buffer is measured on it, else the
  // 90-day average the buffer was measured on.
  // With the household's rooms (always today's), today's balance too, so what stays adds up.
  const held = (a: AccountComparison) =>
    new Big(input.todayOnly || input.rooms ? a.today : a.balance);
  const accounts = comparison.accounts.filter(
    (a) => (!wanted || wanted.has(a.account_id)) && !a.skipped && held(a).gt(0),
  );
  // The shared amount above the buffer, never a second sum of the balances here: the mix counts
  // the same dollars as cash, so moving them and counting them can't disagree.
  const claimed = input.setAside?.amount.gt(0) ? input.setAside.amount : ZERO;
  const free = input.aboveBuffer.minus(claimed);
  const spare = free.gt(0) ? free : ZERO;
  out.spare = money(spare);
  if (spare.lte(input.tolerance)) return out;

  // Take the spare cash from where it would earn least once deposit_rate's moves are made, and
  // among those from what earns least today: the buffer keeps the best-paying bank money.
  const ranked = accounts
    .map((a) => ({ a, after: rateAfterMove(a) }))
    .sort(
      (x, y) =>
        x.after.apy.cmp(y.after.apy) ||
        new Big(x.a.current.effective_apy).cmp(y.a.current.effective_apy) ||
        held(y.a).cmp(held(x.a)),
    );
  const from: {
    account_id: string;
    name: string;
    institution: string | null;
    amount: string;
    /** What it earns where it sits now: the money goes straight to the fund from here. */
    apy_now: string;
    apy_after_move: string;
    moves_to: string | null;
  }[] = [];
  let left = spare;
  let gain = ZERO;
  let moved = ZERO;
  for (const { a, after } of ranked) {
    if (left.lte(0)) break;
    // The bank already pays what the fund would: the rest can stay where it is.
    if (after.apy.gte(fund.yardstick)) break;
    // An everyday account kept open on purpose gives only what is above what it keeps.
    const keep = new Big(a.keep ?? 0);
    const room =
      input.rooms?.get(a.account_id) ??
      (input.todayOnly ? held(a).minus(keep) : new Big(a.movable ?? a.balance));
    if (room.lte(0)) continue;
    // Whole dollars, rounded down: the page and the steps show whole dollars, and moving what they
    // say must never take an account below zero (a few cents stay behind instead).
    const take = (left.lt(room) ? left : room).round(0, Big.roundDown);
    // It goes straight from this account to the fund, so it's priced from what it earns here
    // now, and deposit_rate no longer counts it (withSpareCash): never the same dollars twice.
    const now = new Big(a.current.effective_apy);
    const part = take.times(fund.yardstick.minus(now)).div(100);
    // A few dollars, or a few dollars a year, from one more account isn't worth a transfer.
    if (take.lt(MIN_SOURCE) || part.lt(MIN_SOURCE_GAIN)) continue;
    gain = gain.plus(part);
    moved = moved.plus(take);
    left = left.minus(take);
    from.push({
      account_id: a.account_id,
      name: accountName(a),
      institution: a.institution_name,
      amount: money(take),
      apy_now: now.toFixed(2),
      apy_after_move: after.apy.toFixed(2),
      moves_to: after.product,
    });
  }
  if (gain.lt(MIN_GAIN) || moved.lte(input.tolerance)) return out;

  const bankRate = from.reduce((s, f) => s.plus(new Big(f.amount).times(f.apy_now)), ZERO);
  const bankApy = bankRate.div(moved);
  const to = destination(input.brokerages, input.spareTo);
  const keepIn = bufferHome(ranked, from, held);
  // What stays in each bank account once this move and the set-aside are made: the owner reads
  // where the buffer sits from this, not from one account's name.
  const stays = ranked.flatMap(({ a }) => {
    const taken = from.find((f) => f.account_id === a.account_id)?.amount ?? "0";
    const left = held(a)
      .minus(taken)
      .minus(input.setAsideFrom?.get(a.account_id) ?? 0);
    return left.gte(1)
      ? [
          {
            account_id: a.account_id,
            name: accountName(a),
            amount: money(left),
            keep: a.keep ?? null,
          },
        ]
      : [];
  });
  const fundName = `${fund.security.name} (${fund.ticker})`;
  const say = (b: Big) => formatPrice(money(b), region.currency);

  out.item = {
    key: "spare_cash",
    category: "securities",
    detector: "spare_cash",
    summary:
      `About ${say(moved)} of the cash above your ${say(buffer)} buffer` +
      (claimed.gt(0) && input.setAside
        ? `, besides the ${say(claimed)} for ${input.setAside.for},`
        : "") +
      (input.ownPicks
        ? ` is free to invest, in whatever you pick; it earns about ${trim(bankApy.toFixed(2))}% in the bank. ` +
          `For comparison, the ${benchmark.name} is ${trim(benchmark.yield)}% (${benchmark.as_of}).`
        : ` can be invested; it earns about ${trim(bankApy.toFixed(2))}% in the bank. ` +
          `${fundName} pays about ${fund.yardstick.toFixed(2)}% after its fee, in line with the ${benchmark.name} ` +
          `(${trim(benchmark.yield)}% on ${benchmark.as_of}).`),
    annual_cost: money(gain),
    currency: region.currency,
    account_ids: [...from.map((f) => f.account_id), ...(to ? [to.id] : [])],
    product_id: null,
    action: `Move the cash above your buffer to ${to ? to.name : "a brokerage account"}`,
    inputs: {
      spare: money(moved),
      buffer: money(buffer),
      ...(claimed.gt(0) && input.setAside
        ? { set_aside: { amount: money(claimed), for: input.setAside.for } }
        : {}),
      keep_in: keepIn,
      stays,
      bank_apy: bankApy.toFixed(2),
      from,
      to: to ? { id: to.id, name: to.name, institution: to.institution_name ?? null } : null,
      benchmark,
      alternative: {
        ticker: fund.ticker,
        name: fund.security.name,
        expense_ratio: fund.fee.toString(),
        fee_assumed: fund.assumed,
        yield: fund.yardstick.toFixed(2),
      },
      invest_toward_mix: input.investTowardMix,
      own_picks: input.ownPicks === true,
    },
  };
  return out;
}

/**
 * The deposit comparison once the spare cash leaves for the brokerage: each account it comes from
 * keeps a bank move only for what stays behind, and says where the rest is going. The Cash page
 * and deposit_rate read this, so the same dollars never head to a savings account and a fund at
 * once, and the yearly gains add up.
 */
export function withSpareCash(
  comparison: Comparison,
  spare: { from?: { account_id: string; amount: string }[]; to?: { name: string } | null } | null,
  /**
   * Other cash leaving each account for something besides the brokerage (a Roth IRA
   * contribution, decision 0030), by account id: no bank move is counted for it either.
   */
  alsoLeaving?: Map<string, Big>,
): Comparison {
  const from = spare?.from ?? [];
  if (!from.length && !alsoLeaving?.size) return comparison;
  let loss = ZERO;
  let lossNoConditions = ZERO;
  const accounts = comparison.accounts.map((a): AccountComparison => {
    const taken = from.find((f) => f.account_id === a.account_id);
    const other = alsoLeaving?.get(a.account_id);
    let alternatives = a.alternatives;
    let out = a;
    if (taken || other?.gt(0)) {
      // The spare cash is today's money, so what stays behind is today's balance less the job's
      // keep and the move; the bank move is scaled to that share of the usual (average) balance.
      // Without this, an account whose average sits above today's balance kept a bank move for
      // money that's already heading to the brokerage.
      const base = new Big(a.movable ?? a.balance);
      const today = new Big(a.today).minus(a.keep ?? "0");
      const left = today.minus(taken?.amount ?? 0).minus(other ?? 0);
      // A few dollars left behind aren't worth opening an account for.
      const share =
        base.gt(0) && left.gte(MIN_SOURCE) ? (left.gte(base) ? new Big(1) : left.div(base)) : ZERO;
      const scale = (s: string) => money(new Big(s).times(share));
      alternatives = share.gt(0)
        ? alternatives.map((alt) => ({
            ...alt,
            annual_gain: scale(alt.annual_gain),
            monthly_gain: money(new Big(alt.annual_gain).times(share).div(12)),
            annual_gain_without_conditions: scale(alt.annual_gain_without_conditions),
            ...(alt.better_with
              ? {
                  better_with: {
                    ...alt.better_with,
                    annual_gain: scale(alt.better_with.annual_gain),
                  },
                }
              : {}),
          }))
        : [];
      out = {
        ...a,
        alternatives,
        // What actually stays to move (the Cash page's bank move, src/plan/cashPlan.ts).
        ...(share.gt(0) ? { stays: money(left) } : {}),
        ...(other?.gt(0) ? { also_leaving: money(other) } : {}),
        ...(taken
          ? { to_brokerage: { amount: money(new Big(taken.amount)), to: spare?.to?.name ?? null } }
          : {}),
      };
    }
    const best = alternatives[0];
    if (best) loss = loss.plus(best.annual_gain);
    const noCond = alternatives.reduce(
      (m, alt) =>
        new Big(alt.annual_gain_without_conditions).gt(m)
          ? new Big(alt.annual_gain_without_conditions)
          : m,
      ZERO,
    );
    lossNoConditions = lossNoConditions.plus(noCond);
    return out;
  });
  return {
    ...comparison,
    accounts,
    annual_loss: money(loss),
    monthly_loss: money(loss.div(12)),
    annual_loss_without_conditions: money(lossNoConditions),
  };
}
