import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { cardIssuer, cleanPayee, merchantKey } from "../spending/spending.js";
import { addDays } from "./balances.js";
import type { UpcomingBill } from "./bills.js";

// A bill whose money has left the bank before its transaction came in.
//
// Banks update a balance first; the transaction behind it can follow a day or more later. When an
// autopay goes out, the account falls at once while the bill still reads as coming, so the buffer
// held money for a payment that had already been made: the same dollars were missing twice, the
// spare cash looked smaller, and an action to move it was withdrawn (owner, 2026-12-23).
//
// Letting go of money a bill still needs is worse than holding it a day too long, so a fall counts
// as the bill's only with good reason to think so: it came as the bill fell due, no transaction,
// approved move or rise in another account explains it, and either it is the bill's own amount or
// the account is one nothing else is spent from. In that last case the bill's amount is only an
// estimate, so just what left comes off it.

/** The balance to compare with is from this many days before the bill is due, or older. */
const BEFORE_DAYS = 2;
/** A bill may go out this many days before the day its cadence gives. */
const AHEAD_DAYS = 1;
/** An account's last weeks: whether it shares its transactions, and what is spent from it. */
const HISTORY_DAYS = 45;
/** A payment that moves is this share of its estimate or more, and at most that many times it. */
const LEAST = "0.25";
const MOST = "1.5";

interface Liability {
  account_id: string;
  name: string;
  institution_name?: string | null;
  kind: string;
  last_statement_balance: string | null;
  next_payment_due_date: string | null;
  /** Set here: what probably left the bank for it already. Only the buffer reads it. */
  unseen_payment?: string;
}

/** What an account fell by that nothing explains, as a bill due there was paid. */
export interface UnseenDrop {
  amount: Big;
  /** Nothing but bills and transfers leaves this account, by its last weeks. */
  billsOnly: boolean;
  /** Pending charges from the bills' own payees, by bill key: the bank has taken these already. */
  pending: Map<string, Big>;
}

const big = (s: string | null | undefined) => new Big(s ?? 0);
const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
/** Within 2%, or a dollar. */
const slackOf = (amount: Big) => {
  const share = amount.times("0.02");
  return share.gt(1) ? share : new Big(1);
};
/** What a bill that moves may come to, next to its estimate. */
const plausible = (a: Big, estimate: Big) =>
  a.gte(estimate.times(LEAST)) && a.lte(estimate.times(MOST));
const same = (a: Big, b: Big) => a.minus(b).abs().lte(slackOf(b));

/** The bills whose payment may be out already: due by about now, the first time each comes due. */
function dueNow(bills: UpcomingBill[], today: string): UpcomingBill[] {
  const seen = new Set<string>();
  return [...bills]
    .sort((a, b) => a.date.localeCompare(b.date))
    .filter((b) => {
      if (seen.has(b.key)) return false;
      seen.add(b.key);
      return !!b.account_id && b.date <= addDays(today, AHEAD_DAYS);
    });
}

const dueDay = (b: UpcomingBill) => b.was_due ?? b.date;

/** Whether a payee is the one a bill goes to. */
const isPayee = (b: UpcomingBill, payee: string) =>
  b.key === merchantKey(payee) ||
  b.key === merchantKey(cleanPayee(payee)) ||
  (b.kind === "card_payment" && !!b.issuer && cardIssuer(payee) === b.issuer);

interface Txn {
  date: string;
  amount: string;
  pending: boolean;
  payee: string;
  category: string | null;
}

/**
 * What each bank account with a bill due about now fell by since shortly before it was due, that
 * nothing explains. Only transactions going out are taken to explain a fall, and any of them might:
 * money coming in can be listed before the balance has it, and would make up a fall that never
 * happened. `moves` is what approved moves explain (readMoves): an account with one that isn't
 * reported done is left alone, since it may have just been made. Runs as tidysum_agent.
 */
export async function readUnseenDrops(
  db: AgentDb,
  bills: UpcomingBill[],
  today: string,
  moves: { dropped: Map<string, Big>; waiting: Set<string> },
): Promise<Map<string, UnseenDrop>> {
  const since = new Map<string, string>();
  const here = new Map<string, UpcomingBill[]>();
  for (const b of dueNow(bills, today)) {
    const id = b.account_id as string;
    if (moves.waiting.has(id)) continue;
    const day = addDays(dueDay(b), -BEFORE_DAYS);
    const known = since.get(id);
    if (!known || day < known) since.set(id, day);
    here.set(id, [...(here.get(id) ?? []), b]);
  }
  const drops = new Map<string, UnseenDrop>();
  const start = [...since.values()].sort()[0];
  if (!start) return drops;
  // Every bank account, each compared from its own bills' day, the rest from the earliest one.
  const { rows } = await db.query<{
    account_id: string;
    before: string | null;
    before_day: string | null;
    latest: string | null;
    txns: Txn[];
  }>(
    // The lower of current and available, as the pages read a balance.
    `select a.id as account_id, b.cash::text as before, b.day as before_day, l.cash::text as latest,
       coalesce((select json_agg(json_build_object('date', to_char(t.date, 'YYYY-MM-DD'),
           'amount', t.amount::text, 'pending', t.pending,
           'payee', coalesce(nullif(t.merchant_name, ''), t.name, ''),
           'category', coalesce(t.category_detailed, t.category_primary)))
         from transaction t
        where t.account_id = a.id and t.removed_at is null
          and t.date >= least(b.day::date, $4::date - ${HISTORY_DAYS})), '[]') as txns
       from account a
       left join unnest($1::uuid[], $2::date[]) as w(id, since) on w.id = a.id
       left join lateral (select least(current, coalesce(available, current)) as cash,
           to_char(as_of at time zone 'UTC', 'YYYY-MM-DD') as day
         from balance_snapshot s
         where s.account_id = a.id
           and (s.as_of at time zone 'UTC')::date <= coalesce(w.since, $3::date)
         order by s.as_of desc limit 1) b on true
       left join lateral (select least(current, coalesce(available, current)) as cash
         from balance_snapshot s
         where s.account_id = a.id order by s.as_of desc limit 1) l on true
      where a.type = 'depository'`,
    [[...since.keys()], [...since.values()], start, today],
  );
  const during = (r: (typeof rows)[number]) =>
    r.txns.filter((t) => t.date >= (r.before_day as string));
  const total = (ts: Txn[]) => ts.reduce((s, t) => s.plus(big(t.amount).abs()), new Big(0));
  const known = rows.filter((r) => r.before !== null && r.latest !== null && r.before_day !== null);
  /** What each account took in that isn't listed as coming in: its rise, and what it paid out. */
  const rose = known.map((r) => ({
    id: r.account_id,
    by: during(r).reduce((s, t) => s.plus(t.amount), big(r.latest).minus(big(r.before))),
  }));
  for (const r of known) {
    const due = here.get(r.account_id);
    // A bank that shares no transactions can't say what a fall was.
    if (!due || !r.txns.length) continue;
    const out = during(r).filter((t) => big(t.amount).gt(0));
    const billOf = (t: Txn) => (t.pending ? due.find((b) => isPayee(b, t.payee)) : undefined);
    const pending = new Map<string, Big>();
    for (const t of out) {
      const b = billOf(t);
      if (b) pending.set(b.key, (pending.get(b.key) ?? new Big(0)).plus(t.amount));
    }
    const amount = big(r.before)
      .minus(big(r.latest))
      .minus(total(out.filter((t) => !billOf(t))))
      .minus(moves.dropped.get(r.account_id) ?? 0);
    if (amount.lt(1)) continue;
    // It went to another of the owner's accounts.
    if (rose.some((x) => x.id !== r.account_id && x.by.gte(amount.times("0.9")))) continue;
    drops.set(r.account_id, {
      amount,
      billsOnly: r.txns
        .filter((t) => big(t.amount).gt(0) && !due.some((b) => isPayee(b, t.payee)))
        .every((t) => /^(LOAN_PAYMENTS|TRANSFER_OUT(?!_WITHDRAWAL))/.test(t.category ?? "")),
      pending,
    });
  }
  return drops;
}

/**
 * Takes what left each account unseen off the bill it paid. In order: a bill whose own charge is
 * pending; one, or all of them together, whose amount it is; and, from an account nothing else is
 * spent from, the only bill that moves in amount, less what left. A fall that fits none is left
 * alone. A linked card's payment is noted on the card (`unseen_payment`), since the buffer holds
 * its statement. Changes `liabilities` in place and returns the bills.
 */
export function takeOffBills(
  bills: UpcomingBill[],
  liabilities: Liability[],
  drops: Map<string, UnseenDrop>,
  today: string,
): UpcomingBill[] {
  if (!drops.size) return bills;
  const cardOf = (b: UpcomingBill) => {
    if (b.kind !== "card_payment" || !b.issuer) return null;
    const issuer = b.issuer.toLowerCase();
    const cards = liabilities.filter(
      (l) =>
        l.kind === "credit" &&
        l.next_payment_due_date &&
        daysApart(l.next_payment_due_date, dueDay(b)) <= 7 &&
        big(l.last_statement_balance).gt(0) &&
        `${l.institution_name ?? ""} ${l.name}`.toLowerCase().includes(issuer),
    );
    return cards.length === 1 ? (cards[0] as Liability) : null;
  };
  const due = dueNow(bills, today).map((bill) => {
    const card = cardOf(bill);
    return { bill, card, amount: big(card ? card.last_statement_balance : bill.amount) };
  });
  type Due = (typeof due)[number];
  const moves = (d: Due) => !!d.card || !!d.bill.varies;
  const changed = new Map<UpcomingBill, UpcomingBill | null>();
  const paid = (d: Due, took: Big) => {
    if (d.card) d.card.unseen_payment = took.toFixed(2);
    else changed.set(d.bill, null);
  };
  for (const [account, drop] of drops) {
    let here = due.filter((d) => d.bill.account_id === account);
    let left = drop.amount;
    for (const d of here) {
      const charge = drop.pending.get(d.bill.key);
      if (!charge || left.lt(charge.minus(slackOf(charge)))) continue;
      // The payee may be charging for something else: it has to come to about the bill.
      if (!(moves(d) ? plausible(charge, d.amount) : same(charge, d.amount))) continue;
      paid(d, charge);
      left = left.minus(charge);
      here = here.filter((x) => x !== d);
    }
    if (left.lt(1) || !here.length) continue;
    const one = here.find((d) => same(left, d.amount));
    if (one) {
      paid(one, left);
      continue;
    }
    if (
      same(
        left,
        here.reduce((s, d) => s.plus(d.amount), new Big(0)),
      )
    ) {
      for (const d of here) paid(d, d.amount);
      continue;
    }
    const moving = here.filter(moves);
    const d = moving.length === 1 ? moving[0] : undefined;
    if (!d || !drop.billsOnly) continue;
    if (!plausible(left, d.amount)) continue;
    const rest = d.amount.minus(left);
    if (d.card || rest.lte(slackOf(d.amount))) paid(d, left);
    else {
      changed.set(d.bill, {
        ...d.bill,
        amount: rest.toFixed(2),
        already_left: left.toFixed(2),
      });
    }
  }
  return bills.flatMap((b) => {
    const now = changed.get(b);
    return now === undefined ? [b] : now ? [now] : [];
  });
}
