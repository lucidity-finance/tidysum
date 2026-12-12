import Big from "big.js";
import { type Pay, paydays } from "../retirement/workplace.js";
import { payerKey } from "../spending/paychecks.js";
import { cardIssuer, type SpendingReport } from "../spending/spending.js";

// The bills a "bills until payday" cash buffer covers (decision 0028): what leaves the cash
// accounts by itself before the next paycheck lands, so the bank holds that plus a margin and
// everything above it can be invested. The margin covers a paycheck a day or two late; an owner
// who wants the bills just after payday held too sets `late_days`.
//
// Three kinds of money leave before a payday: the autopays and the bills paid by hand (the
// Spending page's lists, with the account each is paid from next), and card statements falling
// due, read from the card's own statement where it's linked, since a card's payment changes with
// what was spent on it. The next payday comes from the owner's recorded workplace pay schedule, or
// else from the paychecks seen landing in a bank account, or else isn't known and the buffer
// covers a month of bills.

const DAY_MS = 86_400_000;
const ZERO = new Big(0);
const money = (b: Big) => b.toFixed(2);
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + Math.round(n) * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);

/** How far ahead the snapshot lists bills: past any pay period, and the month used without one. */
export const BILLS_HORIZON_DAYS = 62;
/**
 * Some banks (SoFi, Chime and others) pay a paycheck up to two business days before payday, so
 * over a weekend it can land four calendar days early. From then on the paycheck may already be
 * in the account and the cash in it has to last until the payday after, so the buffer covers
 * those bills too. (It counted two calendar days until a Tuesday paycheck landed on the Saturday
 * before: the statement due two days after payday was left out and the cash for it looked spare.)
 */
export const EARLY_PAY_DAYS = 2;

/** The nth `weekday` (0 Sunday) of a month, or the last one when n is -1. */
function nthWeekday(year: number, month: number, weekday: number, n: number): string {
  if (n < 0) {
    const last = new Date(Date.UTC(year, month + 1, 0));
    last.setUTCDate(last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7));
    return last.toISOString().slice(0, 10);
  }
  const first = new Date(Date.UTC(year, month, 1));
  first.setUTCDate(1 + ((weekday - first.getUTCDay() + 7) % 7) + (n - 1) * 7);
  return first.toISOString().slice(0, 10);
}

/** US bank (Federal Reserve) holidays of a year: a Sunday one is kept on the Monday after. */
export function bankHolidays(year: number): Set<string> {
  const fixed = [
    [0, 1],
    [5, 19],
    [6, 4],
    [10, 11],
    [11, 25],
  ].map(([m, d]) => {
    const day = new Date(Date.UTC(year, m as number, d as number));
    if (day.getUTCDay() === 0) day.setUTCDate(day.getUTCDate() + 1);
    return day.toISOString().slice(0, 10);
  });
  return new Set([
    ...fixed,
    nthWeekday(year, 0, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(year, 1, 1, 3), // Presidents Day
    nthWeekday(year, 4, 1, -1), // Memorial Day
    nthWeekday(year, 8, 1, 1), // Labor Day
    nthWeekday(year, 9, 1, 2), // Columbus Day
    nthWeekday(year, 10, 4, 4), // Thanksgiving
  ]);
}

const isBankDay = (day: string) => {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6 && !bankHolidays(Number(day.slice(0, 4))).has(day);
};

/**
 * The first day a paycheck due on `payday` may land: EARLY_PAY_DAYS bank days before it (a payday
 * that is itself a holiday or weekend is paid the bank day before, so count from there). Paydays
 * read from deposits are already landing days, so this errs early: the buffer may count the next
 * period's bills a day or two before the money is in, which only holds investing back.
 */
export function earliestLanding(payday: string): string {
  let day = payday;
  while (!isBankDay(day)) day = addDays(day, -1);
  for (let left = EARLY_PAY_DAYS; left > 0; ) {
    day = addDays(day, -1);
    if (isBankDay(day)) left--;
  }
  return day;
}
/**
 * Bills due this many days after payday are held too, unless the owner sets `late_days`: none by
 * default, since the paycheck lands first. (It was two days until decision 0028 was revised: a big
 * card statement due just after payday kept a whole extra paycheck's worth in the bank, which an
 * early user didn't want.)
 */
export const LATE_PAY_DAYS = 0;
/** Without a known payday, the buffer covers this many days of bills. */
const NO_PAYDAY_DAYS = 31;

const CADENCE_DAYS = { monthly: 30.44, quarterly: 91.3, yearly: 365.25 } as const;
const PER_YEAR = { monthly: 12, quarterly: 4, yearly: 1 } as const;

/** One payment expected to leave an account by itself (or by the owner's hand) soon. */
export interface UpcomingBill {
  /** The autopay's key (`Recurring.key`). */
  key: string;
  payee: string;
  kind: string;
  /** When it's due: the next date its cadence gives, or today when that's already passed. */
  date: string;
  /** Its latest charge, or its recent average when that's higher (a bill that moves). */
  amount: string;
  /** Where it's paid from next; null when that's unknown (paid by hand from no recorded account). */
  account_id: string | null;
  by_hand: boolean;
  /** A card's payment: the issuer it names, so it isn't counted twice with the card's statement. */
  issuer?: string | null;
}

/** The owner's next paydays, ascending, and where they were worked out from. */
export interface PayCycle {
  paydays: string[];
  basis: "workplace" | "deposits";
}

/**
 * The autopays and bills paid by hand due from today through the horizon, every time each comes
 * due. One already past its date but still going is due now: it hasn't left yet.
 */
export function upcomingBills(
  report: Pick<SpendingReport, "recurring" | "payments">,
  today: string,
  horizonDays = BILLS_HORIZON_DAYS,
): UpcomingBill[] {
  const until = addDays(today, horizonDays);
  const out: UpcomingBill[] = [];
  for (const r of [...report.recurring, ...report.payments]) {
    if (!r.active) continue;
    const step = CADENCE_DAYS[r.cadence];
    const perCharge = new Big(r.yearly).div(PER_YEAR[r.cadence]);
    const latest = new Big(r.amount);
    const amount = money(latest.gt(perCharge) ? latest : perCharge);
    if (new Big(amount).lte(0)) continue;
    const by_hand = r.next_from.by_hand;
    const account_id = r.next_from.account_id ?? (by_hand ? null : (r.accounts[0]?.id ?? null));
    let k = 0;
    let date = r.next_date;
    while (date <= until && k < 60) {
      out.push({
        key: r.key,
        payee: r.payee,
        kind: r.kind,
        date: date < today ? today : date,
        amount,
        account_id,
        by_hand,
        ...(r.kind === "card_payment" ? { issuer: r.issuer ?? cardIssuer(r.payee) } : {}),
      });
      k++;
      date = addDays(r.next_date, step * k);
      // An overdue one counts once, today, then follows its cadence from where it should be.
      while (date < today && k < 60) date = addDays(r.next_date, step * ++k);
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
}

/** The paydays after today, from a recorded workplace pay schedule. */
export function workplacePaydays(pay: Pay, today: string, count = 4): string[] {
  const year = Number(today.slice(0, 4));
  const days = [...(paydays(year, pay) ?? []), ...(paydays(year + 1, pay) ?? [])];
  return days.filter((d) => d > today).slice(0, count);
}

/** A paycheck seen landing in a bank account. */
export interface Deposit {
  date: string;
  payee: string;
}

/**
 * The paydays after today, from paychecks seen landing: the payer seen most often over the last
 * few months, three times or more, at a steady gap (weekly to monthly). Null when there's no
 * such pattern.
 */
export function depositPaydays(deposits: Deposit[], today: string, count = 4): string[] | null {
  const byPayer = new Map<string, Set<string>>();
  for (const d of deposits) {
    if (d.date > today) continue;
    const key = payerKey(d.payee);
    const dates = byPayer.get(key) ?? new Set<string>();
    dates.add(d.date);
    byPayer.set(key, dates);
  }
  const best = [...byPayer.values()]
    .map((s) => [...s].sort())
    .filter((s) => s.length >= 3)
    .sort((a, b) => b.length - a.length)[0];
  if (!best) return null;
  const gaps = best.slice(1).map((d, i) => daysBetween(best[i] as string, d));
  // Two deposits a day or two apart are one paycheck split, not a pay period.
  const periods = gaps.filter((g) => g > 3).sort((a, b) => a - b);
  if (periods.length < 2) return null;
  const gap = periods[Math.floor(periods.length / 2)] as number;
  if (gap < 6 || gap > 35) return null;
  const last = best[best.length - 1] as string;
  // A pattern that stopped (no paycheck in two of its periods) says nothing about the next one.
  if (daysBetween(last, today) > gap * 2 + 3) return null;
  const out: string[] = [];
  for (let k = 1; out.length < count && k < 200; k++) {
    const d = addDays(last, gap * k);
    if (d > today) out.push(d);
  }
  return out;
}

export interface BillsUntilPayday {
  /** The next payday, or null when none is known. */
  payday: string | null;
  /** The last day covered: a couple of days past the next payday, or a month out without one. */
  until: string;
  /** workplace or deposits: where the payday came from; month: none was known. */
  basis: PayCycle["basis"] | "month";
  bills: { payee: string; kind: string; date: string; amount: string }[];
  total: Big;
}

type Liability = {
  account_id: string;
  name: string;
  kind: string;
  last_statement_balance: string | null;
  minimum_payment: string | null;
  next_payment_due_date: string | null;
  current_balance: string | null;
  institution_name?: string | null;
};

const lower = (s: string | null | undefined) => (s ?? "").toLowerCase();

/** The next payday the buffer has to last until, and where it came from. */
export function coverUntil(
  pay: PayCycle | null | undefined,
  today: string,
  lateDays = LATE_PAY_DAYS,
) {
  // A payday whose paycheck may already have landed is behind us: the cash has to last until
  // the next one.
  const next = pay?.paydays.find((d) => earliestLanding(d) > today);
  return next && pay
    ? { payday: next, until: addDays(next, lateDays), basis: pay.basis }
    : { payday: null, until: addDays(today, NO_PAYDAY_DAYS), basis: "month" as const };
}

/** A card statement falling due by `until`, and what's still owed on it. */
function statementDue(l: Liability, today: string, until: string, inFull: boolean) {
  if (l.kind !== "credit" || !l.next_payment_due_date) return null;
  let due = l.next_payment_due_date;
  const current = new Big(l.current_balance ?? 0);
  let owed: Big;
  if (due >= today) {
    const statement = new Big((inFull ? l.last_statement_balance : l.minimum_payment) ?? 0);
    // A payment already made since the statement shows as a lower balance.
    owed = current.lt(statement) ? current : statement;
  } else {
    // That statement's date passed: the next one is due about a month later, on what's on the
    // card now.
    while (due < today) due = addDays(due, CADENCE_DAYS.monthly);
    owed = current;
  }
  if (due > until || owed.lte(0)) return null;
  return { payee: `${l.name} statement`, kind: "card_statement", date: due, amount: money(owed) };
}

/**
 * The bills paid from the cash accounts (or by hand) from today through the next payday: autopays,
 * bills paid by hand, and card statements falling due. A card's payment the bank shows is left out
 * when the card itself is linked, since its statement says what's due.
 */
export function billsUntilPayday(input: {
  today: string;
  bills: UpcomingBill[];
  liabilities: Liability[];
  pay: PayCycle | null | undefined;
  cashAccountIds: Set<string>;
  payStatementInFull: boolean;
  /** Days after payday whose bills are held too (the policy's `late_days`). */
  lateDays?: number;
}): BillsUntilPayday {
  const { today } = input;
  const { payday, until, basis } = coverUntil(input.pay, today, input.lateDays);
  const cards = input.liabilities.filter((l) => l.kind === "credit" && l.next_payment_due_date);
  const statements = cards.flatMap((l) => {
    const s = statementDue(l, today, until, input.payStatementInFull);
    return s ? [s] : [];
  });
  const linkedCard = (issuer: string | null | undefined) =>
    !!issuer &&
    cards.some(
      (l) =>
        lower(l.institution_name).includes(lower(issuer)) || lower(l.name).includes(lower(issuer)),
    );
  // Paid by hand from no recorded account counts too: it most likely comes from the bank.
  const paidFromCash = (b: UpcomingBill) =>
    b.account_id === null ? b.by_hand : input.cashAccountIds.has(b.account_id);
  const fromCash = input.bills.filter(
    (b) =>
      b.date >= today &&
      b.date <= until &&
      paidFromCash(b) &&
      !(b.kind === "card_payment" && linkedCard(b.issuer)),
  );
  const bills = [
    ...fromCash.map((b) => ({ payee: b.payee, kind: b.kind, date: b.date, amount: b.amount })),
    ...statements,
  ].sort((a, b) => a.date.localeCompare(b.date) || a.payee.localeCompare(b.payee));
  const total = bills.reduce((s, b) => s.plus(b.amount), ZERO);
  return { payday, until, basis, bills, total };
}
