import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";

// A bank account's whole balance, moved to a brokerage by the owner, that the bank still shows.
//
// Most brokers show a transfer from the bank as cash the same day; the bank posts it a day or
// more later, longer over a weekend. A move an action reports done is known
// (src/policy/onItsWay.ts), but one the owner made themselves is seen only here, at the other
// end. Until the bank shows it leaving, the same dollars would count twice.
//
// A brokerage's cash also rises with a sale, a dividend, a paycheck or money from a bank that
// isn't linked, and saying that left a bank account would be just as wrong. So only what can
// hardly be anything else counts: a rise that is, to the cent, all that one bank account held just
// before it. A part of a balance moved by hand counts at both ends until the bank posts it or an
// action reports it.

/** How long an arrival is held against the bank when the bank never shows it leaving. */
export const ARRIVAL_DAYS = 7;
/** Looks at an account further apart than this don't say when its balance changed. */
const GAP_DAYS = 4;
/** Cash back at a level it had this many days before is an order cancelled or a look that missed. */
const RESTORED_DAYS = 3;
/** Smaller rises are left alone. */
const LEAST = 100;
/** A round amount is one people send from any account, whatever another one holds. */
const ROUND = 10;

const DAY_MS = 86_400_000;
const FETCH_DAYS = ARRIVAL_DAYS + GAP_DAYS + RESTORED_DAYS;

/** An account's balance at one sync. */
export interface Look {
  account_id: string;
  name: string;
  type: string;
  at: string;
  current: string;
  /** Uninvested cash at a brokerage, null when its connection doesn't say; available at a bank. */
  available: string | null;
}

export interface Arrival {
  /** The bank account it left. */
  account_id: string;
  amount: Big;
  /** The brokerage account it reached, and when that was first seen. */
  to: string;
  since: string;
  /** The last look at the bank before then: what the bank shows leaving counts from here. */
  start: string;
}

/** Brokers can give cash in fractions of a cent. */
const cents = (s: string | Big) => new Big(s).round(2);

const daysBetween = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / DAY_MS;

/** The arrivals in these looks, which are oldest first. */
export function findArrivals(looks: Look[], now: Date): Arrival[] {
  const byAccount = new Map<string, Look[]>();
  for (const l of looks) byAccount.set(l.account_id, [...(byAccount.get(l.account_id) ?? []), l]);
  const banks = [...byAccount.values()].filter((l) => l[0]?.type === "depository");
  const rises: { look: Look; rose: Big }[] = [];
  // What left a brokerage: a deposit sent back, or a move to another brokerage.
  const left: Big[] = [];
  for (const list of byAccount.values()) {
    if (list[0]?.type !== "investment") continue;
    list.forEach((look, i) => {
      const before = list[i - 1];
      if (!before) return;
      const grew = new Big(look.current).minus(before.current);
      const known = look.available !== null && before.available !== null;
      const level = (l: Look) => cents((known ? l.available : l.current) ?? "0");
      const rose = level(look).minus(level(before));
      if (rose.lte(-LEAST) && grew.lte(rose.div(2))) left.push(rose.abs());
      if (rose.lt(LEAST) || rose.mod(ROUND).eq(0)) return;
      if (daysBetween(look.at, now.toISOString()) > ARRIVAL_DAYS) return;
      if (daysBetween(before.at, look.at) > GAP_DAYS) return;
      // A sale: more cash, in an account no bigger. The rest may be the market moving meanwhile.
      if (grew.lt(rose.div(2))) return;
      const restored = list
        .slice(0, i - 1)
        .some(
          (l) =>
            daysBetween(l.at, before.at) <= RESTORED_DAYS &&
            level(l).gte(level(look).minus(rose.times("0.02"))),
        );
      if (!restored) rises.push({ look, rose });
    });
  }
  const out: Arrival[] = [];
  for (const { look, rose } of rises.sort((a, b) => a.look.at.localeCompare(b.look.at))) {
    if (left.some((l) => l.eq(rose))) continue;
    const held = banks.flatMap((list) => {
      const last = list.filter((l) => l.at <= look.at).at(-1);
      if (!last || daysBetween(last.at, look.at) > GAP_DAYS) return [];
      // The lower of the two, as the pages read a balance: what could be moved.
      const cash = new Big(last.current);
      const free = last.available === null ? cash : new Big(last.available);
      return rose.eq(cents(free.lt(cash) ? free : cash)) ? [last] : [];
    });
    const [from] = held;
    // Two accounts that held the same don't say which it left; one brokerage linked twice shows
    // the same money twice.
    if (!from || held.length > 1) continue;
    if (out.some((a) => a.account_id === from.account_id && a.amount.eq(rose))) continue;
    out.push({
      account_id: from.account_id,
      amount: rose,
      to: look.name,
      since: look.at,
      start: from.at,
    });
  }
  return out;
}

/**
 * The same, from the balances kept at each sync, less those another bank account shows paying: an
 * outgoing transaction for as much around then. Runs as tidysum_agent.
 */
export async function readArrivals(db: AgentDb, now: Date): Promise<Arrival[]> {
  const { rows } = await db.query<Look>(
    `select a.id as account_id, a.type,
       coalesce(nullif(a.name, ''), a.official_name, 'the brokerage') as name,
       to_char(s.as_of at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
       s.current::text as current, s.available::text as available
     from balance_snapshot s join account a on a.id = s.account_id
     where s.current is not null
       and (a.type = 'investment'
         or (a.type = 'depository' and coalesce(a.subtype, '') not in ('cd', 'hsa')))
       and s.as_of > $1::timestamptz - make_interval(days => $2::int)
       and s.as_of <= $1::timestamptz
     order by a.id, s.as_of`,
    [now.toISOString(), FETCH_DAYS],
  );
  const arrivals = findArrivals(rows, now);
  if (!arrivals.length) return [];
  const { rows: debits } = await db.query<{ account_id: string; amount: string; date: string }>(
    `select t.account_id, t.amount::text as amount, t.date::text as date
       from transaction t join account a on a.id = t.account_id
      where a.type = 'depository' and t.removed_at is null and t.amount >= $2
        and t.date > $1::date - $3::int`,
    [now.toISOString(), LEAST, FETCH_DAYS],
  );
  return arrivals.filter(
    (a) =>
      !debits.some(
        (d) =>
          d.account_id !== a.account_id &&
          cents(d.amount).eq(a.amount) &&
          daysBetween(d.date, a.since) <= GAP_DAYS + 1,
      ),
  );
}
