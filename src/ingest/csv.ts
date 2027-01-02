import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { account, auditEvent, balanceSnapshot, item, transaction } from "../db/schema.js";
import { addDays } from "../policy/balances.js";
import { fileCategory } from "./bankCategories.js";
import { negate, parseAmount, parseCsv, parseDate } from "./csvText.js";
import type { Statement, StatementRow } from "./statement.js";

export { negate, parseAmount, parseCsv, parseDate } from "./csvText.js";

// Transactions from a bank's file (decision 0048). They go into an account the owner added
// themselves, or into a linked one whose bank shares only its last few months. A linked account
// keeps what its link shows: a file adds the days before it, matched against the link so nothing
// counts twice, and when the link later sends one of those itself, the file's copy steps aside.

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * How many days apart the same transaction can be dated in a bank's file and through its link:
 * one may use the day it happened and the other the day it posted, over a long weekend.
 */
export const SAME_TXN_DAYS = 5;

const daysApart = (a: string, b: string) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/** One form per amount ("4.5", "4.50" and "4.5000"), to match a file's with the database's. */
const plainAmount = (s: string) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s) || "0";

interface Linked {
  date: string;
  authorizedDate: string | null;
  amount: string;
}

export interface ImportPlan {
  /** Rows to save. */
  add: (StatementRow & { fingerprint: string })[];
  /** Rows the account has already, from an earlier file or its link. */
  already: number;
  /** Rows from days a linked account covers that its link doesn't show. Left out unless asked. */
  unmatched: StatementRow[];
  /** Rows like one from another file (day and amount) in other words. Left out unless asked. */
  alike: StatementRow[];
  /** Rows an earlier file brought the other way round. Left out unless asked. */
  turned: StatementRow[];
  /** The first day the account's link covers; null for an account with no link. */
  linked_from: string | null;
}

/** Each row's fingerprint. Two equal rows (two same-day coffees) differ by their place in the file. */
function fingerprints(
  accountId: string,
  rows: StatementRow[],
  dayOf: (r: StatementRow) => string,
  amountOf: (r: StatementRow) => string = (r) => r.amount,
): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const key = `${accountId}|${dayOf(r)}|${amountOf(r)}|${r.description}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return createHash("sha256").update(`${key}|${n}`).digest("hex");
  });
}

/** Between any day one has and any the other has. */
const closestDays = (r: StatementRow, t: Linked) =>
  Math.min(
    ...[r.date, r.authorized].flatMap((a) =>
      a ? [t.date, t.authorizedDate].flatMap((b) => (b ? [daysApart(a, b)] : [])) : [],
    ),
  );

/**
 * For two files: when both say the day it happened and the day it posted, both have to agree, or a
 * daily fare would be taken for the one that posted the day it happened.
 */
const sameDays = (r: StatementRow, t: Linked) =>
  r.authorized && t.authorizedDate
    ? Math.max(daysApart(r.date, t.date), daysApart(r.authorized, t.authorizedDate))
    : closestDays(r, t);

/** Pairs each file row with a transaction of the same amount, closest day first. */
function matchLinked(
  rows: StatementRow[],
  linked: Linked[],
  apart: (r: StatementRow, t: Linked) => number = closestDays,
  within: number = SAME_TXN_DAYS,
): Set<number> {
  const byAmount = new Map<string, number[]>();
  linked.forEach((t, i) => {
    const key = plainAmount(t.amount);
    byAmount.set(key, [...(byAmount.get(key) ?? []), i]);
  });
  const pairs: { row: number; txn: number; off: number }[] = [];
  rows.forEach((r, row) => {
    for (const txn of byAmount.get(plainAmount(r.amount)) ?? []) {
      const off = apart(r, linked[txn] as Linked);
      if (off <= within) pairs.push({ row, txn, off });
    }
  });
  pairs.sort((a, b) => a.off - b.off || a.row - b.row);
  const rowsUsed = new Set<number>();
  const txnsUsed = new Set<number>();
  for (const p of pairs) {
    if (rowsUsed.has(p.row) || txnsUsed.has(p.txn)) continue;
    rowsUsed.add(p.row);
    txnsUsed.add(p.txn);
  }
  return rowsUsed;
}

/** For the command line: most of a file is there already with every sign turned. */
export const TURNED =
  "these are there already with money in and out the other way round. Have your agent take that " +
  "import back first";

/** What importing `rows` into an account would add, without saving anything. */
export async function planImport(
  db: Db | Tx,
  accountId: string,
  rows: StatementRow[],
  /** `doubtful`: also add the rows that may be there already, in other words. */
  opts: { doubtful?: boolean } = {},
): Promise<ImportPlan> {
  const linked = await db
    .select({
      date: transaction.date,
      authorizedDate: transaction.authorizedDate,
      amount: transaction.amount,
    })
    .from(transaction)
    .where(
      and(
        eq(transaction.accountId, accountId),
        isNotNull(transaction.plaidTransactionId),
        isNull(transaction.removedAt),
      ),
    );
  const linkedFrom = linked.reduce<string | null>(
    (first, t) => (first === null || t.date < first ? t.date : first),
    null,
  );
  const main = fingerprints(accountId, rows, (r) => r.date);
  // An earlier import may have dated the same rows by the day they happened.
  const other = fingerprints(accountId, rows, (r) => r.authorized ?? r.date);
  const turned = fingerprints(
    accountId,
    rows,
    (r) => r.date,
    (r) => negate(r.amount),
  );
  const wanted = [...new Set([...main, ...other, ...turned])];
  /** Fingerprints there already, each with the day it happened when that was saved too. */
  const stored = new Map<string, string | null>();
  for (let i = 0; i < wanted.length; i += 5000) {
    const found = await db
      .select({ f: transaction.csvFingerprint, happened: transaction.authorizedDate })
      .from(transaction)
      .where(inArray(transaction.csvFingerprint, wanted.slice(i, i + 5000)));
    for (const { f, happened } of found) if (f) stored.set(f, happened);
  }
  const matched = matchLinked(rows, linked);
  const known = (i: number) =>
    stored.has(main[i] as string) || stored.get(other[i] as string) === null;
  // A statement typed from a PDF and the bank's own CSV name the same purchase differently, so a
  // row also counts as there when another file has its day and amount.
  const mine = new Set([...main, ...other]);
  const fromFiles = await db
    .select({
      f: transaction.csvFingerprint,
      date: transaction.date,
      authorizedDate: transaction.authorizedDate,
      amount: transaction.amount,
    })
    .from(transaction)
    .where(
      and(
        eq(transaction.accountId, accountId),
        isNotNull(transaction.csvFingerprint),
        isNull(transaction.removedAt),
      ),
    );
  const fresh = rows.flatMap((r, i) => (matched.has(i) || known(i) ? [] : [{ r, i }]));
  const twins = matchLinked(
    fresh.map((x) => x.r),
    fromFiles.filter((t) => !mine.has(t.f ?? "")),
    sameDays,
    0,
  );
  const alike = new Set([...twins].map((n) => fresh[n]?.i));
  // A refund and its purchase in one file are each other's opposite, and both are real.
  const isTurned = (i: number) => stored.has(turned[i] as string) && !mine.has(turned[i] as string);
  const plan: ImportPlan = {
    add: [],
    already: 0,
    unmatched: [],
    alike: [],
    turned: [],
    linked_from: linkedFrom,
  };
  rows.forEach((r, i) => {
    const fingerprint = main[i] as string;
    if (matched.has(i) || known(i)) {
      plan.already++;
    } else if (isTurned(i) && !opts.doubtful) {
      plan.turned.push(r);
    } else if (alike.has(i) && !opts.doubtful) {
      plan.alike.push(r);
    } else if (linkedFrom !== null && r.date >= linkedFrom && !opts.doubtful) {
      plan.unmatched.push(r);
    } else {
      plan.add.push({ ...r, fingerprint });
    }
  });
  return plan;
}

/** Saves what `planImport` says to add. Returns how many rows were new. */
export async function saveImport(
  tx: Tx,
  a: { id: string; userId: string; type: string; currency: string | null },
  plan: ImportPlan,
  /** Marks the rows as one import, which can be taken back. */
  importId: string | null = null,
): Promise<number> {
  const values = plan.add.map((r) => {
    const category = fileCategory({
      description: r.description,
      category: r.category,
      kind: r.kind,
      out: !r.amount.startsWith("-"),
      accountType: a.type,
    });
    return {
      userId: a.userId,
      accountId: a.id,
      csvFingerprint: r.fingerprint,
      importId,
      date: r.date,
      authorizedDate: r.authorized,
      amount: r.amount,
      currency: a.currency,
      name: r.description,
      categoryPrimary: category?.primary ?? null,
      categoryDetailed: category?.detailed ?? null,
      pending: false,
    };
  });
  let inserted = 0;
  for (let i = 0; i < values.length; i += 500) {
    const rows = await tx
      .insert(transaction)
      .values(values.slice(i, i + 500))
      .onConflictDoNothing({ target: transaction.csvFingerprint })
      .returning({ id: transaction.id });
    inserted += rows.length;
  }
  return inserted;
}

/** An account's balance as of a day: now for today, so a later sync or entry that day wins. */
export function balanceTime(on: string, now: Date): Date {
  const today = now.toISOString().slice(0, 10);
  return on >= today ? now : new Date(`${on}T12:00:00Z`);
}

export async function saveBalance(
  tx: Tx,
  a: { id: string; userId: string; currency: string | null },
  amount: string,
  on: string,
  now: Date,
  importId: string | null = null,
) {
  const values = {
    userId: a.userId,
    accountId: a.id,
    current: amount,
    currency: a.currency,
    asOf: balanceTime(on, now),
    importId,
  };
  await tx
    .insert(balanceSnapshot)
    .values(values)
    .onConflictDoUpdate({
      target: [balanceSnapshot.accountId, balanceSnapshot.asOf],
      set: { current: amount, currency: a.currency, importId },
    });
}

/**
 * Sets how recent an added institution's data is: its newest balance or transaction, not the
 * moment a file was read, so months-old data never looks freshly synced.
 */
export async function touchAdded(tx: Tx, itemId: string, now: Date) {
  await tx.execute(sql`update item set last_synced_at = least(${now.toISOString()}::timestamptz, coalesce(greatest(
      (select max(b.as_of) from balance_snapshot b join account a on a.id = b.account_id
        where a.item_id = ${itemId}),
      (select max(t.date) + interval '12 hours' from transaction t
        join account a on a.id = t.account_id
        where a.item_id = ${itemId} and t.removed_at is null)), ${now.toISOString()}::timestamptz))
    where id = ${itemId}`);
}

/**
 * Takes out a file's copy of each transaction a link just sent (its bank shared more history, or
 * it posted after the file was made). One for one, closest day first; the row stays, marked
 * removed, so the same file can't bring it back.
 */
export async function yieldToLink(
  tx: Tx,
  added: { accountId: string; date: string; authorizedDate: string | null; amount: string }[],
  at: Date,
): Promise<number> {
  const accounts = [...new Set(added.map((t) => t.accountId))];
  if (!accounts.length) return 0;
  const first = added.reduce((d, t) => (t.date < d ? t.date : d), added[0]?.date ?? "");
  const files = await tx
    .select({
      id: transaction.id,
      accountId: transaction.accountId,
      date: transaction.date,
      authorized: transaction.authorizedDate,
      amount: transaction.amount,
    })
    .from(transaction)
    .where(
      and(
        inArray(transaction.accountId, accounts),
        isNotNull(transaction.csvFingerprint),
        isNull(transaction.removedAt),
        sql`${transaction.date} >= ${addDays(first, -2 * SAME_TXN_DAYS)}`,
      ),
    );
  if (!files.length) return 0;
  const gone: string[] = [];
  for (const accountId of accounts) {
    const rows = files.filter((f) => f.accountId === accountId);
    const matched = matchLinked(
      rows.map((f) => ({ ...f, description: "" })),
      added.filter((t) => t.accountId === accountId),
    );
    for (const i of matched) gone.push((rows[i] as { id: string }).id);
  }
  if (gone.length) {
    await tx
      .update(transaction)
      .set({ removedAt: at, updatedAt: at })
      .where(inArray(transaction.id, gone));
  }
  return gone.length;
}

// The command line's import ------------------------------------------------------------------

export interface CsvImportOptions {
  /** Whose data this is. */
  userId: string;
  institution: string;
  account: string;
  type: string;
  subtype?: string;
  currency: string;
  columns: { date: string; amount: string; description: string };
  /**
   * Tidysum stores amounts as positive = money out (Plaid's convention). Set this for exports
   * where purchases are negative, which is most bank CSVs.
   */
  flipSign: boolean;
  /** Current balance to snapshot, if the export doesn't carry one. */
  balance?: string;
  /** The day that balance is from. Left out, it's the day of the file's newest transaction. */
  balanceOn?: string;
}

export interface CsvImportResult {
  itemId: string;
  accountId: string;
  inserted: number;
  skipped: number;
  /** Not added, but not surely there already either: in other words, or the other way round. */
  left_out: number;
  /** The day the balance was saved for, when there was one. */
  balanceOn?: string;
}

/** Reads a file by the column names the caller gives. */
export function readNamedColumns(
  text: string,
  columns: CsvImportOptions["columns"],
  flipSign: boolean,
): StatementRow[] {
  const [header, ...rows] = parseCsv(text);
  if (!header) throw new Error("empty CSV");
  const col = (name: string) => {
    const i = header.findIndex((h) => h.trim().toLowerCase() === name.trim().toLowerCase());
    if (i < 0) throw new Error(`column "${name}" not found; columns are: ${header.join(", ")}`);
    return i;
  };
  const [dateCol, amountCol, descCol] = [
    col(columns.date),
    col(columns.amount),
    col(columns.description),
  ];
  return rows.map((r, i) => {
    try {
      const amount = parseAmount(r[amountCol] ?? "");
      return {
        date: parseDate(r[dateCol] ?? ""),
        authorized: null,
        amount: flipSign ? negate(amount) : amount,
        description: (r[descCol] ?? "").trim(),
      };
    } catch (err) {
      throw new Error(`line ${i + 2}: ${(err as Error).message}`);
    }
  });
}

/** The newest day in a file's rows. */
export const newestDay = (rows: Pick<StatementRow, "date">[]) =>
  rows.reduce<string | null>((d, r) => (d === null || r.date > d ? r.date : d), null);

/** Finds or makes the institution the owner added by hand, by name. */
export async function addedItem(tx: Tx, userId: string, institution: string): Promise<string> {
  const [found] = await tx
    .select({ id: item.id })
    .from(item)
    .where(
      and(
        eq(item.userId, userId),
        eq(item.source, "csv"),
        sql`lower(${item.institutionName}) = lower(${institution})`,
      ),
    );
  if (found) return found.id;
  // Only these columns: an agent writing an account down may set no others.
  const { rows } = await tx.execute<{ id: string }>(
    sql`insert into item (user_id, source, institution_name)
      values (${userId}, 'csv', ${institution}) returning id`,
  );
  if (!rows[0]) throw new Error("item insert returned no row");
  return rows[0].id;
}

/**
 * Imports a file into the account of that name the owner added, making it if it's new. `rows` is
 * what the file was read as; without it, the columns named in `opts` are read.
 */
export async function importCsv(
  db: Db,
  text: string,
  opts: CsvImportOptions,
  now: Date = new Date(),
  statement?: Pick<Statement, "rows" | "balance">,
): Promise<CsvImportResult> {
  const rows = statement?.rows ?? readNamedColumns(text, opts.columns, opts.flipSign);
  const balance = opts.balance !== undefined ? parseAmount(opts.balance) : null;
  const today = now.toISOString().slice(0, 10);
  // A balance with no day given goes with the file: one from June is not today's.
  const given = opts.balanceOn ? parseDate(opts.balanceOn) : null;
  if (given && given > today) throw new Error("the balance's date is in the future");
  return db.transaction(async (tx) => {
    const itemId = await addedItem(tx, opts.userId, opts.institution);
    let [acc] = await tx
      .select()
      .from(account)
      .where(and(eq(account.itemId, itemId), eq(account.name, opts.account)));
    if (!acc) {
      [acc] = await tx
        .insert(account)
        .values({
          userId: opts.userId,
          itemId,
          name: opts.account,
          type: opts.type,
          subtype: opts.subtype ?? null,
          currency: opts.currency,
        })
        .returning();
    }
    if (!acc) throw new Error("account insert returned no row");
    const plan = await planImport(tx, acc.id, rows);
    if (plan.turned.length * 2 > rows.length) throw new Error(TURNED);
    const leftOut = plan.unmatched.length + plan.alike.length + plan.turned.length;
    const importId = randomUUID();
    const inserted = await saveImport(tx, { ...acc, currency: opts.currency }, plan, importId);
    const own = statement?.balance ?? null;
    if (inserted || (own && balance === null)) {
      await tx.insert(auditEvent).values({
        userId: opts.userId,
        actor: "admin",
        event: "account.imported",
        data: {
          account_id: acc.id,
          name: acc.name,
          institution: opts.institution,
          import_id: importId,
          transactions: inserted,
        },
      });
    }
    const save =
      balance !== null
        ? { amount: balance, on: given ?? newestDay(rows) ?? today }
        : own && { amount: own.amount, on: own.on };
    if (save) {
      const from = balance === null ? importId : null;
      await saveBalance(tx, { ...acc, currency: opts.currency }, save.amount, save.on, now, from);
    }
    await touchAdded(tx, itemId, now);
    return {
      itemId,
      accountId: acc.id,
      inserted,
      skipped: rows.length - inserted - leftOut,
      left_out: leftOut,
      ...(save ? { balanceOn: save.on } : {}),
    };
  });
}
