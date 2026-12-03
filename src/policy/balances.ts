import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";

// A cash account's usual balance: the mean of its daily balances over the last 90 days. The Cash
// page prices each account on it, and the shared cash position (src/policy/cash.ts) uses it to
// tell steady money above the buffer from a paycheck that landed yesterday, so both read the
// same number from here.

export const AVERAGE_BALANCE_DAYS = 90;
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
}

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
    latest_balance_on: string | null;
    average_balance: string | null;
    balance_days: number;
    first_transaction: string | null;
  }>(
    `select a.id,
       latest.current::text as latest_balance,
       to_char(latest.as_of at time zone 'UTC', 'YYYY-MM-DD') as latest_balance_on,
       avgb.average_balance, coalesce(avgb.days, 0)::int as balance_days,
       (select min(t.date)::text from transaction t
        where t.account_id = a.id and t.removed_at is null and not t.pending) as first_transaction
     from account a
     left join lateral (
       select s.current, s.as_of from balance_snapshot s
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
      out.set(r.id, snapshots);
      continue;
    }
    const { rows: flows } = await db.query<{ date: string; amount: string }>(
      `select t.date::text as date, sum(t.amount)::text as amount
       from transaction t
       where t.account_id = $1 and t.removed_at is null and not t.pending and t.date >= $2::date
       group by t.date order by t.date`,
      [r.id, from],
    );
    const balances = rebuildBalances(r.latest_balance, r.latest_balance_on, flows, from, today);
    const sum = [...balances.values()].reduce((s, b) => s.plus(b), ZERO);
    out.set(r.id, {
      average_balance: sum.div(balances.size).toFixed(4),
      balance_days: balances.size,
      balance_rebuilt: true,
    });
  }
  return out;
}
