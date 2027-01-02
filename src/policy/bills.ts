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
  /** Its charges move, so `amount` is an estimate. */
  varies?: boolean;
  /** The day it was due, when that has passed and `date` says today. */
  was_due?: string;
  /** Taken off `amount`: what already left the account before its transaction came in. */
  already_left?: string;
}

/** The owner's next paydays, ascending, and where they were worked out from. */
export interface PayCycle {
  paydays: string[];
  basis: "workplace" | "deposits";
  /**
   * What a paycheck usually brings and where it lands, from the paychecks seen landing; absent
   * when none were seen (a bank that shares no transactions).
   */
  paycheck?: { amount: string; account_id: string | null } | null;
}

/**
 * Money expected on a day no schedule shows (decision 0040): a trip, a tax payment, a bonus. The
 * owner or their agent writes it (table planned_money).
 */
export interface PlannedMoney {
  id: string;
  date: string;
  amount: string;
  direction: "in" | "out";
  account_id: string | null;
  label: string;
  added_by: "owner" | "agent";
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
        ...(r.varies ? { varies: true } : {}),
        ...(date < today ? { was_due: date } : {}),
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
  /** What it brought, a positive decimal string, and where it landed (when read for the ledger). */
  amount?: string;
  account_id?: string;
}

/**
 * What the owner's paycheck usually brings and the account it lands in: from the payer seen on
 * the most days (as depositPaydays picks it), deposits up to three days apart summed as one
 * paycheck (a split one), the median of its last three. Null without three paychecks from one
 * payer.
 */
export function typicalPaycheck(
  deposits: Deposit[],
  today: string,
): { amount: string; account_id: string | null } | null {
  const byPayer = new Map<string, Deposit[]>();
  for (const d of deposits) {
    if (d.date > today || !d.amount) continue;
    const key = payerKey(d.payee);
    byPayer.set(key, [...(byPayer.get(key) ?? []), d]);
  }
  const days = (ds: Deposit[]) => new Set(ds.map((d) => d.date)).size;
  const best = [...byPayer.values()].sort((a, b) => days(b) - days(a))[0];
  if (!best) return null;
  const paychecks: { start: string; amount: Big; account_id: string | null }[] = [];
  for (const d of [...best].sort((a, b) => a.date.localeCompare(b.date))) {
    const last = paychecks[paychecks.length - 1];
    if (last && daysBetween(last.start, d.date) <= 3) {
      last.amount = last.amount.plus(d.amount ?? 0);
      last.account_id = d.account_id ?? last.account_id;
    } else {
      paychecks.push({
        start: d.date,
        amount: new Big(d.amount ?? 0),
        account_id: d.account_id ?? null,
      });
    }
  }
  if (paychecks.length < 3) return null;
  const recent = paychecks.slice(-3);
  const amounts = recent.map((p) => p.amount).sort((x, y) => x.cmp(y));
  return { amount: money(amounts[1] as Big), account_id: recent[2]?.account_id ?? null };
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
  bills: { payee: string; kind: string; date: string; amount: string; already_left?: string }[];
  total: Big;
}

type Liability = {
  account_id: string;
  name: string;
  kind: string;
  last_statement_balance: string | null;
  /** The owner added it themselves (decision 0048). */
  added?: boolean;
  minimum_payment: string | null;
  next_payment_due_date: string | null;
  current_balance: string | null;
  institution_name?: string | null;
  last_statement_issue_date?: string | null;
  /** Payments the card took after its last statement was issued (its own record, or posted). */
  paid_since_statement?: string | null;
  /** Refunds and credits the card got after it. */
  refunded_since_statement?: string | null;
  /** What probably left the bank for it, by the bank's balance alone (src/policy/billsLeft.ts). */
  unseen_payment?: string;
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

/**
 * What's still owed on a card's last statement: its balance less the payments made since it was
 * issued, and never more than the card's balance now (a payment the card shows only as a lower
 * balance). New spending after the statement belongs to the next one. Refunds since (`refunds`)
 * clear a statement as payments do, but don't count toward a minimum payment.
 */
export function statementLeft(
  l: Pick<Liability, "last_statement_balance" | "current_balance" | "paid_since_statement">,
  owedOn: string | null = l.last_statement_balance,
  refunds: string | null = null,
): Big {
  const left = new Big(owedOn ?? 0).minus(l.paid_since_statement ?? 0).minus(refunds ?? 0);
  const current = new Big(l.current_balance ?? 0);
  const owed = current.lt(left) ? current : left;
  return owed.gt(0) ? owed : new Big(0);
}

/**
 * What to keep for a statement. Some banks' autopays take it less what was refunded since, others
 * all of it. So a refund frees nothing before the payment; after one that left only the refund,
 * it's done.
 */
export function statementToKeep(l: Liability): Big {
  const done =
    new Big(l.paid_since_statement ?? 0).gt(0) &&
    statementLeft(l, l.last_statement_balance, l.refunded_since_statement).lte(0);
  return done ? new Big(0) : statementLeft(l);
}

/** A card statement falling due by `until`, and what's still owed on it. */
export function statementDue(l: Liability, today: string, until: string, inFull: boolean) {
  if (l.kind !== "credit" || !l.next_payment_due_date) return null;
  let due = l.next_payment_due_date;
  const current = new Big(l.current_balance ?? 0);
  let owed: Big;
  if (due >= today) {
    const paid = new Big(l.paid_since_statement ?? 0);
    const unseen = new Big(l.unseen_payment ?? 0);
    // The same payment, seen by the card or by the bank: whichever says more, never both.
    const most = unseen.gt(paid) ? unseen : paid;
    const now = { ...l, paid_since_statement: most.toFixed(2) };
    owed = inFull ? statementToKeep(now) : statementLeft(now, l.minimum_payment);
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
 * The bills paid from the cash accounts (or by hand) from today through the next payday: the
 * upcoming-money ledger's entries (decision 0040) going out of the bank by then. Autopays, bills
 * paid by hand, card statements falling due (a card's payment the bank shows is left out when the
 * card itself is linked, since its statement says what's due), and one-offs written down. Money
 * expected in isn't counted until it lands, the same as a paycheck.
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
  /** One-offs the owner or their agent wrote down (decision 0040). */
  planned?: PlannedMoney[];
}): BillsUntilPayday {
  const { today } = input;
  const { payday, until, basis } = coverUntil(input.pay, today, input.lateDays);
  const entries = upcomingEntries({
    ...input,
    planned: input.planned ?? [],
    horizonDays: Math.max(BILLS_HORIZON_DAYS, daysBetween(today, until)),
  });
  const bills = entries
    .filter((e) => e.direction === "out" && e.bank_cash && e.date <= until && e.amount !== null)
    .map((e) => ({
      payee: e.label,
      kind: e.bill_kind ?? e.kind,
      date: e.date,
      amount: e.amount as string,
      ...(e.already_left ? { already_left: e.already_left } : {}),
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.payee.localeCompare(b.payee));
  const total = bills.reduce((s, b) => s.plus(b.amount), ZERO);
  return { payday, until, basis, bills, total };
}

export interface UpcomingEntry {
  date: string;
  direction: "in" | "out";
  /** Null for a paycheck whose amount isn't known (its bank shares no transactions). */
  amount: string | null;
  label: string;
  kind: "paycheck" | "autopay" | "bill_by_hand" | "card_statement" | "planned";
  /** The account it leaves or lands in, when known. */
  account_id: string | null;
  /** Leaves or lands in the bank cash the buffer is measured on. */
  bank_cash: boolean;
  /** A paycheck that may already be in the account (its bank pays early): not counted again. */
  may_have_landed?: boolean;
  /** Part of the bill already left the bank, unseen in its transactions yet: `amount` is the rest. */
  already_left?: string;
  /** For autopays and bills: the Spending page's kind (bill, subscription, card_payment...). */
  bill_kind?: string;
  /** planned_money's id and who wrote it, for one-offs. */
  id?: string;
  added_by?: "owner" | "agent";
}

/** The ledger's entries from what Tidysum reads, sorted by date (money in first on a day). */
export function upcomingEntries(input: {
  today: string;
  bills: UpcomingBill[];
  liabilities: Liability[];
  pay: PayCycle | null | undefined;
  planned: PlannedMoney[];
  cashAccountIds: Set<string>;
  payStatementInFull: boolean;
  horizonDays?: number;
}): UpcomingEntry[] {
  const { today, cashAccountIds } = input;
  const until = addDays(today, input.horizonDays ?? BILLS_HORIZON_DAYS);
  const inCash = (id: string | null) => id === null || cashAccountIds.has(id);
  const out: UpcomingEntry[] = [];
  const paycheck = input.pay?.paycheck ?? null;
  for (const day of input.pay?.paydays ?? []) {
    if (day > until) continue;
    out.push({
      date: day,
      direction: "in",
      amount: paycheck?.amount ?? null,
      label: "Paycheck",
      kind: "paycheck",
      account_id: paycheck?.account_id ?? null,
      bank_cash: inCash(paycheck?.account_id ?? null),
      ...(earliestLanding(day) <= today ? { may_have_landed: true } : {}),
    });
  }
  // A card's payment the bank shows is its statement when the card is linked: counted once, as
  // the buffer counts it.
  // A card the owner added may not say what's due; then the bank's word stays.
  const cards = input.liabilities.filter(
    (l) =>
      l.kind === "credit" &&
      l.next_payment_due_date &&
      (!l.added || statementDue(l, today, until, input.payStatementInFull)),
  );
  const linkedCard = (issuer: string | null | undefined) =>
    !!issuer &&
    cards.some(
      (l) =>
        lower(l.institution_name).includes(lower(issuer)) || lower(l.name).includes(lower(issuer)),
    );
  for (const b of input.bills) {
    if (b.date < today || b.date > until) continue;
    if (b.kind === "card_payment" && linkedCard(b.issuer)) continue;
    out.push({
      date: b.date,
      direction: "out",
      amount: b.amount,
      label: b.payee,
      kind: b.by_hand ? "bill_by_hand" : "autopay",
      bill_kind: b.kind,
      ...(b.already_left ? { already_left: b.already_left } : {}),
      account_id: b.account_id,
      bank_cash: b.account_id === null ? b.by_hand : cashAccountIds.has(b.account_id),
    });
  }
  for (const l of input.liabilities) {
    const s = statementDue(l, today, until, input.payStatementInFull);
    if (!s) continue;
    out.push({
      date: s.date,
      direction: "out",
      amount: s.amount,
      label: s.payee,
      kind: "card_statement",
      account_id: l.account_id,
      // Paid from the bank: the payment leaves the cash accounts.
      bank_cash: true,
    });
  }
  for (const p of input.planned) {
    if (p.date < today || p.date > until) continue;
    out.push({
      date: p.date,
      direction: p.direction,
      amount: p.amount,
      label: p.label,
      kind: "planned",
      account_id: p.account_id,
      bank_cash: inCash(p.account_id),
      id: p.id,
      added_by: p.added_by,
    });
  }
  return out.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (a.direction === b.direction ? 0 : a.direction === "in" ? -1 : 1) ||
      a.label.localeCompare(b.label),
  );
}
