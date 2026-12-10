import Big from "big.js";
import type pg from "pg";
import type { Db } from "../db/client.js";
import { creditBureau, tradelineKind, tradelineStatus } from "../db/schema.js";
import type { CardCatalog } from "../products/cardCatalog.js";
import { identifyCards, readHeldCards } from "../products/cards.js";

// The owner's credit (decision 0034): what each card's limit and balance do to how much of their
// credit they use, from the linked accounts (Plaid's limits and statement balances), plus what
// only a credit report has: when each account was opened, cards at banks that aren't linked, hard
// inquiries and the score. Tidysum never pulls credit; the owner's agent reads the owner's own
// free report from a site they're signed in to and records it here, and the owner can too.

type Pool = Pick<pg.Pool, "query">;

export type Bureau = (typeof creditBureau)[number];
export type TradelineKind = (typeof tradelineKind)[number];

/** A report older than this is due again: scores and balances move. */
export const REPORT_DAYS = 90;
/** After the agent says a report waits on the owner, it tries again only after this many days. */
export const RETRY_DAYS = 3;
/** The owner is shown what a report waits on for this long, unless a report comes first. */
const WAIT_SHOWN_DAYS = 30;
const DAY_MS = 86_400_000;
const isoDay = /^\d{4}-\d{2}-\d{2}$/;
const amount = /^\d{1,13}(\.\d{1,2})?$/;

export interface CreditWriter {
  pool: Pool;
  userId: string;
  by: "owner" | "agent";
  actor: string;
}

export const ownerCredit = (db: Db, userId: string): CreditWriter => ({
  pool: db.$client,
  userId,
  by: "owner",
  actor: "owner",
});

export async function agentCredit(proposer: Pool, actor: string): Promise<CreditWriter> {
  const { rows } = await proposer.query<{ id: string }>("select tidysum_session_user() as id");
  const userId = rows[0]?.id;
  if (!userId) throw new Error("no user for this connection");
  return { pool: proposer, userId, by: "agent", actor };
}

export interface TradelineInput {
  creditor: string;
  kind: TradelineKind;
  status: "open" | "closed";
  opened_on?: string | null | undefined;
  closed_on?: string | null | undefined;
  credit_limit?: string | null | undefined;
  balance?: string | null | undefined;
  /** The last digits the report shows; more than four are cut to the last four. */
  account_mask?: string | null | undefined;
  /** The linked account this is, when the agent knows (list_accounts). */
  account_id?: string | null | undefined;
  /** Says an open card isn't any of the linked cards. */
  not_linked?: boolean | null | undefined;
  /** A charge card: the report shows no limit because it has none. */
  no_limit?: boolean | null | undefined;
  late_payments?: number | null | undefined;
}

export interface CreditReportInput {
  bureau: Bureau;
  pulled_on: string;
  source: string;
  score?: number | null | undefined;
  score_model?: string | null | undefined;
  tradelines: TradelineInput[];
  inquiries?: { creditor: string; on: string }[] | undefined;
}

export interface RecordedReport {
  report_id: string;
  bureau: Bureau;
  pulled_on: string;
  score: number | null;
  accounts: number;
  /** Which report accounts Tidysum tied to a linked account, and how. */
  matched: { creditor: string; account_id: string; by: "given" | "mask" | "bank" }[];
  replaced: boolean;
}

interface LinkedCredit {
  id: string;
  type: string;
  mask: string | null;
  institution_name: string | null;
}

/** What matching needs of a report account. */
interface Matchable {
  creditor: string;
  kind: TradelineKind;
  status: "open" | "closed";
  account_mask?: string | null | undefined;
  account_id?: string | null | undefined;
  /** The agent said it isn't any linked card: it is never tied to one. */
  not_linked?: boolean | null | undefined;
}

/** A card line goes with a card account, any other line with a loan. */
const fits = (l: Matchable, a: LinkedCredit) => (l.kind === "card") === (a.type === "credit");

const lower = (s: string | null | undefined) => (s ?? "").toLowerCase();
const letters = (s: string) =>
  lower(s)
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Words that start many bank names and say nothing about which bank it is. */
const GENERIC = new Set([
  "bank",
  "first",
  "credit",
  "national",
  "federal",
  "union",
  "td",
  "us",
  "the",
]);

/** Whether a report's creditor name ("JPMCB CARD", "CAPITAL ONE") is this bank. */
function sameBank(creditor: string, institution: string | null): boolean {
  if (!institution) return false;
  const c = ` ${letters(creditor)} `;
  const i = ` ${letters(institution)} `;
  if (!c.trim() || !i.trim()) return false;
  const has = (text: string, phrase: string) => text.includes(` ${phrase} `);
  // Common report spellings of the big issuers, as whole words.
  const alias: Record<string, string[]> = {
    chase: ["jpmcb", "chase"],
    "capital one": ["capital one", "cap one", "capone"],
    "american express": ["amex", "american express"],
    citi: ["citi", "citibank", "cbna"],
    "wells fargo": ["wells fargo", "wf"],
    "bank of america": ["bank of america", "boa", "bk of amer"],
    discover: ["discover"],
  };
  for (const [bank, names] of Object.entries(alias)) {
    if (has(i, bank)) return names.some((n) => has(c, n));
  }
  const first = i.trim().split(" ")[0] ?? "";
  return first.length >= 3 && !GENERIC.has(first) && has(c, first);
}

/**
 * Ties each report account to a linked account: the one the agent named; else, for an open
 * account, the only linked one of its kind with the same last four digits; else, for an open card,
 * the only linked card at that bank when the report has only one open card from it too. Closed
 * accounts are tied only when the agent names the account.
 */
function matchAccounts(lines: Matchable[], linked: LinkedCredit[]) {
  const taken = new Set<string>();
  const out: ({ account_id: string; by: "given" | "mask" | "bank" } | null)[] = lines.map((l) => {
    if (l.account_id) {
      taken.add(l.account_id);
      return { account_id: l.account_id, by: "given" };
    }
    return null;
  });
  lines.forEach((l, n) => {
    if (out[n] || l.not_linked || !l.account_mask || l.status !== "open") return;
    const hits = linked.filter(
      (a) => !taken.has(a.id) && fits(l, a) && a.mask && a.mask.slice(-4) === l.account_mask,
    );
    if (hits.length === 1 && hits[0]) {
      taken.add(hits[0].id);
      out[n] = { account_id: hits[0].id, by: "mask" };
    }
  });
  const cards = linked.filter((a) => a.type === "credit");
  lines.forEach((l, n) => {
    if (out[n] || l.not_linked || l.kind !== "card" || l.status !== "open") return;
    const banks = cards.filter((a) => !taken.has(a.id) && sameBank(l.creditor, a.institution_name));
    const rivals = lines.filter(
      (o, m) =>
        m !== n &&
        !out[m] &&
        !o.not_linked &&
        o.kind === "card" &&
        o.status === "open" &&
        banks.some((a) => sameBank(o.creditor, a.institution_name)),
    );
    if (banks.length === 1 && banks[0] && rivals.length === 0) {
      taken.add(banks[0].id);
      out[n] = { account_id: banks[0].id, by: "bank" };
    }
  });
  return out;
}

function check(input: CreditReportInput, today: string) {
  if (!(creditBureau as readonly string[]).includes(input.bureau)) {
    throw new Error(`bureau must be one of ${creditBureau.join(", ")}`);
  }
  if (!isoDay.test(input.pulled_on)) throw new Error("pulled_on must be a date like 2026-12-05");
  if (input.pulled_on > today) throw new Error("pulled_on can't be after today");
  const source = input.source.trim();
  if (!source || source.length > 200) throw new Error("source: where you read it, in a few words");
  if (
    input.score != null &&
    !(Number.isInteger(input.score) && input.score >= 250 && input.score <= 900)
  ) {
    throw new Error("score must be a whole number from 250 to 900");
  }
  if (input.score != null && !input.score_model?.trim()) {
    throw new Error("score_model is needed with a score (FICO 8, VantageScore 3.0)");
  }
  if (input.tradelines.length > 200) throw new Error("at most 200 accounts");
  for (const l of input.tradelines) {
    if (!(tradelineKind as readonly string[]).includes(l.kind)) {
      throw new Error(`kind must be one of ${tradelineKind.join(", ")}`);
    }
    if (!(tradelineStatus as readonly string[]).includes(l.status)) {
      throw new Error(`status must be one of ${tradelineStatus.join(", ")}`);
    }
    const name = l.creditor.trim();
    if (!name || name.length > 100) throw new Error("each account needs its creditor's name");
    for (const d of ["opened_on", "closed_on"] as const) {
      const v = l[d];
      if (v && !isoDay.test(v)) throw new Error(`${d} must be a date like 2019-04-01`);
    }
    for (const m of ["credit_limit", "balance"] as const) {
      const v = l[m];
      if (v && !amount.test(v)) throw new Error(`${m} must be a decimal string like 5000.00`);
    }
    if (l.late_payments != null && !(Number.isInteger(l.late_payments) && l.late_payments >= 0)) {
      throw new Error("late_payments must be a whole number");
    }
  }
  for (const q of input.inquiries ?? []) {
    if (!q.creditor.trim() || q.creditor.length > 100)
      throw new Error("each inquiry needs a creditor");
    if (!isoDay.test(q.on)) throw new Error("an inquiry's on must be a date like 2026-03-02");
  }
  if ((input.inquiries ?? []).length > 100) throw new Error("at most 100 inquiries");
}

/**
 * The last four digits a report shows ("XXXX1234" gives 1234). A report that shows the leading
 * digits instead ("517805XXXXXX") says nothing about the last four, so that gives none.
 */
function maskOf(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim();
  if (/\d[\sxX*•.-]*[xX*•]+[\s.-]*$/.test(text)) return null;
  const digits = text.replace(/\D/g, "");
  return digits ? digits.slice(-4) : null;
}

/**
 * Records one report; one recorded before for the same bureau and day is replaced. Accounts are
 * tied to linked ones where Tidysum can tell (matched says how).
 */
export async function recordCreditReport(
  w: CreditWriter,
  input: CreditReportInput,
  today: string,
): Promise<RecordedReport> {
  check(input, today);
  const lines = input.tradelines.map((l) => ({ ...l, account_mask: maskOf(l.account_mask) }));
  const { rows: linked } = await w.pool.query<LinkedCredit>(
    `select a.id, a.type, a.mask, i.institution_name
       from account a join item i on i.id = a.item_id
      where a.user_id = $1 and a.type in ('credit', 'loan') and i.status <> 'disconnected'`,
    [w.userId],
  );
  const given = new Set<string>();
  for (const l of lines) {
    if (!l.account_id) continue;
    if (!linked.some((a) => a.id === l.account_id)) {
      throw new Error(`no card or loan account ${l.account_id}; list_accounts has the ids`);
    }
    if (given.has(l.account_id)) throw new Error(`account ${l.account_id} is given twice`);
    given.add(l.account_id);
  }
  const matches = matchAccounts(lines, linked);
  // An open card left unmatched while a linked card is too might be that card, and would count
  // twice: once linked, once from the report. The agent says which it is, or that it isn't one.
  const taken = new Set(matches.flatMap((m) => (m ? [m.account_id] : [])));
  const loose = linked.filter((a) => a.type === "credit" && !taken.has(a.id));
  const unsure = loose.length
    ? lines.filter(
        (l, n) => !matches[n] && !l.not_linked && l.kind === "card" && l.status === "open",
      )
    : [];
  if (unsure.length) {
    throw new Error(
      `Tidysum can't tell whether ${unsure.map((l) => l.creditor.trim()).join(", ")} ${unsure.length === 1 ? "is" : "are"} one of the linked cards (${loose.length} not matched yet): give each its account_id from list_accounts (match by bank, balance or limit), or not_linked: true for a card that isn't linked. Nothing was recorded.`,
    );
  }
  const rows = lines.map((l, n) => ({
    creditor: l.creditor.trim(),
    kind: l.kind,
    status: l.status,
    opened_on: l.opened_on || null,
    closed_on: l.closed_on || null,
    credit_limit: l.credit_limit || null,
    balance: l.balance || null,
    account_mask: l.account_mask,
    account_id: matches[n]?.account_id ?? null,
    late_payments: l.late_payments ?? 0,
    no_limit: !!l.no_limit,
    not_linked: !!l.not_linked && !matches[n],
  }));
  const inquiries = (input.inquiries ?? []).map((q) => ({ creditor: q.creditor.trim(), on: q.on }));
  // One statement: the old report for that day goes, the new one and its accounts come in.
  const { rows: done } = await w.pool
    .query<{ id: string; replaced: boolean }>(
      `with gone as (
       delete from credit_report where user_id = $1 and bureau = $2 and pulled_on = $3
       returning id
     ), report as (
       insert into credit_report (user_id, bureau, pulled_on, source, score, score_model,
         inquiries, recorded_by)
       select $1, $2, $3, $4, $5, $6, $7, $8
       where (select count(*) from gone) >= 0
       returning id
     ), lines as (
       insert into credit_tradeline (user_id, report_id, creditor, kind, status, opened_on,
         closed_on, credit_limit, balance, account_mask, account_id, late_payments, no_limit, not_linked)
       select $1, report.id, l.creditor, l.kind, l.status, l.opened_on, l.closed_on,
         l.credit_limit, l.balance, l.account_mask, l.account_id, l.late_payments, l.no_limit, l.not_linked
       from report, jsonb_to_recordset($9::jsonb) as l(creditor text, kind text, status text,
         opened_on date, closed_on date, credit_limit numeric, balance numeric,
         account_mask text, account_id uuid, late_payments int, no_limit boolean, not_linked boolean)
       returning 1
     )
     select report.id, exists (select 1 from gone) as replaced
       from report, (select count(*) from lines) n`,
      [
        w.userId,
        input.bureau,
        input.pulled_on,
        input.source.trim(),
        input.score ?? null,
        input.score == null ? null : (input.score_model?.trim() ?? null),
        JSON.stringify(inquiries),
        w.by,
        JSON.stringify(rows),
      ],
    )
    .catch((err: { code?: string }) => {
      if (err.code === "23505") {
        throw new Error(
          `the owner recorded the ${input.bureau} report of ${input.pulled_on} themselves; only they can replace it`,
        );
      }
      throw err;
    });
  const id = done[0]?.id;
  if (!id) throw new Error("couldn't record the report");
  const matched = rows.flatMap((r, n) => {
    const m = matches[n];
    return m ? [{ creditor: r.creditor, account_id: m.account_id, by: m.by }] : [];
  });
  await w.pool.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data) values ($1, $2, $3, null, $4)`,
    [
      w.userId,
      w.actor,
      "credit.report_recorded",
      {
        bureau: input.bureau,
        pulled_on: input.pulled_on,
        source: input.source.trim(),
        score: input.score ?? null,
        accounts: rows.length,
        matched: matched.length,
      },
    ],
  );
  return {
    report_id: id,
    bureau: input.bureau,
    pulled_on: input.pulled_on,
    score: input.score ?? null,
    accounts: rows.length,
    matched,
    replaced: done[0]?.replaced ?? false,
  };
}

/**
 * The agent couldn't read the report without the owner (a sign-in, identity questions): what they
 * need to do shows on their Actions page until a report is recorded, and the agent tries again
 * after a few days. With `from`, a later day it can only be done from (a free report used up for
 * the week), it shows from that day, and the agent tries again then.
 */
export async function creditReportWaiting(
  w: CreditWriter,
  needs: string,
  today: string,
  from?: string,
): Promise<
  | {
      waiting: true;
      needs: string;
      shows_from: string;
      retry_on: string;
      retry_after_days: number;
    }
  | { waiting: false; action: OpenCreditAction; next: string }
> {
  const text = needs.trim().replace(/\s+/g, " ");
  if (!text || text.length > 200) throw new Error("needs: what the owner has to do, in a sentence");
  if (from !== undefined && (!isoDay.test(from) || Number.isNaN(Date.parse(from))))
    throw new Error("from: a day as YYYY-MM-DD");
  if (from && from > plusDays(today, MAX_WAIT_DAYS))
    throw new Error(`from: at most ${MAX_WAIT_DAYS} days ahead`);
  // An open action for the report carries the owner's part: a second notice would only repeat it.
  const [action] = (await w.pool.query<OpenCreditAction>(OPEN_CREDIT_ACTION, [w.userId])).rows;
  if (action)
    return {
      waiting: false,
      action,
      next:
        "Nothing was added: this action for the credit report carries it. Hand the owner's step " +
        "over with report_step once it's started, or pause_action until the day it can be done.",
    };
  const later = from && from > today ? from : null;
  await w.pool.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data) values ($1, $2, $3, null, $4)`,
    [w.userId, w.actor, "credit.report_waiting", { needs: text, ...(later && { from: later }) }],
  );
  return {
    waiting: true,
    needs: text,
    shows_from: later ?? today,
    retry_on: later ?? plusDays(today, RETRY_DAYS),
    retry_after_days: later ? daysBetween(today, later) : RETRY_DAYS,
  };
}

/** The furthest ahead a notice can say it can be done from, so reminders never stop for long. */
const MAX_WAIT_DAYS = 60;

/** An open action for reading the report (decision 0034): it carries the report while open. */
export interface OpenCreditAction {
  id: string;
  title: string;
  state: string;
  not_before: string | null;
}

const OPEN_CREDIT_ACTION = `
  select id, title, state, to_char(not_before, 'YYYY-MM-DD') as not_before from proposal
   where finding_key like 'credit\\_report%' and state in ('proposed', 'blocked', 'approved')
     and ($1::uuid is null or user_id = $1)
   order by created_at desc limit 1`;

const plusDays = (day: string, n: number) =>
  new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);

/** One open card as it counts toward the owner's credit use. */
export interface CreditCard {
  name: string;
  institution_name: string | null;
  /** The linked account, or null for a card only the report shows (a bank that isn't linked). */
  account_id: string | null;
  source: "linked" | "report";
  credit_limit: string | null;
  /** The last statement's balance where the bank reports one (what bureaus see), else today's. */
  balance: string | null;
  /** Share of this card's limit used, percent with one decimal ("12.5"); null without a limit. */
  used_percent: string | null;
  opened_on: string | null;
  /** The share of all limits used if this card were closed and nothing else changed. */
  if_closed_percent: string | null;
}

export interface CreditPicture {
  report: {
    bureau: Bureau;
    pulled_on: string;
    source: string;
    score: number | null;
    score_model: string | null;
    recorded_by: "owner" | "agent";
    age_days: number;
  } | null;
  /** The newest score from each bureau, newest first. */
  scores: { bureau: Bureau; score: number; score_model: string | null; pulled_on: string }[];
  /** Open cards with a limit, linked ones first. */
  cards: CreditCard[];
  /**
   * Balances over limits of every open card with a limit; null when none has one, or while a
   * card's limit is unknown (limits_missing).
   */
  utilization: { balance: string; limit: string; percent: string } | null;
  /** Open cards whose bank sends no limit and no report gives one yet: the total waits on them. */
  limits_missing: string[];
  /** From the newest report that lists accounts (bureau, pulled_on): every account on it. */
  history: {
    bureau: Bureau;
    pulled_on: string;
    oldest_opened_on: string | null;
    average_age_years: string | null;
    accounts_open: number;
    accounts_closed: number;
    cards_opened_last_24_months: number;
    inquiries_last_12_months: number;
    late_payments: number;
  } | null;
  /**
   * Whether the agent should read a fresh report now, and why. Not while an open action for it
   * (action) or a waiting notice for a later day holds it: those bring it up on their day.
   */
  due: { reason: string } | null;
  /**
   * What reading the report waits on the owner for, as the agent said, and since when: shown to
   * the owner under Your turn. Not before the day the agent said it can be done from, and not
   * while an action for the report is open: the action carries it.
   */
  waiting: { needs: string; since: string; retry_on: string } | null;
  /** The open action for reading the report (finding key credit_report...), if there is one. */
  action: OpenCreditAction | null;
}

const pct = (part: Big, whole: Big) =>
  whole.gt(0) ? part.div(whole).times(100).round(1, Big.roundHalfUp).toFixed(1) : null;
const money2 = (v: Big | string | null) => (v == null ? null : new Big(v).toFixed(2));
const daysBetween = (from: string, to: string) =>
  Math.floor((Date.parse(to) - Date.parse(from)) / DAY_MS);

interface LinkedCardRow {
  account_id: string;
  name: string;
  official_name: string | null;
  institution_name: string | null;
  mask: string | null;
  removed: boolean;
  credit_limit: string | null;
  current: string | null;
  statement: string | null;
}

interface TradelineRow {
  creditor: string;
  kind: TradelineKind;
  status: "open" | "closed";
  opened_on: string | null;
  credit_limit: string | null;
  balance: string | null;
  account_mask: string | null;
  account_id: string | null;
  late_payments: number;
  no_limit: boolean;
  not_linked: boolean;
}

interface ReportRow {
  id: string;
  bureau: Bureau;
  pulled_on: string;
  source: string;
  score: number | null;
  score_model: string | null;
  recorded_by: "owner" | "agent";
  inquiries: { creditor: string; on: string }[];
  recorded_ms: number;
  lines: number;
}

/** A report counts as recent for this long after it was recorded, whatever date it carries. */
const RECORDED_DAYS = 30;

/**
 * The owner's credit as one picture, for the Spending page, the agent and the CLI. Runs on any
 * connection limited to the owner (tidysum_agent), or the owner's own with userId.
 */
export async function readCreditPicture(
  db: Pool,
  today: string,
  catalog?: CardCatalog,
  userId: string | null = null,
): Promise<CreditPicture> {
  const [reports, linkedRows, held, waits, users, actions] = await Promise.all([
    db.query<ReportRow>(
      `select r.id, r.bureau, to_char(r.pulled_on, 'YYYY-MM-DD') as pulled_on, r.source, r.score,
         r.score_model, r.recorded_by, r.inquiries,
         (extract(epoch from r.recorded_at) * 1000)::float8 as recorded_ms,
         (select count(*) from credit_tradeline t where t.report_id = r.id)::int as lines
       from credit_report r where $1::uuid is null or r.user_id = $1
       order by r.pulled_on desc, r.recorded_at desc`,
      [userId],
    ),
    db.query<LinkedCardRow>(
      `select a.id as account_id, a.name, a.official_name, i.institution_name, a.mask,
         exists (select 1 from removed_card r where r.account_id = a.id) as removed,
         b.credit_limit::text as credit_limit, b.current::text as current,
         l.last_statement_balance::text as statement
       from account a
       join item i on i.id = a.item_id
       left join lateral (
         select s.current, s.credit_limit from balance_snapshot s
         where s.account_id = a.id order by s.as_of desc limit 1
       ) b on true
       left join liability l on l.account_id = a.id
       where a.type = 'credit' and coalesce(a.subtype, 'credit card') = 'credit card'
         and i.status <> 'disconnected'
         and ($1::uuid is null or a.user_id = $1)
       order by i.institution_name nulls last, a.name`,
      [userId],
    ),
    catalog ? readHeldCards(db, userId) : Promise.resolve([]),
    db.query<{ needs: string; from: string | null; at_ms: number }>(
      `select data->>'needs' as needs, data->>'from' as "from",
         (extract(epoch from at) * 1000)::float8 as at_ms
         from audit_event
        where event = 'credit.report_waiting' and ($1::uuid is null or user_id = $1)
        order by id desc limit 1`,
      [userId],
    ),
    db.query<{ country: string }>(
      "select country from app_user where $1::uuid is null or id = $1 limit 1",
      [userId],
    ),
    db.query<OpenCreditAction>(OPEN_CREDIT_ACTION, [userId]),
  ]);
  // The score comes from the newest report; accounts and history from the newest that lists any
  // (a card issuer's score page has a score and no accounts).
  const latest = reports.rows[0] ?? null;
  const full = reports.rows.find((r) => r.lines > 0) ?? null;
  const lines = full
    ? (
        await db.query<TradelineRow>(
          `select creditor, kind, status, to_char(opened_on, 'YYYY-MM-DD') as opened_on,
             credit_limit::text as credit_limit, balance::text as balance, account_mask,
             account_id::text as account_id, late_payments, no_limit, not_linked
           from credit_tradeline where report_id = $1
           order by opened_on nulls last, creditor`,
          [full.id],
        )
      ).rows
    : [];
  const names = new Map<string, string>();
  const heldCards = catalog ? identifyCards(catalog, held).held : [];
  for (const h of heldCards) {
    if (h.account_id && h.card_id) names.set(h.account_id, h.card_name);
  }

  // Tie the report's accounts to today's linked cards: a card linked (or linked again) after the
  // report was read is matched now, by its last digits or its bank, so it never counts twice.
  const linkedIds = new Set(linkedRows.rows.map((r) => r.account_id));
  const tie = matchAccounts(
    lines.map((l) => ({
      ...l,
      account_id: l.account_id && linkedIds.has(l.account_id) ? l.account_id : null,
    })),
    linkedRows.rows.map((r) => ({
      id: r.account_id,
      type: "credit",
      mask: r.mask,
      institution_name: r.institution_name,
    })),
  );
  const tied = lines.map((l, n) => ({ ...l, account_id: tie[n]?.account_id ?? null }));
  const byAccount = new Map(tied.filter((l) => l.account_id).map((l) => [l.account_id, l]));

  type Row = Omit<CreditCard, "if_closed_percent"> & { limit_known: boolean };
  const raw: Row[] = [];
  for (const r of linkedRows.rows) {
    // A card the owner removed isn't one of their cards on any page.
    if (r.removed) continue;
    const line = byAccount.get(r.account_id);
    if (line?.status === "closed") continue;
    const limit =
      r.credit_limit && new Big(r.credit_limit).gt(0) ? r.credit_limit : line?.credit_limit;
    const balance = r.statement ?? r.current ?? line?.balance ?? null;
    raw.push({
      name: names.get(r.account_id) ?? r.official_name ?? r.name,
      institution_name: r.institution_name,
      account_id: r.account_id,
      source: "linked",
      credit_limit: money2(limit ?? null),
      balance: money2(balance && new Big(balance).gt(0) ? balance : balance ? "0" : null),
      used_percent: null,
      opened_on: line?.opened_on ?? null,
      limit_known: !!line?.no_limit,
    });
  }
  for (const l of tied) {
    if (l.kind !== "card" || l.status !== "open" || l.account_id) continue;
    raw.push({
      name: l.creditor,
      institution_name: null,
      account_id: null,
      source: "report",
      credit_limit: money2(l.credit_limit),
      balance: money2(l.balance),
      used_percent: null,
      opened_on: l.opened_on,
      limit_known: l.no_limit,
    });
  }
  const hasLimit = (c: { credit_limit: string | null }) =>
    !!c.credit_limit && new Big(c.credit_limit).gt(0);
  const counted = raw.filter(hasLimit);
  // A charge card (the report says it has no limit) doesn't count. Any other open card with no
  // known limit leaves the total unknown, and so does a card added by hand before any report.
  const added = full
    ? []
    : heldCards.filter((h) => h.added_id && h.kind === "credit").map((h) => h.card_name);
  const missing = [
    ...raw.filter((c) => !hasLimit(c) && !c.limit_known).map((c) => c.name),
    ...added,
  ];
  const totalLimit = counted.reduce((s, c) => s.plus(c.credit_limit ?? 0), new Big(0));
  const totalBalance = counted.reduce((s, c) => s.plus(c.balance ?? 0), new Big(0));
  const cards: CreditCard[] = raw.map(({ limit_known: _, ...c }) => {
    const limit = c.credit_limit ? new Big(c.credit_limit) : null;
    const has = !!limit && limit.gt(0);
    return {
      ...c,
      used_percent: has && limit ? pct(new Big(c.balance ?? 0), limit) : null,
      if_closed_percent:
        has && limit && !missing.length ? pct(totalBalance, totalLimit.minus(limit)) : null,
    };
  });

  const history = full
    ? (() => {
        const ages = lines
          .filter((l) => l.opened_on)
          .map((l) => daysBetween(l.opened_on as string, today) / 365.25);
        const opened = lines.map((l) => l.opened_on).filter((d): d is string => !!d);
        return {
          bureau: full.bureau,
          pulled_on: full.pulled_on,
          oldest_opened_on: opened.length ? (opened.sort()[0] ?? null) : null,
          average_age_years: ages.length
            ? (ages.reduce((s, a) => s + a, 0) / ages.length).toFixed(1)
            : null,
          accounts_open: lines.filter((l) => l.status === "open").length,
          accounts_closed: lines.filter((l) => l.status === "closed").length,
          cards_opened_last_24_months: lines.filter(
            (l) => l.kind === "card" && l.opened_on && daysBetween(l.opened_on, today) < 730,
          ).length,
          inquiries_last_12_months: full.inquiries.filter((q) => daysBetween(q.on, today) < 365)
            .length,
          late_payments: lines.reduce((s, l) => s + l.late_payments, 0),
        };
      })()
    : null;

  const seen = new Set<Bureau>();
  const scores: CreditPicture["scores"] = [];
  for (const r of reports.rows) {
    if (r.score == null || seen.has(r.bureau)) continue;
    seen.add(r.bureau);
    scores.push({
      bureau: r.bureau,
      score: r.score,
      score_model: r.score_model,
      pulled_on: r.pulled_on,
    });
  }

  // Due: US bureaus only, for someone with a card, when no report lists their accounts or the
  // newest that does is three months old; not again within a month of recording one, whatever
  // date the site gave it.
  const newest = reports.rows.reduce((m, r) => Math.max(m, r.recorded_ms), 0);
  const recordedDay = newest ? new Date(newest).toISOString().slice(0, 10) : null;
  const recent = !!recordedDay && daysBetween(recordedDay, today) < RECORDED_DAYS;
  const us = (users.rows[0]?.country ?? "US") === "US";
  const hasCards = linkedRows.rows.some((r) => !r.removed) || added.length > 0;
  const age = full ? daysBetween(full.pulled_on, today) : null;
  const action = actions.rows[0] ?? null;
  const wait = waits.rows[0];
  const waitDay = wait ? new Date(wait.at_ms).toISOString().slice(0, 10) : null;
  const pending = !!wait && !!waitDay && wait.at_ms > newest;
  // The later day the agent said it can be done from; until then it's neither shown nor due.
  const later = pending && wait.from ? wait.from : null;
  const notYet = !!later && later > today;
  const waiting =
    pending &&
    waitDay &&
    !action &&
    !notYet &&
    daysBetween(later ?? waitDay, today) < WAIT_SHOWN_DAYS
      ? {
          needs: wait.needs,
          since: later ?? waitDay,
          retry_on: later ?? plusDays(waitDay, RETRY_DAYS),
        }
      : null;
  // Not due while an action for it is open, or before that later day.
  const holdsOff = !!action || notYet;
  const due =
    !us || !hasCards || recent || holdsOff
      ? null
      : !full
        ? {
            reason: missing.length
              ? `No credit report yet, and no limit is known for ${missing.join(", ")}.`
              : "No credit report yet.",
          }
        : age != null && age >= REPORT_DAYS
          ? { reason: `The newest report is from ${full.pulled_on}, ${age} days ago.` }
          : null;

  return {
    report: latest
      ? {
          bureau: latest.bureau,
          pulled_on: latest.pulled_on,
          source: latest.source,
          score: latest.score,
          score_model: latest.score_model,
          recorded_by: latest.recorded_by,
          age_days: daysBetween(latest.pulled_on, today),
        }
      : null,
    scores,
    cards,
    utilization:
      counted.length && !missing.length
        ? {
            balance: totalBalance.toFixed(2),
            limit: totalLimit.toFixed(2),
            percent: pct(totalBalance, totalLimit) ?? "0.0",
          }
        : null,
    limits_missing: missing,
    history,
    due,
    waiting,
    action,
  };
}
