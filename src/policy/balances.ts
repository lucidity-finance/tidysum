import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";

// A cash account's usual balance: the mean of its daily balances over the last 90 days. The Cash
// page prices each account on it, and the shared cash position (src/policy/cash.ts) uses it to
// tell steady money above the buffer from a paycheck that landed yesterday, so both read the
// same number from here.
//
// The usual balance looks back, so after most of an account's money moves out in one transfer
// (to a brokerage, an IRA, a new bank) the old days would keep promising interest on money that's
// gone. The average starts again on the day of such a move.

export const AVERAGE_BALANCE_DAYS = 90;
/**
 * A transfer that takes at least this share of the balance starts the usual balance again: it
 * leaves no more behind than it took.
 */
export const RESTART_SHARE = "0.5";
const MIN_MOVE = new Big(100);
const DAY_MS = 86_400_000;
const ZERO = new Big(0);

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * An account's closing balance on each day from `from` to `to`, rebuilt from its latest balance
 * (`latest`, synced on `latestOn`) and its posted flows (Plaid's sign: positive = money out):
 * B(d) = latest + (flows dated after d, up to latestOn) - (flows dated after latestOn, up to d).
 * Flows dated before `from` cancel out, so callers only need to pass flows from `from` on.
 */
export function rebuildBalances(
  latest: string,
  latestOn: string,
  flows: { date: string; amount: string }[],
  from: string,
  to: string,
): Map<string, Big> {
  const byDay = new Map<string, Big>();
  for (const f of flows) byDay.set(f.date, (byDay.get(f.date) ?? ZERO).plus(f.amount));
  const totalUpTo = (day: string) =>
    flows.reduce((s, f) => (f.date <= day ? s.plus(f.amount) : s), ZERO);
  const base = new Big(latest).plus(totalUpTo(latestOn));
  const out = new Map<string, Big>();
  let cumulative = totalUpTo(addDays(from, -1));
  for (let d = from; d <= to; d = addDays(d, 1)) {
    cumulative = cumulative.plus(byDay.get(d) ?? ZERO);
    out.set(d, base.minus(cumulative));
  }
  return out;
}

export interface AverageBalance {
  /**
   * Mean of the daily balances over the past 90 days: rebuilt from transactions when they cover
   * all 90 days, otherwise each day's last snapshot. null without either.
   */
  average_balance: string | null;
  balance_days: number;
  /** Whether average_balance was rebuilt from transactions rather than snapshots. */
  balance_rebuilt: boolean;
  /** The day most of the balance moved out in one transfer, when the average starts there. */
  balance_since?: string;
}

/**
 * The last day transfers out took most of the balance: at least what they left behind that day
 * (`closings`: the balance at the end of each day known, in order; a day without one reads the
 * next one known). Comparing with what was left, not the day before, keeps a paycheck that lands
 * and is partly swept away the same day from counting. Null when there was none.
 */
export function restartDay(closings: Map<string, Big>, movedOut: Map<string, Big>): string | null {
  const days = [...closings.keys()];
  const out = [...movedOut].filter(([, m]) => m.gt(0)).sort(([a], [b]) => b.localeCompare(a));
  for (const [day, moved] of out) {
    const at = days.find((d) => d >= day);
    const left = at === undefined ? undefined : closings.get(at);
    // A few dollars that empty an account already near zero aren't money moving away.
    if (left && moved.gte(MIN_MOVE) && moved.gte(left.gt(0) ? left : new Big(0))) return day;
  }
  return null;
}

/** What moves out without leaving: transfers, except a sweep into a savings account beside it. */
const MOVED_OUT = `t.category_primary = 'TRANSFER_OUT' and t.amount > 0
  and coalesce(t.category_detailed, '') <> 'TRANSFER_OUT_SAVINGS'`;

/** The 90-day average balance of each account in `ids`, read through row-level security. */
export async function readAverageBalances(
  db: AgentDb,
  today: string,
  ids: string[],
): Promise<Map<string, AverageBalance>> {
  const out = new Map<string, AverageBalance>();
  if (ids.length === 0) return out;
  const { rows } = await db.query<{
    id: string;
    latest_balance: string | null;
    latest_available: string | null;
    pending_out: string;
    pending_moved: string;
    latest_balance_on: string | null;
    average_balance: string | null;
    balance_days: number;
    first_transaction: string | null;
  }>(
    `select a.id,
       latest.current::text as latest_balance,
       latest.available::text as latest_available,
       (select coalesce(sum(t.amount), 0)::text from transaction t
        where t.account_id = a.id and t.removed_at is null and t.pending and t.amount > 0)
         as pending_out,
       (select coalesce(sum(t.amount), 0)::text from transaction t
        where t.account_id = a.id and t.removed_at is null and t.pending and t.amount > 0
          and ${MOVED_OUT}) as pending_moved,
       to_char(latest.as_of at time zone 'UTC', 'YYYY-MM-DD') as latest_balance_on,
       avgb.average_balance, coalesce(avgb.days, 0)::int as balance_days,
       (select min(t.date)::text from transaction t
        where t.account_id = a.id and t.removed_at is null and not t.pending) as first_transaction
     from account a
     left join lateral (
       select s.current, s.available, s.as_of from balance_snapshot s
       where s.account_id = a.id and s.current is not null
       order by s.as_of desc limit 1
     ) latest on true
     left join lateral (
       select avg(d.current)::text as average_balance, count(*) as days from (
         select distinct on (s.as_of::date) s.current from balance_snapshot s
         where s.account_id = a.id and s.current is not null
           and s.as_of >= $1::date - ${AVERAGE_BALANCE_DAYS} and s.as_of < $1::date + 1
         order by s.as_of::date, s.as_of desc
       ) d
     ) avgb on true
     where a.id = any($2::uuid[])`,
    [today, ids],
  );
  // A few days of snapshots (a newly linked account) can land on a payday and say little about
  // the usual balance, so when the transactions cover the whole window, rebuild every day.
  const from = addDays(today, -(AVERAGE_BALANCE_DAYS - 1));
  for (const r of rows) {
    // Many banks leave pending debits out of the current balance (the available one shows them):
    // what's there once they post. The available balance says which kind of bank it is; without
    // one, pending debits aren't taken off. Never above the current balance (an available
    // balance can include an overdraft line) or below zero.
    const current = r.latest_balance === null ? null : new Big(r.latest_balance);
    let settled = current;
    if (current && r.latest_available !== null && new Big(r.pending_out).gt(0)) {
      const less = current.minus(r.pending_out);
      const available = new Big(r.latest_available);
      const floor = available.gt(current) ? current : available;
      settled = less.gt(floor) ? less : floor;
      if (settled.lt(0)) settled = new Big(0);
    }
    // Most of it is leaving in a pending transfer: the usual balance starts again from what's left.
    const pendingMoved = new Big(r.pending_moved);
    if (current?.gt(0) && settled && pendingMoved.gt(0) && pendingMoved.gte(settled)) {
      out.set(r.id, {
        average_balance: settled.toFixed(4),
        balance_days: 1,
        balance_rebuilt: false,
        balance_since: today,
      });
      continue;
    }
    const snapshots: AverageBalance = {
      average_balance: r.average_balance,
      balance_days: r.balance_days,
      balance_rebuilt: false,
    };
    if (
      r.latest_balance === null ||
      r.latest_balance_on === null ||
      !r.first_transaction ||
      r.first_transaction > from
    ) {
      out.set(
        r.id,
        r.average_balance === null
          ? snapshots
          : await fromSnapshots(db, r.id, from, today, snapshots),
      );
      continue;
    }
    const { rows: flows } = await db.query<{ date: string; amount: string; moved_out: string }>(
      `select t.date::text as date, sum(t.amount)::text as amount,
         coalesce(sum(t.amount) filter (where ${MOVED_OUT}), 0)::text as moved_out
       from transaction t
       where t.account_id = $1 and t.removed_at is null and not t.pending and t.date >= $2::date
       group by t.date order by t.date`,
      [r.id, from],
    );
    const balances = rebuildBalances(r.latest_balance, r.latest_balance_on, flows, from, today);
    const since = restartDay(balances, new Map(flows.map((f) => [f.date, new Big(f.moved_out)])));
    const kept = [...balances].filter(([d]) => !since || d >= since).map(([, b]) => b);
    const sum = kept.reduce((s, b) => s.plus(b), ZERO);
    out.set(r.id, {
      average_balance: sum.div(kept.length).toFixed(4),
      balance_days: kept.length,
      balance_rebuilt: true,
      ...(since ? { balance_since: since } : {}),
    });
  }
  return out;
}

/**
 * The snapshot average of an account whose transactions don't cover the window, starting again
 * after the last transfer that took most of it (each day's last snapshot is its closing balance).
 */
async function fromSnapshots(
  db: AgentDb,
  id: string,
  from: string,
  today: string,
  all: AverageBalance,
): Promise<AverageBalance> {
  const { rows: moved } = await db.query<{ date: string; moved_out: string }>(
    `select t.date::text as date, sum(t.amount)::text as moved_out
       from transaction t
      where t.account_id = $1 and t.removed_at is null and not t.pending and ${MOVED_OUT}
        and t.date >= $2::date
      group by t.date`,
    [id, from],
  );
  if (!moved.length) return all;
  const { rows: days } = await db.query<{ day: string; current: string }>(
    `select distinct on (s.as_of::date) s.as_of::date::text as day, s.current::text as current
       from balance_snapshot s
      where s.account_id = $1 and s.current is not null
        and s.as_of >= $2::date and s.as_of < $3::date + 1
      order by s.as_of::date, s.as_of desc`,
    [id, from, today],
  );
  const closings = new Map(days.map((d) => [d.day, new Big(d.current)]));
  const since = restartDay(closings, new Map(moved.map((m) => [m.date, new Big(m.moved_out)])));
  if (!since) return all;
  const kept = days.filter((d) => d.day >= since).map((d) => new Big(d.current));
  if (!kept.length) return all;
  return {
    average_balance: kept
      .reduce((s, b) => s.plus(b), ZERO)
      .div(kept.length)
      .toFixed(4),
    balance_days: kept.length,
    balance_rebuilt: false,
    balance_since: since,
  };
}
