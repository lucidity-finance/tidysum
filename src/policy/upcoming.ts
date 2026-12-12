import type Big from "big.js";
import { BILLS_HORIZON_DAYS, type UpcomingEntry, upcomingEntries } from "./bills.js";
import { cashAccounts, cashPosition } from "./cash.js";
import type { Policy } from "./policy.js";
import type { Snapshot } from "./snapshot.js";

export type { UpcomingEntry } from "./bills.js";

// The upcoming-money ledger (decision 0040): every dollar expected to come in or go out over the
// next two months, in one dated list (upcomingEntries in src/policy/bills.ts). Paychecks,
// autopays, bills paid by hand and card statements come from what Tidysum already reads;
// one-offs nobody's schedule shows (a trip, a tax payment, a bonus) are written down by the owner
// or their agent (planned_money). The cash buffer is built from these same entries, and the Cash
// page and the agent read them, so a move is never planned against bills Tidysum knows about.

const money = (b: Big) => b.toFixed(2);
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export interface UpcomingMoney {
  today: string;
  until: string;
  entries: UpcomingEntry[];
  /** One-offs written down for after `until`: not counted yet, listed so they aren't added twice. */
  later: UpcomingEntry[];
  /**
   * Bank cash today, then day by day as the entries land: its lowest point and when, counted
   * `through` the last day every amount is known (the day before a paycheck of unknown amount, or
   * a card's statement after the one listed, would come).
   */
  bank_cash_today: string;
  low_point: { date: string; balance: string; through: string };
  /** What the buffer holds and why, the same figures the Cash page shows. */
  buffer: { amount: string | null; payday: string | null; bills_total: string | null };
}

/** The whole ledger for the owner and their agent: entries, bank cash day by day, the buffer. */
export function upcomingMoney(policy: Policy, snapshot: Snapshot): UpcomingMoney {
  const cashIds = new Set(cashAccounts(policy, snapshot).map((a) => a.id));
  const entries = upcomingEntries({
    today: snapshot.today,
    bills: snapshot.bills ?? [],
    liabilities: snapshot.liabilities,
    pay: snapshot.pay,
    planned: snapshot.planned ?? [],
    cashAccountIds: cashIds,
    payStatementInFull: policy.cards.pay_statement_in_full,
  });
  const until = addDays(snapshot.today, BILLS_HORIZON_DAYS);
  const later: UpcomingEntry[] = (snapshot.planned ?? [])
    .filter((p) => p.date > until)
    .map((p) => ({
      date: p.date,
      direction: p.direction,
      amount: p.amount,
      label: p.label,
      kind: "planned",
      account_id: p.account_id,
      bank_cash: p.account_id === null || cashIds.has(p.account_id),
      id: p.id,
      added_by: p.added_by,
    }));
  // The walk stops where an amount isn't known: a paycheck whose bank shares no transactions,
  // the next statement of a card (only the one due next is known), or past the last payday
  // listed. Beyond that it would take bills off with no paycheck in, or leave a statement out.
  const stops = entries.flatMap((e) =>
    e.kind === "paycheck" && e.amount === null && !e.may_have_landed
      ? [e.date]
      : e.kind === "card_statement"
        ? [addDays(e.date, 28)]
        : [],
  );
  const paydays = entries.filter((e) => e.kind === "paycheck").map((e) => e.date);
  if (paydays.length) stops.push(addDays(paydays[paydays.length - 1] as string, 1));
  const stop = stops.sort()[0] ?? addDays(until, 1);
  const cash = cashPosition(policy, snapshot);
  let balance = cash.liquid;
  let low = { date: snapshot.today, balance };
  for (const e of entries) {
    if (e.date >= stop) break;
    if (!e.bank_cash || e.amount === null || e.may_have_landed) continue;
    balance = e.direction === "in" ? balance.plus(e.amount) : balance.minus(e.amount);
    if (balance.lt(low.balance)) low = { date: e.date, balance };
  }
  const basis = cash.bufferBasis.bills_until_payday as
    | { payday: string | null; bills_total: string }
    | undefined;
  return {
    today: snapshot.today,
    until,
    entries,
    later,
    bank_cash_today: money(cash.liquid),
    low_point: {
      date: low.date,
      balance: money(low.balance),
      through: addDays(stop, -1) < snapshot.today ? snapshot.today : addDays(stop, -1),
    },
    buffer: {
      amount: cash.buffer ? money(cash.buffer) : null,
      payday: basis?.payday ?? null,
      bills_total: basis?.bills_total ?? null,
    },
  };
}
