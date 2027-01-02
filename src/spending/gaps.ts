import Big from "big.js";
import {
  type CountedTxn,
  type CountsAs,
  filedBy,
  type PayeeRule,
  POSTING_DAYS,
  payeeLabel,
} from "./counts.js";
import { cardIssuer, cardPaymentName } from "./payees.js";

// What the spending figures don't hold (decision 0047): what left the accounts and isn't counted,
// by why, and the purchases known to be missing. Some banks share only their last 90 days, and a
// card that isn't linked shares nothing, so a year's figure can be short without looking it. The
// sign is in the bank account: a card was paid, and no purchases here account for it. Those
// payments are what's known of that spending, so the totals hold them, named as what they are.

export type PayeeRuleSet = ReadonlyMap<string, Pick<PayeeRule, "category" | "set_by">>;

export interface LeftOutPayee {
  key: string;
  payee: string;
  amount: string;
  payments: number;
  /** Who left it out, when the bank would have counted it. */
  filed_by: "owner" | "agent" | null;
  /** Whether filing it can make it count: not what paid off a card, or bounced. */
  can_file: boolean;
}

export interface LeftOutGroup {
  key: "transfers" | "card_payments" | "loans" | "fees" | "returned" | "ruled_out";
  label: string;
  amount: string;
  payments: number;
  /** Biggest first. */
  top_payees: LeftOutPayee[];
  payees: number;
}

export interface LeftOut {
  /** Over the last year, money out only. */
  total: string;
  groups: LeftOutGroup[];
}

const GROUPS: { key: LeftOutGroup["key"]; label: string; of: CountsAs }[] = [
  { key: "transfers", label: "Transfers", of: "transfer" },
  { key: "ruled_out", label: "Filed as not spending", of: "ruled_out" },
  { key: "card_payments", label: "Card payments", of: "card_payment" },
  { key: "loans", label: "Loan payments", of: "loan" },
  { key: "fees", label: "Bank fees and interest", of: "fee" },
  { key: "returned", label: "Payments sent back", of: "returned" },
];

const money = (b: Big) => b.toFixed(2);

/** Money out that isn't spending, by why: fees and what the owner left out net of what came back. */
export function leftOut(txns: CountedTxn[], rules: PayeeRuleSet, limit: number): LeftOut {
  let total = new Big(0);
  const groups: LeftOutGroup[] = [];
  for (const g of GROUPS) {
    const nets = g.of === "fee" || g.of === "ruled_out";
    const payees = new Map<
      string,
      { payee: string; amount: Big; guessed: boolean; txns: CountedTxn[] }
    >();
    for (const t of txns) {
      if (t.counts_as !== g.of) continue;
      const amount = new Big(t.amount);
      if (!nets && amount.lte(0)) continue;
      const p = payees.get(t.payee_key) ?? {
        payee: "",
        amount: new Big(0),
        guessed: true,
        txns: [],
      };
      p.payee =
        g.of === "card_payment" ? cardPaymentName(payeeLabel(t.payee)) : payeeLabel(t.payee);
      p.amount = p.amount.plus(amount);
      p.txns.push(t);
      if (!t.guessed) p.guessed = false;
      payees.set(t.payee_key, p);
    }
    const list = [...payees.entries()]
      .filter(([, p]) => p.amount.gt(0))
      .sort((a, b) => b[1].amount.cmp(a[1].amount));
    if (!list.length) continue;
    const amount = list.reduce((s, [, p]) => s.plus(p.amount), new Big(0));
    total = total.plus(amount);
    groups.push({
      key: g.key,
      label: g.label,
      amount: money(amount),
      payments: list.reduce((n, [, p]) => n + p.txns.length, 0),
      top_payees: list.slice(0, limit).map(([key, p]) => ({
        key,
        payee: p.payee,
        amount: money(p.amount),
        payments: p.txns.length,
        filed_by: g.of === "ruled_out" ? filedBy(p.txns, rules.get(key)) : null,
        can_file: g.of !== "returned" && (g.of !== "card_payment" || p.guessed),
      })),
      payees: list.length,
    });
  }
  return { total: money(total), groups };
}

export interface HistoryAccount {
  id: string;
  name: string;
  institution_name: string | null;
  type: string;
  mask: string | null;
}

/** Card payments with no purchases behind them here, by the card (or the issuer's cards) paid. */
export interface UnseenCard {
  /** The issuer the payments name, as they name it; null when they name none. */
  issuer: string | null;
  /**
   * before: paid before its history here begins (some banks share only 90 days); silent: linked,
   * but it shares no transactions; unlinked: no card of that issuer is linked.
   */
  why: "before" | "silent" | "unlinked";
  /** The linked cards it could be: one, or several of the same issuer. */
  cards: { id: string; name: string; institution_name: string | null }[];
  /** For before: the day its history begins. */
  from: string | null;
  /** Paid over the last year: about what it bought. */
  amount: string;
  payments: number;
}

export interface SpendingHistory {
  /** The earliest transaction on any account. */
  from: string | null;
  /** Each card and bank account with its first transaction here; null when it shares none. */
  accounts: {
    id: string;
    name: string;
    institution_name: string | null;
    type: string;
    from: string | null;
    /** It reaches back over the whole year the figures cover. */
    full_year: boolean;
  }[];
  /** Spending known only by the card payments: in the totals, as a category of their own. */
  unseen: UnseenCard[];
}

const DAY_MS = 86_400_000;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);

/** An account starting this close to the year's start covers it: not everyone buys daily. */
const SLACK_DAYS = 20;
/**
 * How far back each account goes, and which card payments have no purchases behind them: paid to a
 * linked card before its history begins, or to a card that isn't linked. `txns` are everything on
 * the accounts; `from` is the first day of the year the figures cover. `transfers` are those naming
 * a card issuer, which some banks file a card's payment as. Also returns the payments.
 */
export function spendingHistory(
  txns: CountedTxn[],
  accounts: HistoryAccount[],
  from: string,
  today: string,
  transfers: ReadonlySet<CountedTxn> = new Set(),
): { history: SpendingHistory; unseen: Set<CountedTxn> } {
  const firstOf = new Map<string, string>();
  for (const t of txns) {
    const f = firstOf.get(t.account_id);
    if (!f || t.date < f) firstOf.set(t.account_id, t.date);
  }
  const cards = accounts.filter((a) => a.type === "credit");
  const issuerOf = (a: HistoryAccount) => cardIssuer(`${a.institution_name ?? ""} ${a.name}`);
  const nameOf = (t: CountedTxn) => `${t.payee} ${t.description ?? ""}`;
  const out = (t: CountedTxn) => t.account_type === "depository" && new Big(t.amount).gt(0);
  const direct = txns.filter((t) => t.counts_as === "card_payment" && out(t));
  const paid = [...direct, ...movedToTransfers(direct, [...transfers].filter(out), nameOf)].sort(
    (a, b) => a.date.localeCompare(b.date),
  );
  // Each payment arriving on a linked card explains one leaving the bank.
  const arrived = txns.filter((t) => t.counts_as === "card_payment" && t.account_type === "credit");
  const used = new Set<CountedTxn>();
  /** The cards that show their payments arriving: an unmatched one went elsewhere. */
  const showing = new Set<string>();
  const paidBefore = new Map<string, string>();
  const unmatched: CountedTxn[] = [];
  for (const t of paid) {
    const issuer = cardIssuer(nameOf(t));
    const seen = arrived.find((a) => {
      const card = cards.find((c) => c.id === a.account_id);
      const theirs = card && issuerOf(card);
      return (
        !used.has(a) &&
        new Big(a.amount).abs().eq(t.amount) &&
        Math.abs(daysBetween(t.date, a.date)) <= POSTING_DAYS &&
        (!issuer || !theirs || issuer === theirs)
      );
    });
    if (seen) {
      used.add(seen);
      showing.add(seen.account_id);
      paidBefore.set(t.payee_key, seen.account_id);
    } else unmatched.push(t);
  }
  const older = new Set(
    unmatched.filter((t) => daysBetween(t.date, today) > POSTING_DAYS).map((t) => t.payee_key),
  );
  const unseen = new Set<CountedTxn>();
  const found = new Map<string, Omit<UnseenCard, "amount"> & { amount: Big }>();
  for (const t of unmatched) {
    if (t.date < from) continue;
    const line = nameOf(t);
    const known = cardIssuer(line);
    const digits = /(?:ending\s+(?:in\s+)?|\bcrd\s+|[x*•]{2,}\s*)(\d{4})\b/i.exec(line)?.[1];
    const named = digits ? cards.filter((c) => c.mask === digits) : [];
    // By its digits, its issuer, the card the same line paid before, or the bank's name in it.
    let theirs = named.length
      ? named
      : known
        ? cards.filter((c) => issuerOf(c) === known)
        : // Digits that are no linked card's are another card's, however alike the lines are.
          digits && cards.every((c) => c.mask)
          ? []
          : cards.filter((c) => paidBefore.get(t.payee_key) === c.id || namesBank(line, c));
    // A linked card that doesn't show its payments could be the one a line without a name paid.
    if (!known && !theirs.length && cards.some((c) => !showing.has(c.id))) continue;
    // Gone from the bank but not on the card yet: wait for it, rather than count it both ways.
    if (
      daysBetween(t.date, today) <= POSTING_DAYS &&
      (theirs.length
        ? theirs.some((c) => firstOf.has(c.id))
        : !known && cards.length > 0 && !older.has(t.payee_key))
    )
      continue;
    const startOf = (list: HistoryAccount[]) =>
      list
        .map((c) => firstOf.get(c.id))
        .filter((d): d is string => !!d)
        .sort()[0] ?? null;
    let start = startOf(theirs);
    if (start && t.date >= start) {
      // An issuer's several cards: it paid one that can't be seen yet only when those that can
      // show the payments they get, and this isn't among them.
      const open = theirs.filter((c) => (firstOf.get(c.id) ?? "9999") <= t.date);
      if (open.length === theirs.length || !open.every((c) => showing.has(c.id))) continue;
      theirs = theirs.filter((c) => !open.includes(c));
      start = startOf(theirs);
    }
    const why = start ? "before" : theirs.length ? "silent" : "unlinked";
    const issuer = known ?? issuerWords(t.payee);
    const id = `${why} ${issuer} ${theirs.map((c) => c.id).join(" ")}`;
    const u = found.get(id) ?? {
      issuer,
      why,
      cards: theirs.map((c) => ({ id: c.id, name: c.name, institution_name: c.institution_name })),
      from: start,
      amount: new Big(0),
      payments: 0,
    };
    found.set(id, { ...u, amount: u.amount.plus(t.amount), payments: u.payments + 1 });
    unseen.add(t);
  }
  return {
    unseen,
    history: {
      from: [...firstOf.values()].sort()[0] ?? null,
      accounts: accounts.map((a) => {
        const start = firstOf.get(a.id) ?? null;
        return {
          id: a.id,
          name: a.name,
          institution_name: a.institution_name,
          type: a.type,
          from: start,
          full_year: start !== null && daysBetween(from, start) <= SLACK_DAYS,
        };
      }),
      unseen: [...found.values()]
        .sort((a, b) => b.amount.cmp(a.amount))
        .map((u) => ({ ...u, amount: money(u.amount) })),
    },
  };
}

/**
 * The transfers that are a card's payment by another name: the issuer was paid as a card before,
 * from another account, and since that stopped this account sends it about as much. Money it also
 * sent there earlier is something else (the issuer may be an exchange too).
 */
function movedToTransfers(
  payments: CountedTxn[],
  transfers: CountedTxn[],
  nameOf: (t: CountedTxn) => string,
): CountedTxn[] {
  return transfers.filter((t) => {
    const issuer = cardIssuer(nameOf(t));
    const before = payments.filter(
      (p) => p.account_id !== t.account_id && cardIssuer(nameOf(p)) === issuer,
    );
    const last = before
      .map((p) => p.date)
      .sort()
      .at(-1);
    return (
      !!last &&
      before.some((p) => new Big(p.amount).times(2).gte(t.amount)) &&
      transfers.every(
        (x) => x.account_id !== t.account_id || cardIssuer(nameOf(x)) !== issuer || x.date > last,
      )
    );
  });
}

/** Whether a payment's line has a card's bank in it, for the issuers Tidysum has no list entry for. */
function namesBank(line: string, card: HistoryAccount): boolean {
  const words = (s: string) => s.toLowerCase().split(/[^\p{L}]+/u);
  const [first] = words(card.institution_name ?? "").filter((w) => w.length >= 4 && w !== "bank");
  return !!first && words(line).includes(first);
}

/** "USAA Credit Card Payment" is USAA's: an issuer Tidysum doesn't know, in the payment's words. */
function issuerWords(payee: string): string | null {
  const words = payeeLabel(payee)
    .split(/\s+/)
    .filter(
      (w) =>
        !/\d/.test(w) &&
        !/^(online|banking|bank|credit|debit|ach|card|crd|cc|e-?pay\w*|auto-?pay\w*|payments?|pymt|pmt|to|bill|ending|in|confirmation|your)[#:.]*$/i.test(
          w,
        ),
    );
  return words.slice(0, 3).join(" ") || null;
}
