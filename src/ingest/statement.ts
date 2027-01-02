import Big from "big.js";
import { negate, parseAmount, parseCsv, parseDate } from "./csvText.js";

// Reads the transactions file a bank's website gives out, whatever the bank calls its columns, so
// their agent passes the file and nothing else. Every bank's CSV differs: where the header is, one
// amount column or two, which sign means money out, US or European dates and decimals. What was
// worked out goes back to the agent with its totals, and money in and out can be swapped if the sign
// was read the wrong way.

export interface StatementRow {
  /** The day it posted, when the file says; else the day it happened. */
  date: string;
  /** The day it happened, when the file has both. */
  authorized: string | null;
  /** Plaid's sign: positive is money out. */
  amount: string;
  description: string;
  category?: string;
  kind?: string;
}

export interface Statement {
  rows: StatementRow[];
  /** The balance after the newest transaction, when a bank account's file carries one. */
  balance: { amount: string; on: string } | null;
  /** Rows left out because they haven't posted yet: the next file has them for good. */
  pending: number;
  /** The file doesn't show which way money went, so someone should check. */
  unsure: boolean;
  /**
   * Which sign money out was taken to have in the file's one amount column. Null when the file says
   * it by itself: a column each way, or "Debit" beside the amount.
   */
  out: "negative" | "positive" | null;
}

export interface StatementOptions {
  /** The account's type, as the sync stores it: a card's file often has purchases positive. */
  accountType: string;
  /** Where the owner lives: "03/04/2026" is March in the US and April elsewhere. */
  country: string;
  /** Turns money in and out around. */
  swap?: boolean;
  /** Which sign money out has in the file, from someone who looked at it. */
  out?: "negative" | "positive" | undefined;
}

/** What went wrong, in words for the owner. */
export class StatementError extends Error {}
/** No column could be told to be the date or the amount. */
export class UnknownColumns extends StatementError {}

export const MAX_ROWS = 20_000;

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const POSTED =
  /^(date posted|posted( date| on)?|post(ing)? date|clearing date|completed date|booking date)$/;
const HAPPENED =
  /^((transaction|trans|purchase|authori[sz]ed|started|effective|value) date|date of transaction)$/;
const ANY_DATE = /^(date|date time|datetime)$/;
const AMOUNT = /^((transaction|billing|net|original) )?amount( [a-z]{3})?$/;
const OUT =
  /^(debits?|debit amount|amount debit|withdrawals?( amount| debits?)?|money out|paid out|payments out|charges?)$/;
const IN =
  /^(credits?|credit amount|amount credit|deposits?( amount| credits?)?|money in|paid in|payments in)$/;
const TEXT = [
  /^(transaction )?description$/,
  /^(payee|merchant|merchant name|counterparty)$/,
  /^name$/,
  /^(details|transaction details|narrative|transaction)$/,
  /^(reference|memo)$/,
  /description|payee|merchant|details/,
];
const CATEGORY = /^((transaction|spending|expense) )?category$/;
const KIND = /^((transaction )?type|debit credit|credit debit( indicator)?|dr cr|cr dr)$/;
const BALANCE = /^((running|account|available|ledger|current) )?(balance|bal)( amount)?$/;
const STATUS = /^((transaction )?status|state)$/;

interface Columns {
  posted: number;
  happened: number;
  amount: number;
  out: number;
  in: number;
  text: number;
  category: number;
  kind: number;
  balance: number;
  status: number;
}

function columnsOf(header: string[]): Columns | null {
  const names = header.map(norm);
  const find = (re: RegExp) => names.findIndex((n) => re.test(n));
  let posted = find(POSTED);
  const plain = find(ANY_DATE);
  let happened = find(HAPPENED);
  if (posted < 0 && plain >= 0) posted = plain;
  else if (happened < 0 && plain >= 0) happened = plain;
  if (posted < 0) {
    posted = happened;
    happened = -1;
  }
  const c: Columns = {
    posted,
    happened,
    amount: find(AMOUNT),
    out: find(OUT),
    in: find(IN),
    text: TEXT.reduce((found, re) => (found >= 0 ? found : find(re)), -1),
    category: find(CATEGORY),
    kind: find(KIND),
    balance: find(BALANCE),
    status: find(STATUS),
  };
  if (c.posted < 0 || (c.amount < 0 && c.out < 0 && c.in < 0)) return null;
  // Two amount columns say which way money went, so together they win over a single signed one.
  if (c.amount >= 0 && (c.out < 0 || c.in < 0)) c.out = c.in = -1;
  return c;
}

const filled = (r: string[]) => r.filter((x) => x.trim()).length;

/** The separator the file's lines agree on. */
function separatorOf(text: string): string {
  const lines = text.split(/\r?\n/).filter(Boolean).slice(0, 20);
  const best = [",", ";", "\t", "|"]
    .map((sep) => ({ sep, n: lines.filter((l) => l.split(sep).length > 2).length }))
    .sort((a, b) => b.n - a.n)[0];
  return best && best.n > 0 ? best.sep : ",";
}

/** "1.234,56" → "1234.56": the last separator is the decimal one. */
function decimalPoint(raw: string): string {
  const s = raw.trim();
  return /,\d{1,2}\)?-?$/.test(s) ? s.replace(/[.\s\u00a0']/g, "").replace(",", ".") : s;
}

function amountOf(raw: string, comma: boolean): string {
  // A currency sign or code around the number, a minus after it, and a typographic minus.
  const s = (comma ? decimalPoint(raw) : raw)
    .replace(/[\u2212\u2013]/g, "-")
    .replace(/[€£¥\u00a0]|\b[A-Z]{3}\b/g, "")
    .trim();
  return parseAmount(/^[^-].*-$/.test(s) ? `-${s.slice(0, -1)}` : s);
}

const readable = (read: () => unknown) => {
  try {
    read();
    return true;
  } catch {
    return false;
  }
};

/** A file with no header (Wells Fargo's): the columns are told by what is in them. */
function guessColumns(rows: string[][]): Columns | null {
  const some = rows.slice(0, 50);
  const width = Math.max(0, ...some.map((r) => r.length));
  const share = (i: number, test: (s: string) => boolean) =>
    some.filter((r) => test(r[i] ?? "")).length / Math.max(1, some.length);
  const cols = [...Array(width).keys()];
  const posted = cols.find((i) => share(i, (s) => readable(() => parseDate(s, "either"))) > 0.9);
  const amount = cols.find(
    (i) => i !== posted && share(i, (s) => /\d[.,]\d{2}\)?$/.test(s.trim())) > 0.9,
  );
  if (posted === undefined || amount === undefined) return null;
  const length = (i: number) => some.reduce((n, r) => n + (r[i] ?? "").length, 0);
  const text = cols
    .filter((i) => i !== posted && i !== amount)
    .sort((a, b) => length(b) - length(a))[0];
  const none = { happened: -1, out: -1, in: -1, category: -1, kind: -1, balance: -1, status: -1 };
  return { ...none, posted, amount, text: text ?? -1 };
}

/** A card's own bill being paid. A shop's "autopay" or "bill payment" is a purchase, so not here. */
const PAID =
  /\bthank\s+you\b|\bpayment\s+received\b|\bach\s+deposit\s+internet\s+transfer\b|^(ba\s+)?(autopay|automatic|online|mobile|internet|electronic|directpay)\b.*\b(payment|pymt|pmt)\b/i;

/**
 * Whether a single amount column has money out as negative. A bank account's always does. A card's
 * depends on the bank: payments go the other way from purchases, and purchases outnumber them.
 */
function outIsNegative(
  rows: Pick<StatementRow, "amount" | "description" | "category" | "kind">[],
  accountType: string,
): { negative: boolean; unsure: boolean } {
  const minus = rows.filter((r) => r.amount.startsWith("-")).length;
  const plus = rows.length - minus;
  if (accountType !== "credit") return { negative: true, unsure: minus === 0 && rows.length > 0 };
  /** Whether `some` all have one sign, and which. */
  const sign = (some: typeof rows) => {
    const n = some.filter((r) => r.amount.startsWith("-")).length;
    return some.length && (n === 0 || n === some.length) ? n > 0 : null;
  };
  // The bank's own word for a row settles it: a sale, or a payment, which goes the other way.
  const said = (re: RegExp) =>
    rows.filter((r) => re.test(r.kind ?? "") || re.test(r.category ?? ""));
  const sales = sign(rows.filter((r) => /^(sale|purchase)s?$/i.test(r.kind ?? "")));
  if (sales !== null) return { negative: sales, unsure: false };
  const bills = sign(said(/^payments?\b/i));
  if (bills !== null && minus && plus) return { negative: !bills, unsure: false };
  // Then what the descriptions say. When most rows go the other way, the owner has a look.
  const paid = sign(rows.filter((r) => PAID.test(r.description)));
  if (paid !== null && minus && plus) {
    return { negative: !paid, unsure: paid ? minus > plus : plus > minus };
  }
  // A payment going the way most rows do means that way may be the payments', not the purchases'.
  const odd = sign(rows.filter((r) => /\bpayment\b/i.test(r.description)));
  // A few rows, or nearly as many refunds as purchases, say little by their number.
  const weak =
    Math.min(minus, plus) > 0 && (rows.length < 10 || Math.min(minus, plus) * 3 > rows.length);
  return {
    negative: minus > plus,
    unsure: weak || (!!minus && !!plus && odd !== null && odd === minus > plus),
  };
}

/**
 * The rows with the newest last. Dates say which end that is; when a file is all one day, its
 * running balances do: each is the one before it, less what went out.
 */
function newestLast<R extends StatementRow & { balance: string }>(
  rows: R[],
  read: (raw: string) => Big | null,
): R[] {
  const first = rows[0]?.date ?? "";
  const last = rows.at(-1)?.date ?? "";
  const turned = [...rows].reverse();
  if (first !== last) return first > last ? turned : rows;
  const fits = (list: R[]) =>
    list.filter((r, i) => {
      const before = i > 0 ? read(list[i - 1]?.balance ?? "") : null;
      const after = read(r.balance);
      return !!before && !!after && before.minus(r.amount).eq(after);
    }).length;
  return fits(turned) > fits(rows) ? turned : rows;
}

/** Reads a bank's file, or throws a StatementError that says what to do about it. */
export function readStatement(text: string, opts: StatementOptions): Statement {
  if (["%PDF", "PK\u0003\u0004"].some((s) => text.startsWith(s)) || text.includes("\u0000")) {
    throw new StatementError("That isn't a CSV file. Download your transactions as CSV.");
  }
  let all: string[][];
  try {
    all = parseCsv(text, separatorOf(text));
  } catch {
    throw new StatementError("That file couldn't be read as CSV. Download it again as CSV.");
  }
  // Some banks put the account and a summary above the transactions, so look past the first line.
  let at = all.slice(0, 40).findIndex((r) => filled(r) > 2 && columnsOf(r));
  let c = at >= 0 ? columnsOf(all[at] as string[]) : null;
  if (!c) {
    at = -1;
    c = guessColumns(all);
  }
  if (!c) {
    throw new UnknownColumns(
      "No date and amount columns found. Pick the CSV your bank offers for transactions.",
    );
  }
  const body = all.slice(at + 1);
  if (body.length > MAX_ROWS) {
    throw new StatementError(
      `That file has over ${MAX_ROWS.toLocaleString("en-US")} rows. Download a shorter period.`,
    );
  }
  const cell = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim() : "");
  const isPending = (r: string[]) =>
    /\bpending\b/i.test(cell(r, c.status)) || /^pending$/i.test(cell(r, c.posted));
  const dates = body.flatMap((r) => [cell(r, c.posted), cell(r, c.happened)]).filter(Boolean);
  // A day over 12 settles which number is the month; otherwise where the owner lives does.
  const slashed = dates.flatMap((d) => {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}\b/.exec(d);
    return m ? [[Number(m[1]), Number(m[2])] as const] : [];
  });
  const order = slashed.some(([a]) => a > 12)
    ? "dmy"
    : slashed.some(([, b]) => b > 12) || ["US", "CA"].includes(opts.country)
      ? "mdy"
      : "dmy";
  const single = c.out < 0 && c.in < 0;
  const money = (single ? [c.amount] : [c.out, c.in]).filter((i) => i >= 0);
  const figures = body.flatMap((r) => money.map((i) => cell(r, i))).filter(Boolean);
  const comma =
    figures.some((f) => /,\d{1,2}\)?-?$/.test(f)) &&
    !figures.some((f) => /\.\d{1,2}\)?-?$/.test(f));

  // A column each way goes that way whether its bank writes minuses or not. A few with the other
  // sign than the rest are money back, written among the purchases.
  const usual = (i: number) => {
    const signs = body.flatMap((r) => {
      const s = cell(r, i);
      if (!s || isPending(r) || !(cell(r, c.posted) || cell(r, c.happened))) return [];
      if (!readable(() => amountOf(s, comma))) return [];
      const a = new Big(amountOf(s, comma));
      return a.eq(0) ? [] : [a.s];
    });
    const minus = signs.filter((x) => x < 0).length;
    const fewer = Math.min(minus, signs.length - minus);
    if (fewer && fewer * 3 >= signs.length) {
      throw new StatementError(
        "Some amounts in one column have a minus and some don't, too evenly to tell which are " +
          "money back. Write the rows out with the columns date, description, money_out and money_in.",
      );
    }
    return minus * 2 > signs.length ? -1 : 1;
  };
  // Rows an agent writes itself have no minuses, so one there is a mistake: ask, don't guess.
  const names = at >= 0 ? (all[at] as string[]).map((n) => n.trim().toLowerCase()) : [];
  const own = names.includes("money_out") && names.includes("money_in");
  const [outSign, inSign] = single || own ? [1, 1] : [usual(c.out), usual(c.in)];

  let pending = 0;
  const read: (StatementRow & { balance: string })[] = [];
  body.forEach((r, i) => {
    const line = at + i + 2;
    const given = cell(r, c.posted) || cell(r, c.happened);
    const figure = money.map((m) => cell(r, m)).find(Boolean);
    if (isPending(r)) {
      pending++;
      return;
    }
    // A balance line, a total or a note at the end: not a transaction.
    if (!given || !figure) return;
    try {
      const date = parseDate(given, order);
      const happened = cell(r, c.happened);
      let amount: string;
      if (single) amount = amountOf(cell(r, c.amount), comma);
      else {
        const size = (s: string, sign: number) => {
          const a = new Big(amountOf(s || "0", comma)).times(sign);
          if (own && a.lt(0)) throw new Error("no minus in money_out or money_in");
          return a;
        };
        amount = size(cell(r, c.out), outSign)
          .minus(size(cell(r, c.in), inSign))
          .toFixed();
      }
      read.push({
        date,
        authorized: happened && happened !== given ? parseDate(happened, order) : null,
        amount,
        // As the bank wrote it, spaces and all: an earlier import of the same row has to match.
        description: cell(r, c.text).slice(0, 500),
        category: cell(r, c.category),
        kind: cell(r, c.kind),
        balance: cell(r, c.balance),
      });
    } catch (err) {
      throw new StatementError(
        `Line ${line} couldn't be read (${(err as Error).message}). Nothing was saved.`,
      );
    }
  });
  if (!read.length) throw new StatementError("There are no posted transactions in that file.");

  let unsure = false;
  let out: Statement["out"] = null;
  if (single) {
    // "Debit" or "Credit" beside amounts with no sign says which way the money went.
    const word = (r: StatementRow) => /^(debit|dr|credit|cr)\b/i.exec(r.kind ?? "")?.[1]?.[0];
    const signed = read.some((r) => r.amount.startsWith("-"));
    if (!signed && read.every(word)) {
      for (const r of read) if (word(r)?.toLowerCase() === "c") r.amount = negate(r.amount);
    } else {
      const sign = opts.out
        ? { negative: opts.out === "negative", unsure: false }
        : outIsNegative(read, opts.accountType);
      unsure = sign.unsure;
      out = sign.negative ? "negative" : "positive";
      if (sign.negative) for (const r of read) r.amount = negate(r.amount);
    }
  }
  if (opts.swap) for (const r of read) r.amount = negate(r.amount);

  let balance: Statement["balance"] = null;
  if (opts.accountType === "depository" && c.balance >= 0) {
    const order = newestLast(read, (raw) =>
      raw && readable(() => amountOf(raw, comma)) ? new Big(amountOf(raw, comma)) : null,
    );
    const last = order.reduce((a, b) => (b.balance && b.date >= a.date ? b : a));
    if (last.balance && readable(() => amountOf(last.balance, comma))) {
      balance = { amount: amountOf(last.balance, comma), on: last.date };
    }
  }
  return {
    rows: read.map(({ balance: _, category, kind, ...r }) => ({
      ...r,
      ...(category ? { category } : {}),
      ...(kind ? { kind } : {}),
    })),
    balance,
    pending,
    unsure,
    out,
  };
}
