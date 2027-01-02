import Big from "big.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { categorize } from "../simplefin/categories.js";
import { cardIssuer, cleanPayee, merchantKey, withoutPrefix, withoutReferences } from "./payees.js";

// What counts as spending (decision 0047), decided in one place for every page: the Spending page,
// the cash buffer's months, the repeating payments and the card math all read their transactions
// here. Each posted transaction on a card or bank account is spending, or is left out for a reason
// the page can show: it moved between accounts, paid a card or a loan, was pay, a bank fee, a
// payment the bank sent back, or the owner said it isn't spending.

/** Money moving between the user's own accounts or paying debt, rather than buying something. */
const NOT_SPENDING = ["TRANSFER_IN", "TRANSFER_OUT", "LOAN_PAYMENTS", "INCOME", "BANK_FEES"];

/** Plaid's primary categories for spending, longest first so a detailed one finds its own. */
const SPENDING_PRIMARIES = [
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

const CARD_PAYMENT = "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT";
const DAY_MS = 86_400_000;

/** The categories a person thinks in, from Plaid's: rent apart from bills, groceries apart. */
export function categoryOf(primary: string | null, detailed: string | null): string {
  switch (primary) {
    case null:
      return "uncategorized";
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

/**
 * The categories the owner can file a payee under, each with the Plaid category it stands for, so
 * everything that reads one (bills, rent, a card's rates) treats it as what the owner said it is.
 */
const PICKS = {
  rent: ["RENT_AND_UTILITIES", "RENT_AND_UTILITIES_RENT"],
  bills: ["RENT_AND_UTILITIES", "RENT_AND_UTILITIES_OTHER_UTILITIES"],
  groceries: ["FOOD_AND_DRINK", "FOOD_AND_DRINK_GROCERIES"],
  eating_out: ["FOOD_AND_DRINK", "FOOD_AND_DRINK_RESTAURANT"],
  shopping: ["GENERAL_MERCHANDISE", "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE"],
  home: ["HOME_IMPROVEMENT", "HOME_IMPROVEMENT_OTHER_HOME_IMPROVEMENT"],
  health: ["MEDICAL", "MEDICAL_OTHER_MEDICAL"],
  personal_care: ["PERSONAL_CARE", "PERSONAL_CARE_OTHER_PERSONAL_CARE"],
  services: ["GENERAL_SERVICES", "GENERAL_SERVICES_OTHER_GENERAL_SERVICES"],
  giving: [
    "GOVERNMENT_AND_NON_PROFIT",
    "GOVERNMENT_AND_NON_PROFIT_OTHER_GOVERNMENT_AND_NON_PROFIT",
  ],
  transport: ["TRANSPORTATION", "TRANSPORTATION_OTHER_TRANSPORTATION"],
  travel: ["TRAVEL", "TRAVEL_OTHER_TRAVEL"],
  entertainment: ["ENTERTAINMENT", "ENTERTAINMENT_OTHER_ENTERTAINMENT"],
  other: ["OTHER", "OTHER_OTHER"],
} as const satisfies Record<string, readonly [string, string]>;

/** Money to this payee isn't spending (the owner's own account elsewhere, money lent). */
export const NOT_SPENDING_PICK = "not_spending";
export const PAYEE_CATEGORIES: readonly string[] = [...Object.keys(PICKS), NOT_SPENDING_PICK];

/** Where the owner, or their agent, said a payee belongs, kept across syncs. */
export interface PayeeRule {
  payee_key: string;
  category: string;
  set_by: "owner" | "agent";
}

/** One payment filed by itself, whatever its payee is filed under (decision 0050). */
export interface PaymentRule {
  transaction_id: string;
  category: string;
  paid_to: string | null;
  set_by: "owner" | "agent";
}

/** Why a transaction is spending, or is left out of it. */
export type CountsAs =
  | "spending"
  | "transfer"
  | "card_payment"
  | "loan"
  | "fee"
  | "income"
  /** A payment the bank sent back, and the credit that returned it: together they are nothing. */
  | "returned"
  /** The owner, or their agent, said it isn't spending. */
  | "ruled_out";

/** A posted transaction as the database has it. */
export interface RawTxn {
  id?: string;
  account_id: string;
  account_type: string;
  account_name: string;
  institution_name: string | null;
  date: string;
  /** Positive = money out. */
  amount: string;
  payee: string;
  /** The bank's own line for it, where a returned payment says so. */
  description?: string | null;
  currency?: string | null;
  category_primary: string | null;
  category_detailed: string | null;
}

/** One with its say: its category is the owner's where they gave one. */
export interface CountedTxn extends RawTxn {
  counts_as: CountsAs;
  payee_key: string;
  /** The category before the owner's: the bank's, or what its description plainly says. */
  bank_primary: string | null;
  bank_detailed: string | null;
  /** Its category was read from its description: the bank sent none. */
  guessed: boolean;
  /** A payment the bank files as moving money, counted as spending because someone said so. */
  moved_money: boolean;
  /** Who filed this payment by itself, when someone did. */
  filed_alone: "owner" | "agent" | null;
  /** This payment as it would count with its payee, when it was filed by itself. */
  with_payee?: CountedTxn;
}

export const isMoving = (primary: string | null) =>
  primary !== null && NOT_SPENDING.includes(primary);

/** "Zelle payment to Jane Doe JPM99abc": who it went to, and how. */
const APP_ONLY = /^(zelle|venmo|cash\s?app|apple cash|paypal)$/i;
const PERSON_PAYMENT = /^(zelle|venmo|cash\s?app|apple cash|paypal)\b.*?\b(?:to|from)\s+(.{2,})$/i;

/** A payee as the page names it: a payment to a person by the person, not by the app's code. */
export function payeeLabel(payee: string): string {
  const clean = cleanPayee(withoutPrefix(payee.trim()));
  const m = PERSON_PAYMENT.exec(clean);
  // "Withdrawal 02/13", "Crcardpmt CA07FD43CF21C18": the day or the code of one payment.
  if (!m) return withoutReferences(clean);
  // A person's name has no digits in it; the reference after it does.
  const who = (m[2] as string)
    .split(/\s+/)
    .filter((w) => !/\d/.test(w))
    .join(" ")
    // "ZELLE TO DOE JANE ON 12/01 REF #..."
    .replace(/\s+on(\s+ref\b.*)?$/i, "")
    .replace(/[\s:;,#*-]+$/, "");
  if (!who) return clean;
  const app = (m[1] as string).toLowerCase().replace(/\s+/g, " ");
  const named = app === "cashapp" ? "cash app" : app === "paypal" ? "PayPal" : app;
  return `${who} (${named[0]?.toUpperCase()}${named.slice(1)})`;
}

/** What a payee is known by: the same whatever number or reference the bank adds to it. */
export function payeeKey(payee: string): string {
  // Each check is to someone else: filing one says nothing of the next.
  const check = /^check\s*(?:#|no\.?)?\s*(\d+)$/i.exec(payee.trim());
  return check ? `check-${check[1]}` : merchantKey(payeeLabel(payee));
}

/** A savings account or a broker, by name: money moved there, not spent. */
const TO_OWN_MONEY =
  /\bto (?:my )?(?:savings|sav|brokerage)\b|\b(?:vanguard|fidelity|schwab|robinhood|e\*?trade|betterment|wealthfront|acorns|coinbase|treasurydirect)\b/i;

/**
 * The category of a transaction that came without one (a file, a bank that sends none): what its
 * description plainly says. Null when it isn't clear.
 */
function guess(t: RawTxn): { primary: string; detailed: string } | null {
  const out = !t.amount.startsWith("-");
  const text = [...new Set([t.payee, t.description ?? ""])].join(" ").trim();
  const known = categorize({ text, out, accountType: t.account_type });
  if (known) return known;
  const bank = t.account_type !== "credit";
  // "GEMINI CARDPYMT", "CAPITAL ONE MOBILE PMT": an issuer's name and the word for paying it.
  const issuer = cardIssuer(text);
  if (
    bank &&
    out &&
    issuer &&
    issuer !== "PayPal" &&
    !/\b(debit ?card|debit crd|dbt crd|check ?card|purchase|pos|quickpay|zelle)\b/i.test(text) &&
    /pa?y?mt|payment|autopay|crcard|cardp/i.test(text)
  ) {
    return { primary: "LOAN_PAYMENTS", detailed: CARD_PAYMENT };
  }
  if (bank && out && /\batm\b|\bcash withdrawal\b/i.test(text)) {
    return { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_WITHDRAWAL" };
  }
  if (bank && out && TO_OWN_MONEY.test(text)) {
    return { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER" };
  }
  if (/\b(zelle|quickpay|venmo|cash\s?app|apple cash)\b/i.test(text)) {
    return out
      ? { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER" }
      : { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" };
  }
  return null;
}

function kindOf(primary: string | null, detailed: string | null): CountsAs {
  switch (primary) {
    case "TRANSFER_IN":
    case "TRANSFER_OUT":
      return "transfer";
    case "LOAN_PAYMENTS":
      return detailed === CARD_PAYMENT ? "card_payment" : "loan";
    case "BANK_FEES":
      return "fee";
    case "INCOME":
      return "income";
    default:
      return "spending";
  }
}

/** Words a bank uses for a payment that came back. */
const SENT_BACK =
  /\b(return(?:ed)?|rtn|rtrn|reversal|reversed|nsf|(?:non|in)[- ]?sufficient|bounced|rejected|refused|unpaid|chargeback)\b/i;
/** The fee's own words too: alone, they can be the fee given back. */
const FEE_WORDS = /\b(nsf|(?:non|in)[- ]?sufficient)\b/gi;
/** How long after the payment the credit can come: when it says it's a return, and when only its amount does. */
const RETURN_DAYS = 60;
const QUIET_RETURN_DAYS = 10;
/** An equal fee this recent explains a fee credit better than a returned payment does. */
const FEE_DAYS = 90;

/** A credit for less than this, filed as a fee without a word, is an ATM fee given back. */
const QUIET_RETURN_MIN = 10;

/** The bank and the card post one payment within this many days of each other. */
export const POSTING_DAYS = 10;
/** A category that says nothing of what the money was: none, or Plaid's "other". */
const UNSAID: ReadonlySet<string | null> = new Set([null, "OTHER"]);
/** Money in that names no one: a check or cash paid in, not a refund. */
const DEPOSIT = /^(?:check|deposit|mobile deposit|counter credit)\b/i;

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);

/**
 * Pairs each payment the bank sent back with the credit that returned it, on the same account and
 * for the same amount, and marks both returned. Banks file that credit as a fee, a transfer or
 * nothing at all, so the payment would stand as spending that never happened. A credit counts as
 * one when its description says so, or when it's filed as a bank fee without an equal fee before
 * it (which would make it a fee given back).
 */
function pairReturned(txns: CountedTxn[]) {
  const byAmount = new Map<string, CountedTxn[]>();
  for (const t of txns) {
    const id = `${t.account_id} ${new Big(t.amount).abs().toFixed(2)}`;
    const list = byAmount.get(id);
    if (list) list.push(t);
    else byAmount.set(id, [t]);
  }
  const words = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(/[^\p{L}]+/u)
        .filter((w) => w.length >= 4 && !/^(payment|return|item|credit|debit|transfer)/.test(w)),
    );
  for (const list of byAmount.values()) {
    if (list.length < 2) continue;
    for (const credit of list) {
      if (!credit.amount.startsWith("-") || credit.counts_as === "returned") continue;
      // A card's credits are refunds and payments of it; what bounces leaves a bank account.
      if (credit.account_type !== "depository") continue;
      const text = `${credit.description ?? ""} ${credit.payee}`;
      // "NSF FEE REFUND" gives a fee back, not the payment the fee was for; a tax return is pay.
      if (/\bfees?\b|\btax\b|\bdividend/i.test(text)) continue;
      const said = SENT_BACK.test(text);
      const quiet =
        credit.bank_primary === "BANK_FEES" && new Big(credit.amount).abs().gte(QUIET_RETURN_MIN);
      if (!said && !quiet) continue;
      const before = list.filter((t) => {
        const days = daysBetween(t.date, credit.date);
        return !t.amount.startsWith("-") && t.counts_as !== "returned" && days >= 0
          ? days <= FEE_DAYS
          : false;
      });
      if (!SENT_BACK.test(text.replace(FEE_WORDS, "")) && before.some((t) => t.counts_as === "fee"))
        continue;
      const named = words(text);
      const payments = before
        .filter(
          (t) =>
            t.counts_as !== "fee" &&
            daysBetween(t.date, credit.date) <= (said ? RETURN_DAYS : QUIET_RETURN_DAYS),
        )
        .map((t) => ({
          t,
          named: [...words(`${t.payee} ${t.description ?? ""}`)].some((w) => named.has(w)),
        }))
        // The one it names, else the latest.
        .sort((a, b) => Number(b.named) - Number(a.named) || b.t.date.localeCompare(a.t.date));
      const sentBack = payments[0]?.t;
      if (!sentBack) continue;
      // A shop's refund undoes its own purchase, not another payment that happens to match.
      const refund = !UNSAID.has(credit.bank_primary) && !isMoving(credit.bank_primary);
      if ((refund || /\bpurchase\b|\brefund/i.test(text)) && !payments[0]?.named) continue;
      sentBack.counts_as = "returned";
      credit.counts_as = "returned";
    }
  }
}

/** How long after a purchase a shop's refund of all of it can come. */
const REFUND_DAYS = 90;

/**
 * The payments filed by themselves, by transaction, each with the refund of it when a shop gave the
 * same amount back: the two stay together, or the refund would come off other spending.
 */
function withRefunds(txns: CountedTxn[], alone: PaymentRule[]): Map<string, PaymentRule> {
  const of = new Map(alone.map((r) => [r.transaction_id, r]));
  if (!of.size) return of;
  const bought = new Map<string, CountedTxn[]>();
  for (const t of txns) {
    if (!t.id || isMoving(t.bank_primary) || t.counts_as === "income") continue;
    const key = `${t.account_id} ${t.payee_key} ${new Big(t.amount).abs().toFixed(2)}`;
    const before = bought.get(key) ?? [];
    if (!t.amount.startsWith("-")) bought.set(key, [...before, t]);
    else {
      const last = before.pop();
      const rule = last?.id ? of.get(last.id) : undefined;
      if (last && rule && daysBetween(last.date, t.date) <= REFUND_DAYS) of.set(t.id, rule);
    }
  }
  return of;
}

/** What repeats goes by the payee: a payment filed by itself doesn't end or change a bill. */
export const withPayees = (txns: CountedTxn[]) => txns.map((t) => t.with_payee ?? t);

/** Who filed what a list shows: each payment by itself, or their payee. */
export function filedBy(
  txns: { filed_alone?: "owner" | "agent" | null }[],
  rule: Pick<PayeeRule, "set_by"> | undefined,
): "owner" | "agent" | null {
  if (!txns.length || txns.some((t) => !t.filed_alone)) return rule?.set_by ?? null;
  return txns.some((t) => t.filed_alone === "owner") ? "owner" : "agent";
}

/** Says for each transaction, oldest first, whether it's spending, and under what. */
export function countTxns(
  txns: RawTxn[],
  rules: PayeeRule[] = [],
  alone: PaymentRule[] = [],
): CountedTxn[] {
  const together = alone.length ? countTxns(txns, rules) : [];
  const aloneOf = withRefunds(together, alone);
  const ruleOf = new Map(rules.map((r) => [r.payee_key, r]));
  const out = txns.map((t, i): CountedTxn => {
    let primary = t.category_primary;
    let detailed = t.category_detailed;
    if (!primary && detailed) {
      const d = detailed;
      primary = [...NOT_SPENDING, ...SPENDING_PRIMARIES].find((p) => d.startsWith(p)) ?? null;
    }
    const g = !primary && !detailed ? guess(t) : null;
    if (g) ({ primary, detailed } = g);
    // A bank that names only the app, where its own line says who was paid.
    const line = t.description ?? "";
    const own = t.id ? aloneOf.get(t.id) : undefined;
    const app = APP_ONLY.test(t.payee.trim());
    const payee = own?.paid_to
      ? app
        ? `${own.paid_to} (${t.payee.trim()})`
        : own.paid_to
      : app && PERSON_PAYMENT.test(cleanPayee(line))
        ? payeeLabel(line)
        : t.payee;
    return {
      ...t,
      payee,
      category_primary: primary,
      category_detailed: detailed,
      bank_primary: primary,
      bank_detailed: detailed,
      payee_key: payeeKey(payee),
      counts_as: kindOf(primary, detailed),
      guessed: g !== null,
      moved_money: false,
      filed_alone: own?.set_by ?? null,
      ...(own && together[i] ? { with_payee: together[i] } : {}),
    };
  });
  // A credit on a card, without a category, for what a bank account paid a card that week is that
  // payment arriving, whatever the card calls it ("ELECTRONIC DEPOSIT").
  const sent = out.filter((t) => t.counts_as === "card_payment" && t.account_type !== "credit");
  // Money into a bank account with no category (or "other", which says as little) is a refund only
  // from someone paid before, and for no more than they were paid. Anything else is money coming in
  // (pay from a shop that's also shopped at, a check deposited, a card's cash back), which would
  // hide as much spending.
  const paid = new Map<string, Big>();
  const filed = new Map<string, Big>();
  const filedAlone = new Map<string, { t: CountedTxn; category: string; left: Big }[]>();
  for (const [i, t] of out.entries()) {
    const inflow = t.amount.startsWith("-");
    const amount = new Big(t.amount).abs();
    if (inflow && t.bank_primary === null && t.account_type === "credit") {
      const i = sent.findIndex(
        (x) => amount.eq(x.amount) && Math.abs(daysBetween(x.date, t.date)) <= POSTING_DAYS,
      );
      if (i >= 0) {
        sent.splice(i, 1);
        t.counts_as = "card_payment";
        t.bank_primary = t.category_primary = "LOAN_PAYMENTS";
        t.bank_detailed = t.category_detailed = CARD_PAYMENT;
        t.guessed = true;
      }
    }
    if (!inflow && t.account_type === "depository" && t.counts_as === "spending") {
      paid.set(t.payee_key, (paid.get(t.payee_key) ?? new Big(0)).plus(amount));
    } else if (inflow && UNSAID.has(t.bank_primary) && t.account_type === "depository") {
      const left = paid.get(t.payee_key) ?? new Big(0);
      if (left.gte(amount) && !DEPOSIT.test(t.payee)) {
        paid.set(t.payee_key, left.minus(amount));
      } else t.counts_as = "income";
    }
    const own = t.id ? aloneOf.get(t.id) : undefined;
    let rule: { category: string } | undefined = own ?? ruleOf.get(t.payee_key);
    if (!rule || t.counts_as === "income") continue;
    // What paid off a card is never spending: its purchases are. Only a guess at one can be wrong.
    if (t.counts_as === "card_payment" && !t.guessed) continue;
    // A payment arriving on the card itself is the card's, whoever it's filed under.
    if (inflow && t.account_type === "credit" && isMoving(t.bank_primary)) continue;
    if (rule.category === NOT_SPENDING_PICK) {
      if (t.counts_as === "spending" || t.counts_as === "transfer") t.counts_as = "ruled_out";
      continue;
    }
    const moved = isMoving(t.bank_primary);
    if (moved && own) {
      const key = t.with_payee?.payee_key ?? t.payee_key;
      const list = filedAlone.get(key) ?? [];
      filedAlone.set(key, [...list, { t, category: own.category, left: amount }]);
    } else if (moved) {
      // Money back from a payee comes off what they were paid, never below it: an app's balance
      // cashed out, or friends paying their share, isn't spending undone.
      const left = filed.get(t.payee_key) ?? new Big(0);
      if (!inflow || left.gte(amount)) {
        filed.set(t.payee_key, inflow ? left.minus(amount) : left.plus(amount));
      } else {
        // Or off one of theirs filed by itself, in the category that one is in.
        const one = filedAlone.get(t.payee_key)?.findLast((x) => x.left.gte(amount));
        if (!one) continue;
        one.left = one.left.minus(amount);
        t.with_payee = together[i];
        t.filed_alone = one.t.filed_alone;
        t.payee = one.t.payee;
        t.payee_key = one.t.payee_key;
        rule = { category: one.category };
      }
    }
    const pick = PICKS[rule.category as keyof typeof PICKS];
    if (!pick) continue;
    t.counts_as = "spending";
    t.moved_money = moved;
    // The bank's own, when it says the same thing, is more exact ("electricity", not "a bill").
    if (categoryOf(t.category_primary, t.category_detailed) !== rule.category || t.moved_money) {
      [t.category_primary, t.category_detailed] = pick;
    }
    // A repeating payment is found by its name, which a bank changes with each transfer.
    if (t.moved_money) t.payee = payeeLabel(t.payee);
  }
  pairReturned(out);
  return out;
}

export async function readPayeeRules(db: Pick<AgentDb, "query">): Promise<PayeeRule[]> {
  const { rows } = await db.query<PayeeRule>(
    "select payee_key, category, set_by from payee_category order by payee_key",
  );
  return rows;
}

export async function readPaymentRules(db: Pick<AgentDb, "query">): Promise<PaymentRule[]> {
  const { rows } = await db.query<PaymentRule>(
    "select transaction_id, category, paid_to, set_by from payment_category",
  );
  return rows;
}

/**
 * Every posted transaction on the owner's cards and bank accounts over the last `days`, oldest
 * first, each with whether it counts as spending.
 */
export async function readCountedTxns(
  db: AgentDb,
  today: string,
  days: number,
): Promise<CountedTxn[]> {
  // A payment sent back is known by the payment: read far enough before the window to have both.
  const [{ rows }, rules, alone] = await Promise.all([
    db.query<RawTxn>(
      `select t.id, t.account_id, a.type as account_type, a.name as account_name, i.institution_name,
         to_char(t.date, 'YYYY-MM-DD') as date, t.amount::text as amount,
         coalesce(nullif(t.merchant_name, ''), t.name, 'Unknown') as payee,
         t.name as description, t.currency, t.category_primary, t.category_detailed
       from transaction t
       join account a on a.id = t.account_id
       join item i on i.id = a.item_id
       where t.removed_at is null and not t.pending
         and a.type in ('credit', 'depository')
         and t.date > $1::date - $2::int and t.date <= $1::date
       order by t.date, t.id`,
      [today, days + RETURN_DAYS],
    ),
    readPayeeRules(db),
    readPaymentRules(db),
  ]);
  const from = new Date(Date.parse(today) - days * DAY_MS).toISOString().slice(0, 10);
  return countTxns(rows, rules, alone).filter((t) => t.date > from);
}
