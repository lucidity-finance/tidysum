import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { formatMoney } from "../region.js";

// Where the money goes, and what keeps coming back: the last year of spending by category, and
// the charges that repeat (subscriptions and bills), each with what it costs a year. Read from
// synced transactions on cards and bank accounts alike, for whoever's accounts are linked, with
// nothing specific to one person. Detectors (spendingFindings) turn three things into findings
// with a yearly cost: a repeating charge that went up, the same service paid from two accounts,
// and one the owner's agent judged worth cancelling or getting cheaper (recurring_review).

const WINDOW_DAYS = 365;
/** Long enough to see a yearly charge twice. */
const RECURRING_DAYS = 400;
/** Read this far back, so a change can be held against the same months a year earlier. */
const HISTORY_DAYS = 760;
/**
 * How spending is changing: the last RECENT_MONTHS full calendar months (never the month under
 * way, whose spending is still to come) against the same months a year earlier when the history
 * reaches back that far, otherwise the BEFORE_MONTHS full months before them. Each side is the
 * median month, so one big purchase doesn't move it.
 */
const RECENT_MONTHS = 3;
const BEFORE_MONTHS = 9;
/** An account counts toward a change only when its history reaches back this close to the start. */
const COVERAGE_SLACK_DAYS = 20;
const DAY_MS = 86_400_000;
const DAYS_PER_MONTH = new Big("30.44");

/** Money moving between the user's own accounts or paying debt, rather than buying something. */
const NOT_SPENDING = ["TRANSFER_IN", "TRANSFER_OUT", "LOAN_PAYMENTS", "INCOME", "BANK_FEES"];

/** How often a charge repeats, the gap between charges it allows, and how many make a pattern. */
const CADENCES = [
  { name: "monthly", days: 30.44, min: 25, max: 36, per_year: 12, charges: 3 },
  { name: "quarterly", days: 91.3, min: 80, max: 102, per_year: 4, charges: 3 },
  { name: "yearly", days: 365.25, min: 345, max: 385, per_year: 1, charges: 2 },
] as const;
export type Cadence = (typeof CADENCES)[number]["name"];

/** A subscription's price is fixed; within this a charge counts as the same price (tax rounding). */
const SAME_PRICE = new Big("0.005");
/** Repeating charges whose amounts move more than this count only when billed like a bill. */
const STEADY_SPREAD = new Big("1.25");
/** How far a gap between an autopay's charges may stray from its usual gap (see onSchedule). */
const SCHEDULE_SLACK_DAYS = 4;
/** A price increase smaller than this share is rounding or tax, not a new price. */
const MIN_INCREASE = new Big("0.03");
/** How far a category's latest months must move from the rest of the year to say so. */
const CHANGE_SHARE = new Big("0.2");
const CHANGE_MIN_MONTHLY = new Big(25);

/**
 * What a repeating payment is: spending (a subscription, a bill), or money that leaves a bank
 * account on a schedule without buying anything (a card's autopay, a loan, an investing
 * transfer). All of them are autopays the owner may want paid from somewhere else.
 */
export type AutopayKind = "subscription" | "bill" | "card_payment" | "loan" | "investing";

/** A payment below this is interest swept around (a cash account's $0.02), not an autopay. */
const MIN_PAYMENT = new Big(1);

export const REVIEW_VERDICTS = ["keep", "cancel", "cheaper"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** A review is out of date once the charge moved this much since. */
const REVIEW_STALE_SHARE = new Big("0.05");

export interface SpendTxn {
  account_id: string;
  /** credit for a card account, depository for a bank (or wallet) account. */
  account_type: string;
  account_name: string;
  institution_name: string | null;
  date: string;
  /** Positive = money out, as Plaid signs it; refunds are negative. */
  amount: string;
  payee: string;
  category_primary: string | null;
  category_detailed: string | null;
}

export interface RecurringReview {
  merchant: string;
  verdict: ReviewVerdict;
  reason: string;
  annual_saving: string | null;
  /** The charge when it was reviewed. */
  amount: string | null;
  reviewed_by: "agent" | "owner";
  reviewed_at: string;
}

export interface Recurring {
  /** Stable across runs: the payee, lowercased to its words. */
  key: string;
  /**
   * What the latest payment went by, when another bank named it otherwise after a move (a card's
   * payment "CAPITAL ONE" from the new bank): records under that name apply here too.
   */
  aliases?: string[];
  payee: string;
  kind: AutopayKind;
  category: string;
  category_label: string;
  /** Plaid's detailed category of its latest charge, as the bank gave it. */
  category_detailed: string | null;
  cadence: Cadence;
  /** The latest charge. */
  amount: string;
  /** What a year of it costs at the latest price (a bill: at its recent average). */
  yearly: string;
  last_date: string;
  /** When the next charge is due, by its cadence. */
  next_date: string;
  /** Still charging: the latest charge is no older than its cadence allows. */
  active: boolean;
  /**
   * The accounts it's charged to (while active, only those still charging), latest first, each
   * with its own charge and yearly cost: more than one is the same service paid twice.
   */
  accounts: {
    id: string;
    name: string;
    institution_name: string | null;
    /** credit for a card, depository for a bank account. */
    type: string;
    amount: string;
    yearly: string;
  }[];
  /** The latest charges, oldest first, up to six. */
  history: { date: string; amount: string }[];
  /** Its price went up in the last year. */
  increase: { from: string; to: string; since: string; yearly: string } | null;
  /** The owner's agent's view of it, if it gave one. */
  review: (RecurringReview & { stale: boolean }) | null;
  /**
   * Where the next one comes from: the latest charge's account (basis last_charge), unless a move
   * since says otherwise, which the transactions may not show (a bank that shares none): a move
   * the agent finished (switch), or one recorded since the latest charge (recorded, decision 0024).
   * by_hand: the owner pays it by hand each time, from account_id when that's known.
   */
  next_from: {
    account_id: string | null;
    by_hand: boolean;
    basis: "last_charge" | "switch" | "recorded";
  };
  /** A card's payment: the issuer it names ("Gemini"), so the Spending page can put it by its card. */
  issuer?: string | null;
  /**
   * Where the Spending page lists it (decision 0026): an autopay or a bill the owner pays by hand
   * each time, both under Recurring payments and marked so; or cards, a card's payment, shown by
   * its card. Decided here rather
   * than in the page, so the screen checks and the owner's agent see the lists the owner sees.
   */
  list: AutopayList;
  /**
   * What one charge shows as on the page, next to `yearly`: the price, for one that holds a
   * price, and for one that moves from charge to charge (a bill, a card's payment, a haircut
   * with a tip) the average its yearly cost is priced at, so the two always agree.
   */
  per_charge: string;
  /** Its charges move, so per_charge is an average and the page marks it as about that much. */
  varies: boolean;
}

/** The Spending page's lists of repeating payments: see `Recurring.list`. */
export type AutopayList = "autopays" | "by_hand" | "cards";

/** Kinds that move from charge to charge: the page marks their charge as an average. */
const VARYING: ReadonlySet<AutopayKind> = new Set(["bill", "card_payment", "loan"]);

/**
 * Places a repeating payment on the page once where its next payment comes from is known. One
 * charge is its yearly cost over its charges a year, from the account it's charged to now: the
 * latest price for one that holds a price, the average it is priced at for one that moves.
 */
export function placeAutopay(r: Recurring): Recurring {
  r.list = r.next_from.by_hand ? "by_hand" : r.kind === "card_payment" ? "cards" : "autopays";
  const perYear = CADENCES.find((c) => c.name === r.cadence)?.per_year ?? 12;
  r.per_charge = money(new Big(r.accounts[0]?.yearly ?? r.yearly).div(perYear));
  r.varies = VARYING.has(r.kind) || r.per_charge !== money(new Big(r.amount));
  return r;
}

/** An account an autopay can be paid from: a bank account, or a card for what isn't a payment. */
export interface PayAccount {
  id: string;
  name: string;
  institution_name: string | null;
  type: string;
  subtype: string | null;
  mask: string | null;
}

/** Where an autopay is paid from since set_at, when the transactions can't show it (decision 0024). */
export interface AutopaySource {
  merchant: string;
  account_id: string | null;
  by_hand: boolean;
  set_by: "owner" | "agent" | "tidysum";
  /** A timestamp as Postgres prints it, or ISO. */
  set_at: string;
}

/** An autopay on its way to another account: the action that moves it, and where to. */
export interface AutopaySwitch {
  merchant: string;
  to_account_id: string;
  action_id: string;
  /** proposed: waiting for the owner's yes (the agent suggested it); approved: being done. */
  state: "proposed" | "approved" | "done";
  /** owner, or the agent (mcp:<client>) that suggested it. */
  source: string;
}

export interface SpendingCategory {
  key: string;
  label: string;
  /** Over the last year. */
  amount: string;
  /** The part of it paid with credit cards; the rest came from bank accounts. */
  on_cards: string;
  monthly: string;
  /**
   * The last three full months, and the nine full months before them, as monthly averages, from
   * the accounts whose history covers all twelve. change is set only when the move is at least
   * CHANGE_MIN_MONTHLY a month and a fifth, and every one of the three months is on its side.
   */
  recent_monthly: string | null;
  before_monthly: string | null;
  change: "up" | "down" | null;
  top_payees: { payee: string; amount: string; payments: number }[];
}

export interface SpendingReport {
  as_of: string;
  window: { from: string; to: string };
  currency: string;
  total: string;
  monthly: string;
  /** Days of history the year covers, up to 365: under a year, totals cover only that. */
  covered_days: number;
  by_category: SpendingCategory[];
  /** The months a category's change compares, first and last day of each; null without history. */
  change_window: {
    recent: [string, string];
    before: [string, string];
    /** last_year: the same months a year earlier; before: the nine months just before. */
    basis: "last_year" | "before";
  } | null;
  /** Active ones, dearest a year first. */
  recurring: Recurring[];
  recurring_yearly: string;
  /** Repeating charges that stopped in the last four months: cancelled, or moved. */
  stopped: Recurring[];
  /**
   * Repeating payments that aren't spending, still going: a card's autopay, a loan, a transfer
   * into an investment account. With recurring, they are every autopay and where it's paid from.
   */
  payments: Recurring[];
  /** The accounts an autopay can move to. */
  pay_from: PayAccount[];
  /** Autopays on their way to another account. */
  switches: AutopaySwitch[];
  /** Where autopays are paid from, as the owner's agent or Tidysum recorded it after a move. */
  sources: AutopaySource[];
  assumptions: string[];
}

export async function readSpendingTxns(db: AgentDb, today: string): Promise<SpendTxn[]> {
  const { rows } = await db.query<SpendTxn>(
    `select t.account_id, a.type as account_type, a.name as account_name, i.institution_name,
       to_char(t.date, 'YYYY-MM-DD') as date, t.amount::text as amount,
       coalesce(nullif(t.merchant_name, ''), t.name, 'Unknown') as payee,
       coalesce(t.category_primary,
         (select p from unnest($3::text[]) p where t.category_detailed like p || '%' limit 1))
         as category_primary,
       t.category_detailed
     from transaction t
     join account a on a.id = t.account_id
     join item i on i.id = a.item_id
     where t.removed_at is null and not t.pending
       and a.type in ('credit', 'depository')
       and t.date > $1::date - ${HISTORY_DAYS} and t.date <= $1::date
       and coalesce(t.category_primary, '') <> all($2::text[])
       and not (t.category_primary is null and t.category_detailed like any($4::text[]))
     order by t.date, t.id`,
    [today, NOT_SPENDING, PRIMARIES, NOT_SPENDING.map((p) => `${p}%`)],
  );
  return rows;
}

/** What leaves a bank account on a schedule without buying anything: card, loan, investing. */
const PAYMENT_DETAILED = ["LOAN_PAYMENTS%", "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS"];

/**
 * Payments out of bank accounts that aren't spending, over the span that shows a repeat: paying
 * a card, a loan, or into an investment account. Their payee is cleaned before it's keyed, since
 * banks put a changing reference number in it.
 */
export async function readPaymentTxns(db: AgentDb, today: string): Promise<SpendTxn[]> {
  const { rows } = await db.query<SpendTxn>(
    `select t.account_id, a.type as account_type, a.name as account_name, i.institution_name,
       to_char(t.date, 'YYYY-MM-DD') as date, t.amount::text as amount,
       coalesce(nullif(t.merchant_name, ''), t.name, 'Unknown') as payee,
       coalesce(t.category_primary,
         case when t.category_detailed like 'LOAN_PAYMENTS%' then 'LOAN_PAYMENTS'
              else 'TRANSFER_OUT' end) as category_primary,
       coalesce(t.category_detailed,
         case when t.category_primary = 'LOAN_PAYMENTS' then 'LOAN_PAYMENTS_OTHER_PAYMENT' end)
         as category_detailed
     from transaction t
     join account a on a.id = t.account_id
     join item i on i.id = a.item_id
     where t.removed_at is null and not t.pending and t.amount > 0
       and a.type = 'depository'
       and t.date > $1::date - ${RECURRING_DAYS} and t.date <= $1::date
       and (t.category_primary = 'LOAN_PAYMENTS' or t.category_detailed like any($2::text[]))
     order by t.date, t.id`,
    [today, PAYMENT_DETAILED],
  );
  return rows.map((t) => ({ ...t, payee: cleanPayee(t.payee) }));
}

/**
 * Transfers out of a bank account that name a card issuer: some banks file a card's payment as a
 * plain transfer ("Gemini"), so readPaymentTxns leaves it out. Only a card's autopay known to come
 * from that account reads them (joinMovedCardPayments); on their own they are just transfers.
 */
async function readIssuerTransfers(db: AgentDb, today: string): Promise<SpendTxn[]> {
  const { rows } = await db.query<SpendTxn>(
    `select t.account_id, a.type as account_type, a.name as account_name, i.institution_name,
       to_char(t.date, 'YYYY-MM-DD') as date, t.amount::text as amount,
       coalesce(nullif(t.merchant_name, ''), t.name, 'Unknown') as payee,
       'TRANSFER_OUT' as category_primary, t.category_detailed
     from transaction t
     join account a on a.id = t.account_id
     join item i on i.id = a.item_id
     where t.removed_at is null and not t.pending and t.amount > 0
       and a.type = 'depository'
       and t.date > $1::date - ${RECURRING_DAYS} and t.date <= $1::date
       and (t.category_primary = 'TRANSFER_OUT' or
         (t.category_primary is null and t.category_detailed like 'TRANSFER_OUT%'))
       and coalesce(t.category_detailed, '') not in
         ('TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS', 'TRANSFER_OUT_SAVINGS')
     order by t.date, t.id`,
    [today],
  );
  // An issuer where the owner also has a bank or brokerage account: money sent there is a transfer.
  const held = await db.query<{ institution_name: string | null; account_id: string }>(
    `select i.institution_name, a.id as account_id
     from account a join item i on i.id = a.item_id where a.type <> 'credit'`,
  );
  const others = (t: SpendTxn, issuer: string) =>
    held.rows.some(
      (a) => a.account_id !== t.account_id && cardIssuer(a.institution_name ?? "") === issuer,
    );
  return rows
    .map((t) => ({ ...t, payee: cleanPayee(t.payee) }))
    .filter((t) => {
      const issuer = cardIssuer(t.payee);
      return issuer !== null && !others(t, issuer);
    });
}

/** The accounts an autopay can be paid from: bank accounts and cards. */
export async function readPayAccounts(db: AgentDb): Promise<PayAccount[]> {
  const { rows } = await db.query<PayAccount>(
    `select a.id, coalesce(nullif(a.name, ''), a.official_name, 'Account') as name,
       i.institution_name, a.type, a.subtype, a.mask
     from account a join item i on i.id = a.item_id
     where a.type in ('depository', 'credit')
     order by a.type desc, i.institution_name, a.name`,
  );
  return rows;
}

/** The key of the action that moves an autopay: its payee key and the account it moves to. */
export const SWITCH_PREFIX = "autopay_switch";
export const switchKey = (merchant: string, toAccountId: string) =>
  `${SWITCH_PREFIX}:${merchant}:${toAccountId}`;
export function parseSwitchKey(key: string | null): { merchant: string; to: string } | null {
  const m =
    /^autopay_switch:(.+):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      key ?? "",
    );
  return m ? { merchant: m[1] as string, to: (m[2] as string).toLowerCase() } : null;
}

/** Autopays on their way to another account: live actions that move one. */
export async function readSwitches(db: AgentDb): Promise<AutopaySwitch[]> {
  const { rows } = await db.query<{
    id: string;
    state: AutopaySwitch["state"];
    source: string;
    finding_key: string;
  }>(
    `select id, state, source, finding_key from proposal
     where finding_key like '${SWITCH_PREFIX}:%' and state in ('proposed', 'approved', 'done')
     order by created_at desc`,
  );
  const out: AutopaySwitch[] = [];
  for (const r of rows) {
    const k = parseSwitchKey(r.finding_key);
    if (!k || out.some((x) => x.merchant === k.merchant)) continue;
    out.push({
      merchant: k.merchant,
      to_account_id: k.to,
      action_id: r.id,
      state: r.state,
      source: r.source,
    });
  }
  return out;
}

/** Where autopays are paid from since a move the transactions can't show (decision 0024). */
export async function readSources(db: AgentDb): Promise<AutopaySource[]> {
  const { rows } = await db.query<AutopaySource>(
    `select merchant, account_id, by_hand, set_by, set_at::text as set_at
     from autopay_source order by merchant`,
  );
  return rows;
}

export interface SpendingMonth {
  month: string;
  /** What the buffer covers for this month: `spending` plus `loan_payments`. */
  outflow: string;
  /** Spending as the Spending page counts it: cards and bank accounts, refunds netted. */
  spending: string;
  /**
   * Payments on loans other than cards (a mortgage, a student or car loan). They aren't spending,
   * so the Spending page leaves them out, but an emergency still has to cover them.
   */
  loan_payments: string;
}

/**
 * Spending per calendar month over the `months` full months before `today`, for the cash buffer
 * (decision 0021): the same transactions the Spending page counts, plus loan payments. Months
 * with nothing in them are left out.
 */
export async function readMonthlySpending(
  db: AgentDb,
  today: string,
  currency: string,
  months = 3,
): Promise<SpendingMonth[]> {
  const { rows } = await db.query<SpendingMonth>(
    `with picked as (
       select to_char(t.date, 'YYYY-MM') as month,
         case when coalesce(t.category_primary, '') <> all($3::text[])
                and not (t.category_primary is null and t.category_detailed like any($4::text[]))
              then t.amount else 0 end as spending,
         case when t.amount > 0 and a.type = 'depository'
                and coalesce(t.category_primary, '') = 'LOAN_PAYMENTS'
                and coalesce(t.category_detailed, '') <> 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
              then t.amount else 0 end as loan_payments
       from transaction t
       join account a on a.id = t.account_id
       where t.removed_at is null and not t.pending
         and a.type in ('credit', 'depository')
         and t.date >= date_trunc('month', $1::date) - make_interval(months => $5::int)
         and t.date < date_trunc('month', $1::date)
         and coalesce(t.currency, $2) = $2
     )
     select month, (sum(spending) + sum(loan_payments))::text as outflow,
       sum(spending)::text as spending, sum(loan_payments)::text as loan_payments
     from picked group by month
     having sum(spending) + sum(loan_payments) <> 0
     order by month`,
    [today, currency, NOT_SPENDING, NOT_SPENDING.map((p) => `${p}%`), months],
  );
  return rows;
}

export async function readReviews(db: AgentDb): Promise<RecurringReview[]> {
  const { rows } = await db.query<RecurringReview>(
    `select merchant, verdict, reason, annual_saving::text as annual_saving,
       amount::text as amount, reviewed_by, reviewed_at::text as reviewed_at
     from recurring_review order by merchant`,
  );
  return rows;
}

/** Plaid's primary categories, longest first so a detailed one finds its own. */
const PRIMARIES = [
  "GOVERNMENT_AND_NON_PROFIT",
  "RENT_AND_UTILITIES",
  "GENERAL_MERCHANDISE",
  "HOME_IMPROVEMENT",
  "GENERAL_SERVICES",
  "FOOD_AND_DRINK",
  "TRANSPORTATION",
  "ENTERTAINMENT",
  "PERSONAL_CARE",
  "MEDICAL",
  "TRAVEL",
];

/** The categories a person thinks in, from Plaid's: rent apart from bills, groceries apart. */
export function categoryOf(primary: string | null, detailed: string | null): string {
  switch (primary) {
    case "RENT_AND_UTILITIES":
      return detailed === "RENT_AND_UTILITIES_RENT" ? "rent" : "bills";
    case "FOOD_AND_DRINK":
      return detailed === "FOOD_AND_DRINK_GROCERIES" ? "groceries" : "eating_out";
    case "GENERAL_MERCHANDISE":
      return "shopping";
    case "HOME_IMPROVEMENT":
      return "home";
    case "MEDICAL":
      return "health";
    case "PERSONAL_CARE":
      return "personal_care";
    case "GENERAL_SERVICES":
      return "services";
    case "GOVERNMENT_AND_NON_PROFIT":
      return "giving";
    case "TRANSPORTATION":
      return "transport";
    case "TRAVEL":
      return "travel";
    case "ENTERTAINMENT":
      return "entertainment";
    default:
      return "other";
  }
}

export const CATEGORY_LABELS: Record<string, string> = {
  card_payment: "Card payment",
  loan: "Loan payment",
  investing: "Investing",
  rent: "Rent",
  bills: "Bills and utilities",
  groceries: "Groceries",
  eating_out: "Eating out",
  shopping: "Shopping",
  home: "Home",
  health: "Health",
  personal_care: "Personal care and fitness",
  services: "Services and insurance",
  giving: "Taxes, fees and giving",
  transport: "Getting around",
  travel: "Travel",
  entertainment: "Entertainment and streaming",
  other: "Everything else",
};

/** Categories that come in lumps (a trip, a rent rise, a tax bill): a change there is no pattern. */
const LUMPY = new Set(["travel", "rent", "giving", "other"]);

/** Bills: billed like one, with amounts that move from month to month (a card's statement too). */
function isBill(t: Pick<SpendTxn, "category_primary" | "category_detailed">): boolean {
  return (
    t.category_primary === "RENT_AND_UTILITIES" ||
    t.category_primary === "LOAN_PAYMENTS" ||
    t.category_detailed === "GENERAL_SERVICES_INSURANCE" ||
    t.category_detailed === "GENERAL_SERVICES_CHILDCARE" ||
    t.category_detailed === "GENERAL_SERVICES_EDUCATION"
  );
}

/**
 * "Netflix.com #123" and "NETFLIX" are one payee: lowercased words, no numbers, payment
 * references or web suffix.
 */
export function merchantKey(payee: string): string {
  const words = payee
    .toLowerCase()
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !/^\d+$/.test(w) && !["com", "www", "inc", "llc", "ltd"].includes(w))
    .filter((w, i) => i === 0 || !isReference(w));
  return words.slice(0, 4).join("-") || "unknown";
}

/**
 * A bank's reference for one payment, new each time ("CA07FD43CF21C18" in "CAPITAL ONE CRCARDPMT
 * CA07FD43CF21C18"): letters and digits switching back and forth. A name with a number in it
 * ("Forever21", "23andMe", "Hotel1888") switches once or twice.
 */
function isReference(word: string): boolean {
  if (word.length < 7) return false;
  let switches = 0;
  for (let i = 1; i < word.length; i++) {
    if (/\d/.test(word[i] as string) !== /\d/.test(word[i - 1] as string)) switches++;
  }
  return switches >= 3;
}

/**
 * A payee as a person would name it: "CHASE CREDIT CRD AUTOPAY PPD ID: 1234567890" is "Chase
 * Credit CRD Autopay". Drops the bank's reference ids and long numbers, and tames all capitals.
 */
export function cleanPayee(payee: string): string {
  const s = payee
    .replace(/\b(?:PPD|WEB|CCD|TEL|ACH|POS|ARC)\s+ID:?\s*\S+/gi, " ")
    .replace(/\b(?:ID|REF|CONF|TRN|TRACE)\s*(?:#|NO\.?|:)\s*\S+/gi, " ")
    .replace(/\S*\d{5,}\S*/g, " ")
    .replace(/[\s:#*-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return payee.trim();
  if (/[a-z]/.test(s)) return s;
  return (
    s
      .split(" ")
      // Short words without a vowel are abbreviations (PMT, CRD); the rest read as words.
      .map((w) => (w.length <= 3 && !/[AEIOUY]/.test(w) ? w : w[0] + w.slice(1).toLowerCase()))
      .join(" ")
  );
}

/** Card issuers as their payments name them, and as a person says them. First match wins. */
const ISSUERS: [RegExp, string][] = [
  [/\bgemini\b/i, "Gemini"],
  [/\bamex\b|american\s*express/i, "American Express"],
  [/capital\s*one|\bcap\s*one\b|\bcapone\b/i, "Capital One"],
  [/\bapple\s*card\b|\bgs\s*bank\b|goldman/i, "Apple"],
  [/\bchase\b/i, "Chase"],
  [/\bciti(?:bank|cards?)?\b/i, "Citi"],
  [/\bdiscover\b/i, "Discover"],
  [/wells\s*fargo/i, "Wells Fargo"],
  [/bank\s*of\s*america|\bbk\s*of\s*amer|\bboa\b/i, "Bank of America"],
  [/barclay/i, "Barclays"],
  [/synchrony|\bsyncb\b/i, "Synchrony"],
  [/\bu\.?\s?s\.?\s*bank\b|\busbank\b/i, "U.S. Bank"],
  [/\bbilt\b/i, "Bilt"],
  [/\bpaypal\b/i, "PayPal"],
  [/\brobinhood\b/i, "Robinhood"],
  [/\bfidelity\b|\belan\b/i, "Fidelity"],
];

/** The card issuer a payment names ("Gemini" for "GEMINI CARDPYMT"), or null. */
export function cardIssuer(payee: string): string | null {
  return ISSUERS.find(([re]) => re.test(payee))?.[1] ?? null;
}

/**
 * A card's payment as a person would name it ("Gemini card payment"), from what the bank calls it
 * ("GEMINI CARDPYMT", "Payment to Chase card ending in 1882"), with its last digits when given.
 * Unknown issuers keep the bank's words.
 */
export function cardPaymentName(payee: string): string {
  const issuer = cardIssuer(payee);
  if (!issuer) return payee;
  const digits = /(?:ending\s+(?:in\s+)?|[x*•]{2,}\s*)(\d{4})\b/i.exec(payee)?.[1];
  const name = issuer === "Apple" ? "Apple Card payment" : `${issuer} card payment`;
  return digits ? `${name} (••${digits})` : name;
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);
const addDays = (day: string, n: number) =>
  new Date(Date.parse(day) + Math.round(n) * DAY_MS).toISOString().slice(0, 10);
const money = (b: Big) => b.toFixed(2);

/** The middle month (the mean of the two middle ones for an even count). */
function medianOf(xs: Big[]): Big {
  const s = [...xs].sort((a, b) => a.cmp(b));
  const mid = Math.floor(s.length / 2);
  if (!s.length) return new Big(0);
  return s.length % 2 ? (s[mid] as Big) : (s[mid - 1] as Big).plus(s[mid] as Big).div(2);
}
const samePrice = (a: Big, b: Big) => a.minus(b).abs().lte(b.abs().times(SAME_PRICE).plus("0.01"));

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/**
 * Purchases made in person, by Plaid's detailed category: a haircut, a meal, groceries, fuel, a
 * store. Bought again about every month, they still aren't autopays: nobody's card is charged by
 * itself. (The owner, on a barbershop under Autopays: "who autopays their barbershop??")
 */
const IN_PERSON = [
  "PERSONAL_CARE_HAIR_AND_BEAUTY",
  "PERSONAL_CARE_LAUNDRY_AND_DRY_CLEANING",
  "FOOD_AND_DRINK_",
  "TRANSPORTATION_GAS",
  "TRANSPORTATION_TAXIS_AND_RIDE_SHARES",
  "MEDICAL_PHARMACIES_AND_SUPPLEMENTS",
  "ENTERTAINMENT_CASINOS_AND_GAMBLING",
  "GENERAL_MERCHANDISE_BOOKSTORES_AND_NEWSSTANDS",
  "GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES",
  "GENERAL_MERCHANDISE_CONVENIENCE_STORES",
  "GENERAL_MERCHANDISE_DEPARTMENT_STORES",
  "GENERAL_MERCHANDISE_DISCOUNT_STORES",
  "GENERAL_MERCHANDISE_ELECTRONICS",
  "GENERAL_MERCHANDISE_GIFTS_AND_NOVELTIES",
  "GENERAL_MERCHANDISE_OFFICE_SUPPLIES",
  "GENERAL_MERCHANDISE_PET_SUPPLIES",
  "GENERAL_MERCHANDISE_SPORTING_GOODS",
  "GENERAL_MERCHANDISE_SUPERSTORES",
  "GENERAL_MERCHANDISE_TOBACCO_AND_VAPE",
  "HOME_IMPROVEMENT_",
];

/** A purchase made in person (see IN_PERSON): never an autopay, however often it comes. */
export function boughtInPerson(categoryDetailed: string | null | undefined): boolean {
  const d = categoryDetailed ?? "";
  return IN_PERSON.some((c) => (c.endsWith("_") ? d.startsWith(c) : d === c));
}

/**
 * Charges on a schedule: every gap between the latest ones within a few days of the usual gap.
 * An autopay is charged on its billing day (a weekend or a short month moves it a day or three);
 * someone who comes back about monthly comes after 25 days one time and 36 the next.
 */
function onSchedule(dates: string[], cadence: (typeof CADENCES)[number]): boolean {
  const gaps = dates
    .slice(1)
    .map((d, i) => daysBetween(dates[i] as string, d))
    .slice(-6);
  const usual = median(gaps);
  const slack = Math.max(SCHEDULE_SLACK_DAYS, cadence.days * 0.05);
  return gaps.every((g) => Math.abs(g - usual) <= slack);
}

/** The cadence a series of charges keeps, if it keeps one. */
function cadenceOf(dates: string[]): (typeof CADENCES)[number] | null {
  const gaps = dates.slice(1).map((d, i) => daysBetween(dates[i] as string, d));
  const recent = gaps.slice(-6);
  if (!recent.length) return null;
  for (const c of CADENCES) {
    if (dates.length < c.charges) continue;
    const fits = recent.filter((g) => g >= c.min && g <= c.max).length;
    const m = median(recent);
    if (m >= c.min && m <= c.max && fits >= Math.ceil(recent.length * 0.75)) return c;
  }
  return null;
}

/** Days between charges for a series of charge days, by the cadence it keeps (a month if none). */
export function cadenceDays(dates: string[]): number {
  return cadenceOf([...new Set(dates)].sort())?.days ?? 30.44;
}

interface Series {
  key: string;
  account_id: string;
  txns: SpendTxn[];
}

/** One account's repeating charges to one payee, if they repeat. */
function recurringOf(s: Series, today: string) {
  // Charges only: a refund isn't part of the pattern.
  const charges = s.txns.filter((t) => new Big(t.amount).gt(0));
  // Two charges on one day (a retry, a split) count once, at their total.
  const byDay = new Map<string, SpendTxn>();
  for (const t of charges) {
    const prev = byDay.get(t.date);
    byDay.set(
      t.date,
      prev ? { ...t, amount: money(new Big(prev.amount).plus(t.amount)) } : { ...t },
    );
  }
  const days = [...byDay.values()];
  const cadence = cadenceOf(days.map((t) => t.date));
  if (!cadence) return null;
  const last = days[days.length - 1] as SpendTxn;
  const amounts = days.map((t) => new Big(t.amount));
  // A fixed price: the latest charges hold one price, or two with a single change between them.
  const latestSix = amounts.slice(-6);
  let runs = 1;
  for (let i = 1; i < latestSix.length; i++) {
    if (!samePrice(latestSix[i] as Big, latestSix[i - 1] as Big)) runs++;
  }
  const fixed = runs <= 2;
  const recent = amounts.slice(-Math.min(4, amounts.length));
  let lo = recent[0] as Big;
  let hi = lo;
  for (const a of recent) {
    if (a.lt(lo)) lo = a;
    if (a.gt(hi)) hi = a;
  }
  const bill = isBill(last);
  // Spending that merely happens monthly (a restaurant, a store) moves in amount; only a bill
  // does that and still repeats.
  if (!fixed && !bill && hi.gt(lo.times(STEADY_SPREAD))) return null;
  // What isn't a bill is an autopay only when it's charged by itself: not bought in person, and
  // on a schedule rather than whenever the owner comes back (a haircut about monthly).
  if (
    !bill &&
    (boughtInPerson(last.category_detailed) ||
      !onSchedule(
        days.map((t) => t.date),
        cadence,
      ))
  ) {
    return null;
  }
  const latest = amounts[amounts.length - 1] as Big;
  // A fixed price is priced at the latest charge; anything that moves at its recent average: a
  // year's, for a bill that moves with the seasons, but a card's payment only its last three, since
  // it follows what goes on the card, which changes when the owner moves spending to another card.
  const window = paymentKind(last) === "card_payment" ? 3 : cadence.per_year;
  const n = Math.min(window, amounts.length);
  const perCharge = fixed
    ? latest
    : amounts
        .slice(-n)
        .reduce((x, a) => x.plus(a), new Big(0))
        .div(n);
  const allowed = cadence.days + Math.max(15, cadence.days * 0.25);
  return {
    cadence,
    days,
    last,
    latest,
    bill,
    yearly: perCharge.times(cadence.per_year),
    active: daysBetween(last.date, today) <= allowed,
    next_date: addDays(last.date, cadence.days),
    increase: fixed ? increaseOf(days, cadence, today) : null,
  };
}

/** The latest price rise in the last year, if the price was steady before it. */
function increaseOf(
  days: SpendTxn[],
  cadence: (typeof CADENCES)[number],
  today: string,
): Recurring["increase"] {
  const amounts = days.map((t) => new Big(t.amount));
  const latest = amounts[amounts.length - 1] as Big;
  let j = amounts.length - 1;
  while (j > 0 && samePrice(amounts[j - 1] as Big, latest)) j--;
  if (j === 0) return null;
  const before = amounts[j - 1] as Big;
  // The old price held for a while (one charge, for a yearly one): a price, not a blip.
  const held = cadence.per_year === 1 ? 1 : 2;
  let k = j - 1;
  while (k > 0 && samePrice(amounts[k - 1] as Big, before)) k--;
  if (j - k < held) return null;
  const since = (days[j] as SpendTxn).date;
  if (daysBetween(since, today) > WINDOW_DAYS) return null;
  if (latest.lte(before) || latest.minus(before).lt(before.times(MIN_INCREASE))) return null;
  return {
    from: money(before),
    to: money(latest),
    since,
    yearly: money(latest.minus(before).times(cadence.per_year)),
  };
}

/** What kind of autopay a payment that isn't spending is, by its category. */
function paymentKind(t: Pick<SpendTxn, "category_detailed">): AutopayKind {
  const d = t.category_detailed ?? "";
  if (d === "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT") return "card_payment";
  if (d.startsWith("LOAN_PAYMENTS")) return "loan";
  return "investing";
}

/**
 * Every charge that repeats, per payee and account, then joined across accounts: what's still
 * charging first, the latest first. Inactive ones are kept, for what stopped lately.
 */
function repeating(
  txns: SpendTxn[],
  today: string,
  kindOf: (t: SpendTxn, bill: boolean) => AutopayKind,
): Recurring[] {
  const series = new Map<string, Series>();
  const recurringFrom = addDays(today, -RECURRING_DAYS);
  for (const t of txns) {
    if (t.date <= recurringFrom) continue;
    const key = merchantKey(t.payee);
    const id = `${key}\u0000${t.account_id}`;
    const s = series.get(id) ?? { key, account_id: t.account_id, txns: [] };
    s.txns.push(t);
    series.set(id, s);
  }
  const byKey = new Map<string, { s: Series; r: NonNullable<ReturnType<typeof recurringOf>> }[]>();
  for (const s of series.values()) {
    const r = recurringOf(s, today);
    if (r) byKey.set(s.key, [...(byKey.get(s.key) ?? []), { s, r }]);
  }
  const all: Recurring[] = [];
  for (const [key, parts] of byKey) {
    // The same payee from two accounts is one entry: what's still charging, the latest first.
    const live = parts.filter((p) => p.r.active);
    const shown = (live.length ? live : parts).sort((x, y) =>
      y.r.last.date.localeCompare(x.r.last.date),
    );
    const { r } = shown[0] as (typeof parts)[number];
    const kind = kindOf(r.last, r.bill);
    const spending = kind === "subscription" || kind === "bill";
    const category = spending
      ? categoryOf(r.last.category_primary, r.last.category_detailed)
      : kind;
    all.push({
      key,
      payee: cleanPayee(r.last.payee),
      kind,
      category,
      category_label: CATEGORY_LABELS[category] ?? category,
      category_detailed: r.last.category_detailed,
      cadence: r.cadence.name,
      amount: money(r.latest),
      yearly: money(shown.reduce((x, p) => x.plus(p.r.yearly), new Big(0))),
      last_date: r.last.date,
      next_date: r.next_date,
      active: live.length > 0,
      accounts: shown.map((p) => ({
        id: p.s.account_id,
        name: p.r.last.account_name,
        institution_name: p.r.last.institution_name,
        type: p.r.last.account_type,
        amount: money(p.r.latest),
        yearly: money(p.r.yearly),
      })),
      history: r.days.slice(-6).map((t) => ({ date: t.date, amount: money(new Big(t.amount)) })),
      increase: r.increase,
      review: null,
      next_from: { account_id: p0Account(shown), by_hand: false, basis: "last_charge" },
      list: "autopays",
      per_charge: money(r.latest),
      varies: false,
    });
  }
  return all;
}

/** A timestamp as Postgres prints it ("2026-12-03 16:00:00.12+00") or ISO, in milliseconds. */
const instant = (t: string) => Date.parse(t.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")) || 0;

const p0Account = (shown: { s: Series }[]) => shown[0]?.s.account_id ?? null;

/** An account that shared no transaction lately: a bank that shares none, so moves to it can't show. */
const QUIET_DAYS = 45;

/**
 * Where each autopay's next payment comes from (decision 0024). A move the agent finished, or one
 * recorded since its latest charge, points the next payment at the new account. The data still
 * wins: a newer charge from another account than the recorded one undoes the record. An autopay
 * moved to an account whose charges can't be seen (a bank that shares no transactions, or paid by
 * hand) stays listed with its next date rolled forward, since it hasn't stopped, only moved out
 * of sight; one moved to an account that shares them has a cadence to show its first charge there.
 */
function applyMoves(
  list: Recurring[],
  today: string,
  switches: AutopaySwitch[],
  sources: AutopaySource[],
  seen: Set<string>,
) {
  for (const r of list) {
    const last = r.accounts[0]?.id ?? null;
    const sw = switches.find((x) => isAutopay(r, x.merchant) && x.state === "done");
    const src = sources.find((x) => isAutopay(r, x.merchant));
    let since: string | null = null;
    if (sw) {
      r.next_from = { account_id: sw.to_account_id, by_hand: false, basis: "switch" };
    } else if (src && (src.set_at.slice(0, 10) >= r.last_date || src.account_id === last)) {
      r.next_from = { account_id: src.account_id, by_hand: src.by_hand, basis: "recorded" };
      since = src.set_at.slice(0, 10);
    }
    if (r.next_from.basis === "last_charge") continue;
    const cadence = CADENCES.find((c) => c.name === r.cadence) ?? CADENCES[0];
    const to = r.next_from.account_id;
    const hidden = r.next_from.by_hand || !to || !seen.has(to);
    const allowed = cadence.days + Math.max(15, cadence.days * 0.25);
    if (!r.active && (hidden || (since && daysBetween(since, today) <= allowed))) r.active = true;
    if (!r.active) continue;
    let k = 1;
    while (r.next_date < today && k < 400) {
      r.next_date = addDays(r.last_date, cadence.days * ++k);
    }
  }
}

/** The last year of spending and its repeating charges, from transactions read by readSpendingTxns. */
export function analyzeSpending(
  txns: SpendTxn[],
  reviews: RecurringReview[],
  today: string,
  currency: string,
  extra: {
    /** Payments that aren't spending, from readPaymentTxns: card, loan and investing autopays. */
    payments?: SpendTxn[];
    /** Transfers that name a card issuer, from readIssuerTransfers. */
    issuer_transfers?: SpendTxn[];
    pay_from?: PayAccount[];
    switches?: AutopaySwitch[];
    sources?: AutopaySource[];
  } = {},
): SpendingReport {
  const switches = extra.switches ?? [];
  const sources = extra.sources ?? [];
  const seenFrom = addDays(today, -QUIET_DAYS);
  const seen = new Set(
    [...txns, ...(extra.payments ?? [])].filter((t) => t.date >= seenFrom).map((t) => t.account_id),
  );
  const from = addDays(today, -(WINDOW_DAYS - 1));
  const year = txns.filter((t) => t.date >= from);
  const first = year[0]?.date ?? today;
  const covered = Math.min(WINDOW_DAYS, Math.max(1, daysBetween(first, today) + 1));
  // Full calendar months only: the month under way is never compared.
  const monthStart = (n: number) => {
    const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - n);
    return d.toISOString().slice(0, 10);
  };
  const recentFrom = monthStart(RECENT_MONTHS);
  const beforeFrom = monthStart(RECENT_MONTHS + BEFORE_MONTHS);
  const lastYearFrom = monthStart(RECENT_MONTHS + 12);
  const changeTo = addDays(monthStart(0), -1);
  // Only accounts whose history reaches the start of the comparison: one linked in the summer
  // would otherwise look like new spending.
  const firstOf = new Map<string, string>();
  for (const t of txns) {
    const f = firstOf.get(t.account_id);
    if (!f || t.date < f) firstOf.set(t.account_id, t.date);
  }
  const reaching = (start: string) =>
    new Set(
      [...firstOf]
        .filter(([, f]) => daysBetween(f, start) >= -COVERAGE_SLACK_DAYS)
        .map(([id]) => id),
    );
  const coverYear = reaching(beforeFrom);
  const coverTwo = reaching(lastYearFrom);
  // The same months last year take seasons out (holidays, summer), when every account counted
  // for the year also reaches back that far.
  const lastYear = coverTwo.size > 0 && coverTwo.size === coverYear.size;
  const coveredAccounts = lastYear ? coverTwo : coverYear;
  const comparable = coveredAccounts.size > 0;
  const SPAN = RECENT_MONTHS + 12;
  const monthIndex = (date: string) =>
    (Number(date.slice(0, 4)) - Number(lastYearFrom.slice(0, 4))) * 12 +
    Number(date.slice(5, 7)) -
    Number(lastYearFrom.slice(5, 7));
  const byMonth = new Map<string, Big[]>();
  for (const t of txns) {
    if (t.date < lastYearFrom || t.date > changeTo || !coveredAccounts.has(t.account_id)) continue;
    const key = categoryOf(t.category_primary, t.category_detailed);
    const months = byMonth.get(key) ?? Array.from({ length: SPAN }, () => new Big(0));
    const i = monthIndex(t.date);
    months[i] = (months[i] as Big).plus(t.amount);
    byMonth.set(key, months);
  }
  /** The months a change holds the recent ones against, as indexes into byMonth's lists. */
  const baseline = lastYear
    ? { from: 0, to: RECENT_MONTHS }
    : { from: SPAN - RECENT_MONTHS - BEFORE_MONTHS, to: SPAN - RECENT_MONTHS };

  const cats = new Map<
    string,
    {
      amount: Big;
      onCards: Big;
      payees: Map<string, { payee: string; amount: Big; n: number }>;
    }
  >();
  let total = new Big(0);
  for (const t of year) {
    const key = categoryOf(t.category_primary, t.category_detailed);
    const c = cats.get(key) ?? {
      amount: new Big(0),
      onCards: new Big(0),
      payees: new Map(),
    };
    const amt = new Big(t.amount);
    c.amount = c.amount.plus(amt);
    if (t.account_type === "credit") c.onCards = c.onCards.plus(amt);
    const mk = merchantKey(t.payee);
    const p = c.payees.get(mk) ?? { payee: t.payee, amount: new Big(0), n: 0 };
    p.amount = p.amount.plus(amt);
    p.payee = t.payee;
    p.n++;
    c.payees.set(mk, p);
    cats.set(key, c);
    total = total.plus(amt);
  }
  const monthly = (amount: Big, days: number) => amount.times(DAYS_PER_MONTH).div(days);
  const byCategory: SpendingCategory[] = [...cats.entries()]
    .filter(([, c]) => c.amount.gt(0))
    .sort((a, b) => b[1].amount.cmp(a[1].amount))
    .map(([key, c]) => {
      const months = byMonth.get(key);
      const recent = months?.slice(SPAN - RECENT_MONTHS) ?? [];
      const recentM = comparable && months ? medianOf(recent) : null;
      const beforeM =
        comparable && months ? medianOf(months.slice(baseline.from, baseline.to)) : null;
      let change: SpendingCategory["change"] = null;
      if (recentM && beforeM && !LUMPY.has(key)) {
        const diff = recentM.minus(beforeM);
        const big =
          diff.abs().gte(CHANGE_MIN_MONTHLY) && diff.abs().gte(beforeM.times(CHANGE_SHARE));
        // Every recent month on the same side: one big month (a trip, a bill) isn't a trend.
        const up = recent.every((m) => m.gt(beforeM));
        const down = recent.every((m) => m.lt(beforeM));
        if (big && diff.gt(0) && up) change = "up";
        if (big && diff.lt(0) && down) change = "down";
      }

      return {
        key,
        label: CATEGORY_LABELS[key] ?? key,
        amount: money(c.amount),
        on_cards: money(c.onCards),
        monthly: money(monthly(c.amount, covered)),
        recent_monthly: recentM ? money(recentM) : null,
        before_monthly: beforeM ? money(beforeM) : null,
        change,
        top_payees: [...c.payees.values()]
          .filter((p) => p.amount.gt(0))
          .sort((a, b) => b.amount.cmp(a.amount))
          .slice(0, 5)
          .map((p) => ({ payee: p.payee, amount: money(p.amount), payments: p.n })),
      };
    });

  const reviewOf = new Map(reviews.map((x) => [x.merchant, x]));
  const all = repeating(txns, today, (_t, bill) => (bill ? "bill" : "subscription"));
  applyMoves(all, today, switches, sources, seen);
  for (const r of all) {
    const review = reviewOf.get(r.key);
    if (!review) continue;
    // A move recorded since the review can make its reason wrong ("paid from checking").
    const moved = sources.find(
      (x) => x.merchant === r.key && instant(x.set_at) > instant(review.reviewed_at),
    );
    const stale =
      !review.amount ||
      !!moved ||
      new Big(r.amount)
        .minus(review.amount)
        .abs()
        .gt(new Big(review.amount).times(REVIEW_STALE_SHARE));
    r.review = { ...review, stale };
  }
  const payments = repeating(extra.payments ?? [], today, paymentKind);
  for (const r of payments) {
    if (r.kind !== "card_payment") continue;
    r.issuer = cardIssuer(r.payee);
    r.payee = cardPaymentName(r.payee);
  }
  joinMovedCardPayments(
    payments,
    extra.payments ?? [],
    extra.issuer_transfers ?? [],
    today,
    switches,
    sources,
  );
  applyMoves(payments, today, switches, sources, seen);
  const recurring = all
    .filter((r) => r.active)
    .sort((a, b) => new Big(b.yearly).cmp(a.yearly) || a.key.localeCompare(b.key));
  const stopped = all
    .filter((r) => !r.active && daysBetween(r.last_date, today) <= 120)
    .sort((a, b) => b.last_date.localeCompare(a.last_date));
  for (const r of [...all, ...payments]) placeAutopay(r);
  const fmt = (b: Big) => formatMoney(money(b), currency);
  return {
    as_of: today,
    window: { from, to: today },
    currency,
    total: money(total),
    monthly: money(monthly(total, covered)),
    covered_days: covered,
    by_category: byCategory,
    change_window: comparable
      ? {
          recent: [recentFrom, changeTo],
          before: lastYear
            ? [lastYearFrom, addDays(monthStart(12), -1)]
            : [beforeFrom, addDays(recentFrom, -1)],
          basis: lastYear ? "last_year" : "before",
        }
      : null,
    recurring,
    recurring_yearly: money(recurring.reduce((s, r) => s.plus(r.yearly), new Big(0))),
    stopped,
    payments: payments
      .filter((r) => r.active && new Big(r.amount).gte(MIN_PAYMENT))
      .sort((a, b) => new Big(b.yearly).cmp(a.yearly) || a.key.localeCompare(b.key)),
    pay_from: extra.pay_from ?? [],
    switches,
    sources,
    assumptions: [
      "Spending is every purchase on linked cards and bank accounts over the last year, net of refunds. Transfers between your own accounts, card and loan payments, pay and bank fees are left out.",
      `A charge repeats when the same payee was paid about every month, three months or year, at least three times (twice for yearly). Only a bill, or a charge that comes by itself on a schedule, counts: something bought in person (a haircut, a meal, a store) or whenever you come back is spending, not an autopay. A subscription's price is its latest charge; a bill that moves, like electricity, is priced at its recent average, and a card's payment at its last three, since it follows what goes on the card now. A category's change compares the last ${RECENT_MONTHS} full months (never the month under way, which is still being spent) with the same months a year earlier, or, without that much history, with the ${BEFORE_MONTHS} full months before them, counting only accounts whose history covers the whole span. Each side is its median month, so one big purchase doesn't move it. It shows once that moved by at least ${fmt(CHANGE_MIN_MONTHLY)} a month and a fifth, and each of the ${RECENT_MONTHS} months was on that side.`,
      "A price rise counts when the new price replaced one that held for at least two charges (one for a yearly charge), within the last year.",
      "Recurring payments are the charges that repeat, plus what leaves a bank account the same way without buying anything: a loan, a transfer into investing (a card's payment shows by its card). Each shows the account its last payment came from, and the one the next comes from when it moved since: a move your agent finished, or one it recorded (some banks share no transactions, so a payment from them can't be seen). The next one is due one cadence after the last. Whether a payment is set up as an autopay or paid by hand each time isn't in the data, only that it repeats, unless your agent recorded that you pay it by hand.",
    ],
  };
}

export async function readSpendingReport(
  db: AgentDb,
  today: string,
  currency: string,
): Promise<SpendingReport> {
  const [txns, reviews, payments, issuer_transfers, pay_from, switches, sources] =
    await Promise.all([
      readSpendingTxns(db, today),
      readReviews(db),
      readPaymentTxns(db, today),
      readIssuerTransfers(db, today),
      readPayAccounts(db),
      readSwitches(db),
      readSources(db),
    ]);
  return analyzeSpending(txns, reviews, today, currency, {
    payments,
    issuer_transfers,
    pay_from,
    switches,
    sources,
  });
}

/** Every autopay still going, spending and payments alike, by its key. */
export function autopayOf(report: Pick<SpendingReport, "recurring" | "payments">, key: string) {
  const all = [...report.recurring, ...report.payments];
  return all.find((r) => r.key === key) ?? all.find((r) => isAutopay(r, key)) ?? null;
}

/** Whether a merchant key, as a move, switch or review recorded it, names this autopay. */
export function isAutopay(r: Pick<Recurring, "key" | "aliases">, merchant: string): boolean {
  return r.key === merchant || !!r.aliases?.includes(merchant);
}

/** The account an autopay was moved to: a finished move, or one recorded since its last charge. */
function movedTo(r: Recurring, switches: AutopaySwitch[], sources: AutopaySource[]) {
  const sw = switches.find((x) => isAutopay(r, x.merchant) && x.state === "done");
  if (sw) return sw.to_account_id;
  const src = sources.find((x) => isAutopay(r, x.merchant));
  return src && !src.by_hand && src.set_at.slice(0, 10) >= r.last_date ? src.account_id : null;
}

/** How far from its due day a transfer to the issuer may be and still be the card's autopay. */
const TRANSFER_SLACK_DAYS = 5;
/** And how far from what the card's payment usually comes to. */
const TRANSFER_RANGE = ["0.25", "2"] as const;

const CARD_PAYMENT = "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT";

/**
 * A card's autopay moved to another bank, which names the payment its own way ("CAPITAL ONE"
 * where the old bank said "CAPITAL ONE CRCARDPMT ..."): one charge there can't repeat on its
 * own, so the autopay looked gone (owner, 2026-12-18: a card's autopay moved to savings dropped
 * off the Spending page). The payment carries on its series when it is the same issuer's, from
 * another account, a cadence after the series' last charge, its own name repeats nowhere, and the
 * old account has missed its turn. When the move itself is known (an agent did it or recorded it),
 * the first payment from the new account counts at once, even filed as a plain transfer: waiting
 * left the buffer holding money for a payment already made (owner, 2026-12-23).
 * The series then reads as paid from that account; its key stays, the new name an alias.
 */
function joinMovedCardPayments(
  list: Recurring[],
  payments: SpendTxn[],
  transfers: SpendTxn[],
  today: string,
  switches: AutopaySwitch[],
  sources: AutopaySource[],
) {
  const keys = new Set(list.map((r) => r.key));
  for (const r of list) {
    if (r.kind !== "card_payment" || !r.issuer) continue;
    const c = CADENCES.find((x) => x.name === r.cadence);
    if (!c) continue;
    const moved = movedTo(r, switches, sources);
    // Without a known move, only once the old account missed its turn: an extra payment from
    // elsewhere isn't one.
    const missed = daysBetween(r.last_date, today) > c.max;
    if (!missed && !moved) continue;
    // A plain transfer counts only from the account the autopay moved to, about when it was due and
    // for about what it comes to, and not when that name was paid from there before (the issuer may
    // be an exchange the owner also moves money to).
    const usual = new Big(r.accounts[0]?.yearly ?? r.yearly).div(c.per_year);
    const theirs = transfers.filter(
      (t) => t.account_id === moved && cardIssuer(t.payee) === r.issuer,
    );
    const asTransfer = new Set(
      theirs.some((t) => t.date <= r.last_date)
        ? []
        : theirs.filter(
            (t) =>
              new Big(t.amount).gte(usual.times(TRANSFER_RANGE[0])) &&
              new Big(t.amount).lte(usual.times(TRANSFER_RANGE[1])),
          ),
    );
    const later = [...payments.filter((t) => t.category_detailed === CARD_PAYMENT), ...asTransfer]
      .filter(
        (t) =>
          (missed || t.account_id === moved) &&
          new Big(t.amount).gt(0) &&
          t.date > r.last_date &&
          !r.accounts.some((a) => a.id === t.account_id) &&
          cardIssuer(t.payee) === r.issuer &&
          !keys.has(merchantKey(t.payee)),
      )
      .sort((a, b) => a.date.localeCompare(b.date));
    // Each one a cadence after the one before, at the account the first went to.
    const joined: SpendTxn[] = [];
    for (const t of later) {
      const first = joined[0];
      if (
        first &&
        (t.account_id !== first.account_id || merchantKey(t.payee) !== merchantKey(first.payee))
      )
        continue;
      const gap = daysBetween(joined.at(-1)?.date ?? r.last_date, t.date);
      // One before its time is something else; past it, the series ended.
      if (gap < c.min) continue;
      if (gap > c.max) break;
      if (asTransfer.has(t) && Math.abs(gap - c.days) > TRANSFER_SLACK_DAYS) continue;
      joined.push(t);
    }
    const next = joined.at(-1);
    if (!next) continue;
    const amount = money(new Big(next.amount));
    const yearly = r.accounts[0]?.yearly ?? r.yearly;
    r.aliases = [merchantKey(next.payee)];
    r.amount = amount;
    r.last_date = next.date;
    r.next_date = addDays(next.date, c.days);
    r.active = daysBetween(next.date, today) <= c.days + Math.max(15, c.days * 0.25);
    r.accounts = [
      {
        id: next.account_id,
        name: next.account_name,
        institution_name: next.institution_name,
        type: next.account_type,
        amount,
        yearly,
      },
    ];
    r.yearly = yearly;
    r.history = [
      ...r.history,
      ...joined.map((t) => ({ date: t.date, amount: money(new Big(t.amount)) })),
    ].slice(-6);
    r.next_from = { account_id: next.account_id, by_hand: false, basis: "last_charge" };
  }
}
