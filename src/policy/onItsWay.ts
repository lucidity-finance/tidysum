import Big from "big.js";
import { loggable } from "../db/loggable.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { readArrivals } from "./arrivals.js";
import { RESTART_SHARE } from "./balances.js";

// Money already sent from a bank account that the bank doesn't show leaving yet.
//
// A transfer the owner's agent starts (a move to the brokerage, an IRA contribution) leaves the
// bank at once, but the bank's balance can show it a day or more later, while the brokerage often
// shows it as buying power the same day. Counted from both balances, the same dollars sit in the
// bank above the buffer and in the brokerage, and every page built on them (the Cash page, the mix,
// the spare-cash suggestion) counts them twice. So once the action's move step is reported done,
// that amount is gone from the account it left until the bank shows it, as a debit (posted or
// pending) or as a balance that dropped by about that much since the report, or until DAYS have
// passed (a move that never shows by then is the bank's to explain, not money to keep
// subtracting).
//
// An account's whole balance that the owner moved to a brokerage themselves is seen from the other
// end (src/policy/arrivals.ts), and counts the same way for a shorter while.

/** How long a reported move counts as on its way when the bank never shows it. */
export const DAYS = 10;

export interface OnItsWay {
  account_id: string;
  amount: string;
  /** Where it went, as the action names it. */
  to: string | null;
  /** When the agent (or the owner) reported the move done, or the brokerage first showed it. */
  since: string;
  /** Null for a move seen only where it arrived. */
  action_id: string | null;
}

interface Row {
  id: string;
  decided_at: string | null;
  finding_key: string | null;
  steps: { text: string }[] | null;
  inputs: Record<string, unknown> | null;
  transfers: { seq: number; from_account_id: string; amount: string; to: string | null }[];
  /** Approved, so the move may still be to come. */
  open: boolean;
  events: { at: string; event: string; step: number | null }[];
}

interface Move {
  step: number | null;
  account_id: string;
  amount: Big;
  to: string | null;
}

const big = (s: unknown) => {
  try {
    return typeof s === "string" || typeof s === "number" ? new Big(s) : null;
  } catch {
    return null;
  }
};

/** Dollar amounts written in a step, "$7,500" or "$1,234.56", in order. */
const amountsIn = (text: string | undefined) =>
  [...(text ?? "").matchAll(/\$(\d{1,3}(?:,\d{3})*(?:\.\d{2})?)\b/g)].map(
    (m) => new Big((m[1] ?? "0").replace(/,/g, "")),
  );

/** The step a move is done in: the first step whose text starts with `verb`, 1-based. */
const stepOf = (steps: { text: string }[] | null, verb: RegExp) => {
  const i = (steps ?? []).findIndex((s) => verb.test(s.text));
  return i >= 0 ? i + 1 : null;
};

/** What an approved action moves out of a bank account, and in which step. */
export function movesOf(r: Row): Move[] {
  const detector = r.finding_key?.replace(/:.*/, "");
  const i = r.inputs ?? {};
  if (detector === "spare_cash") {
    const to = (i.to as { name?: string } | null)?.name ?? null;
    const step = stepOf(r.steps, /^Move\b/);
    const from = ((i.from as { account_id: string; amount: string }[] | undefined) ?? []).flatMap(
      (f) => {
        const amount = big(f.amount);
        return amount?.gt(0) ? [{ account_id: f.account_id, amount }] : [];
      },
    );
    // The step as last shown is what the agent moved: approved actions follow fresh numbers, so
    // it can differ from what was approved. Each account's part scales with it.
    const shown = step ? amountsIn(r.steps?.[step - 1]?.text)[0] : undefined;
    const approved = from.reduce((s, f) => s.plus(f.amount), new Big(0));
    const scale = shown?.gt(0) && approved.gt(0) ? shown.div(approved) : new Big(1);
    return from.map((f) => ({
      step,
      account_id: f.account_id,
      amount: new Big(f.amount.times(scale).toFixed(2)),
      to,
    }));
  }
  if (detector === "roth_ira" && i.kind === "contribute") {
    const from = (i.from_account as { id?: string } | null)?.id;
    // The part that comes from bank cash now. What comes from paychecks as they land never sat
    // above the buffer, so there is nothing to take off for it.
    const now = big(i.available_now);
    if (now?.lt(1)) return [];
    const step = stepOf(r.steps, /^Contribute\b/);
    const text = step ? r.steps?.[step - 1]?.text : undefined;
    // As last shown: "Contribute $7,500 …", or "…: about $3,000 now from the cash above …".
    const nowShown = text?.match(/about (\$[\d,.]+) now\b/)?.[1];
    const shown = nowShown ? amountsIn(nowShown)[0] : amountsIn(text)[0];
    const full = big(i.amount);
    const amount = shown?.gt(0) ? shown : now?.lt(full ?? now) ? now : full;
    const lands = i.route === "direct" ? i.roth_account : i.traditional_account;
    const to = (lands as { name?: string } | null)?.name ?? null;
    return from && amount?.gt(0) ? [{ step, account_id: from, amount, to }] : [];
  }
  // An agent's own transfers: each is its own step when Tidysum wrote the steps from them.
  const own = !r.steps?.length;
  return r.transfers.flatMap((t) => {
    const amount = big(t.amount);
    return amount?.gt(0)
      ? [{ step: own ? t.seq : null, account_id: t.from_account_id, amount, to: t.to }]
      : [];
  });
}

/** When a move was reported done: its step, else the whole action finished or done by the owner. */
export function doneAt(events: Row["events"], step: number | null): string | null {
  const last = (pick: (e: Row["events"][number]) => boolean) =>
    events
      .filter(pick)
      .reduce<string | null>(
        (at, e) => (!at || Date.parse(e.at) > Date.parse(at) ? e.at : at),
        null,
      );
  const ticked = step ? last((e) => e.event === "action.step_done" && e.step === step) : null;
  // A step unticked on the Actions page after it was ticked (decision 0036) isn't done.
  const unticked = step ? last((e) => e.event === "action.step_undone" && e.step === step) : null;
  const stepDone =
    ticked && !(unticked && Date.parse(unticked) > Date.parse(ticked)) ? ticked : null;
  return stepDone ?? last((e) => e.event === "action.finished" || e.event === "action.owner_did");
}

/**
 * Money on its way out of each bank account: moves an approved, done or confirmed action reported
 * done in the last DAYS days that the bank doesn't show yet. A move shows as an outgoing
 * transaction on that account (within 5% or a dollar, dated from the day before the action was
 * approved on, as the owner may have done it before saying so; each transaction matches one
 * move), or as the account's balance having dropped by about that much since the report. With
 * them, balances a brokerage shows arriving that no action reported. Runs as tidysum_agent.
 */
export async function readOnItsWay(db: AgentDb, now = new Date()): Promise<OnItsWay[]> {
  return (await readMoves(db, now)).out;
}

/**
 * The same, with what else the moves say of each account's balance (src/policy/billsLeft.ts):
 * `dropped`, what they explain of a fall no transaction shows yet, and `waiting`, the accounts an
 * approved move leaves that isn't reported done, which may have just been made.
 */
export async function readMoves(
  db: AgentDb,
  now = new Date(),
): Promise<{ out: OnItsWay[]; dropped: Map<string, Big>; waiting: Set<string> }> {
  const dropped = new Map<string, Big>();
  const waiting = new Set<string>();
  const since = new Date(now.getTime() - DAYS * 86_400_000).toISOString();
  const { rows } = await db.query<Row>(
    `select p.id, to_json(p.decided_at)#>>'{}' as decided_at, p.finding_key, p.steps,
       p.state = 'approved' as open,
       -- What was approved; an action approved before Tidysum kept that reads its finding.
       coalesce(p.drafted_from->'inputs',
         (select m.inputs from misallocation m where m.key = p.finding_key)) as inputs,
       coalesce((select json_agg(json_build_object('seq', a.seq,
           'from_account_id', a.from_account_id, 'amount', a.amount::text, 'to', ta.name))
         from proposal_action a left join account ta on ta.id = a.to_account_id
        where a.proposal_id = p.id and a.kind = 'transfer'), '[]') as transfers,
       coalesce((select json_agg(json_build_object('at', e.at, 'event', e.event,
           'step', (e.data->>'step')::int) order by e.id)
         from audit_event e
        where e.proposal_id = p.id
          and e.event in ('action.step_done', 'action.step_undone', 'action.finished',
            'action.owner_did')), '[]')
         as events
       from proposal p
      where p.state in ('approved', 'done', 'confirmed')
        and (p.state = 'approved' or exists (select 1 from audit_event e
          where e.proposal_id = p.id
            and e.event in ('action.step_done', 'action.finished', 'action.owner_did')
            and e.at > $1::timestamptz))`,
    [since],
  );
  const moves = rows.flatMap((r) =>
    movesOf(r).flatMap((m) => {
      const at = doneAt(r.events, m.step);
      if (!at && r.open) waiting.add(m.account_id);
      return at && Date.parse(at) > Date.parse(since)
        ? [
            {
              ...m,
              since: new Date(at).toISOString(),
              action_id: r.id,
              // When the money could start to leave: approval, else the report.
              start: new Date(
                r.decided_at ? Date.parse(r.decided_at) : Date.parse(at),
              ).toISOString(),
              // Debits count from the day before approval, or from the window's start.
              from: new Date(
                Math.max(
                  Date.parse(since),
                  r.decided_at ? Date.parse(r.decided_at) - 86_400_000 : 0,
                ),
              )
                .toISOString()
                .slice(0, 10),
            },
          ]
        : [];
    }),
  );
  const seen: Pending[] = [...moves];
  const arrivals = await readArrivals(db, now).catch((err) => {
    // What was reported still counts.
    console.warn(`Couldn't read what reached the brokerages: ${loggable(err)}`);
    return [];
  });
  for (const a of arrivals) {
    // A move reported around then is this one, at the amount the action gives.
    const around = Date.parse(a.start) - 3 * 86_400_000;
    if (moves.some((m) => m.account_id === a.account_id && Date.parse(m.since) > around)) continue;
    const from = new Date(Date.parse(a.start) - 86_400_000).toISOString().slice(0, 10);
    seen.push({ ...a, action_id: null, from });
  }
  if (!seen.length) return { out: [], dropped, waiting };
  const { rows: debits } = await db.query<{
    id: string;
    account_id: string;
    amount: string;
    date: string;
  }>(
    `select t.plaid_transaction_id as id, t.account_id, t.amount::text, t.date::text
       from transaction t
      where t.account_id = any($1::uuid[]) and t.removed_at is null and t.amount > 0
        and t.date >= $2::date - 1`,
    [[...new Set(seen.map((m) => m.account_id))], since.slice(0, 10)],
  );
  const used = new Set<string>();
  const unmatched: Pending[] = [];
  // Oldest first, so an earlier move takes the earlier debit.
  for (const m of seen.sort((a, b) => a.since.localeCompare(b.since))) {
    const slack = m.amount.times("0.02").gt(1) ? m.amount.times("0.02") : new Big(1);
    const match = debits.find(
      (d) =>
        !used.has(d.id) &&
        d.account_id === m.account_id &&
        d.date >= m.from &&
        new Big(d.amount).minus(m.amount).abs().lte(slack),
    );
    if (match) used.add(match.id);
    else unmatched.push(m);
  }
  if (!unmatched.length) return { out: [], dropped, waiting };
  // A bank can show a transfer in its balance before its transaction feed has it. What the
  // balance (the lower of current and available, as the pages read it) fell by since the earliest
  // of these moves could start, beyond what the account's transactions since then explain, is
  // money that left unseen: it accounts for moves oldest first.
  const accounts = [...new Set(unmatched.map((m) => m.account_id))];
  const startOf = (id: string) =>
    unmatched
      .filter((m) => m.account_id === id)
      .map((m) => m.start)
      .sort()[0] ?? now.toISOString();
  const { rows: balances } = await db.query<{
    account_id: string;
    before: string | null;
    before_day: string | null;
    latest: string | null;
    explained: string | null;
    lowest: string | null;
    spent: string | null;
  }>(
    `select a.id as account_id, b.today::text as before, b.day as before_day,
       l.today::text as latest,
       (select coalesce(sum(t.amount), 0)::text from transaction t
         where t.account_id = a.id and t.removed_at is null and t.date >= b.day::date) as explained,
       (select min(least(s.current, coalesce(s.available, s.current)))::text from balance_snapshot s
         where s.account_id = a.id and s.as_of > a.since) as lowest,
       (select coalesce(sum(t.amount), 0)::text from transaction t
         where t.account_id = a.id and t.removed_at is null and t.amount > 0
           and t.date >= b.day::date) as spent
       from unnest($1::uuid[], $2::timestamptz[]) as a(id, since)
       left join lateral (select least(current, coalesce(available, current)) as today,
           to_char(as_of at time zone 'UTC', 'YYYY-MM-DD') as day
         from balance_snapshot s
         where s.account_id = a.id and s.as_of <= a.since order by s.as_of desc limit 1) b on true
       left join lateral (select least(current, coalesce(available, current)) as today
         from balance_snapshot s
         where s.account_id = a.id order by s.as_of desc limit 1) l on true`,
    [accounts, accounts.map(startOf)],
  );
  const drop = new Map<string, Big>();
  // The furthest it fell, whatever came in after: an emptied account may have been filled again.
  const lowest = new Map<string, Big>();
  for (const b of balances) {
    if (b.before === null || b.latest === null || b.before_day === null) continue;
    // Transactions are positive going out: a balance that fell by exactly them left nothing over.
    const left = new Big(b.before).minus(b.latest).minus(b.explained ?? 0);
    if (left.gt(0)) drop.set(b.account_id, left);
    if (b.lowest !== null)
      lowest.set(b.account_id, new Big(b.before).minus(b.lowest).minus(b.spent ?? 0));
  }
  const out: OnItsWay[] = [];
  for (const m of unmatched) {
    const fell = drop.get(m.account_id);
    // A reported amount is about what left; an arrival is exactly it.
    const least = m.amount.times(m.action_id ? "0.9" : "0.98");
    if (fell?.gte(least) || (!m.action_id && lowest.get(m.account_id)?.gte(least))) {
      drop.set(m.account_id, (fell ?? new Big(0)).minus(m.amount));
      dropped.set(m.account_id, (dropped.get(m.account_id) ?? new Big(0)).plus(m.amount));
      continue;
    }
    out.push({
      account_id: m.account_id,
      amount: m.amount.toFixed(2),
      to: m.to,
      since: m.since,
      action_id: m.action_id,
    });
  }
  return { out, dropped, waiting };
}

/** A move being matched with what the bank shows. */
interface Pending {
  account_id: string;
  amount: Big;
  to: string | null;
  since: string;
  action_id: string | null;
  /** When the money could start to leave, and the first day a debit counts from. */
  start: string;
  from: string;
}

/** The money on its way out of each account, added up. */
export function totalsByAccount(moves: OnItsWay[]): Map<string, Big> {
  const out = new Map<string, Big>();
  for (const m of moves)
    out.set(m.account_id, (out.get(m.account_id) ?? new Big(0)).plus(m.amount));
  return out;
}

/**
 * Whether what's on its way out is most of the balance: then the usual balance starts again from
 * what's left, as after a transfer the bank already shows (src/policy/balances.ts).
 */
export function restartsAverage(balance: string | null, away: Big | undefined): boolean {
  if (balance === null || !away) return false;
  const b = new Big(balance);
  return b.gt(0) && away.gte(b.times(RESTART_SHARE));
}

/** A balance less what is on its way out, never below zero; null stays null. */
export function lessOnItsWay(balance: string | null, away: Big | undefined): string | null {
  if (balance === null || !away) return balance;
  const left = new Big(balance).minus(away);
  return (left.gt(0) ? left : new Big(0)).toFixed(2);
}
