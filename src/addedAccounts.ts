import { randomUUID } from "node:crypto";
import Big from "big.js";
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import {
  account,
  auditEvent,
  balanceSnapshot,
  item,
  liability,
  manualHolding,
  proposal,
  proposalAction,
  transaction,
} from "./db/schema.js";
import {
  addedItem,
  newestDay,
  planImport,
  saveBalance,
  saveImport,
  touchAdded,
} from "./ingest/csv.js";
import {
  readStatement,
  type Statement,
  StatementError,
  UnknownColumns,
} from "./ingest/statement.js";
import { addDays } from "./policy/balances.js";
import { type SecurityCatalog, targetDateMix } from "./portfolio/securityCatalog.js";
import type { CountryCode } from "./region.js";

// Accounts no link reaches (decision 0048): a small bank, a loan, a 401(k), a house. The owner tells
// their agent, which writes them down (decision 0051). They live in the same tables as linked
// ones, under an item with no login (source `csv`), so every page counts them the same way. A kind,
// a balance and the day it's from are enough; then, if they have them, a loan's terms or what an
// investment account holds. A bank's file of transactions goes into any bank account or card,
// linked ones included.

export class AddedAccountError extends Error {}
/** A file whose columns couldn't be told. */
export class NoColumns extends AddedAccountError {}

interface Kind {
  id: string;
  label: string;
  type: "depository" | "credit" | "loan" | "investment" | "other";
  subtype: string;
  /** For loans and cards: what a liability of this kind is. */
  liability?: "credit" | "mortgage" | "student" | "loan";
  /** What the account is called when the owner doesn't say; its label otherwise. */
  name?: string;
  /** Where it's listed when nobody says where it is. Without this, they have to say. */
  nowhere?: string;
  /** Its label says too little, so it needs a name. */
  needs_name?: boolean;
  /** What counts as its balance, where that isn't plain. */
  hint?: string;
  /** Whether saying what it holds puts it in the investment mix. */
  holds?: boolean;
  /** Where it's a thing. */
  countries?: readonly CountryCode[];
}

type Extra = Partial<Kind>;
const OTHER_ASSETS = "Other assets";
const bank = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  type: "depository",
  subtype,
  ...more,
});
const invest = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  type: "investment",
  subtype,
  holds: true,
  ...more,
});
const debt = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  type: "loan",
  subtype,
  liability: "loan",
  ...more,
});
const own = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  type: "other",
  subtype,
  nowhere: OTHER_ASSETS,
  ...more,
});
const US = { countries: ["US"] } as const;

/** What the owner can add. Types and subtypes are Plaid's, so every check knows them. */
export const ACCOUNT_KINDS: readonly Kind[] = [
  bank("checking", "Checking", "checking"),
  bank("savings", "Savings", "savings"),
  bank("money_market", "Money market", "money market"),
  bank("cd", "CD or term deposit", "cd", { name: "CD" }),
  bank("credit_card", "Credit card", "credit card", { type: "credit", liability: "credit" }),
  bank("wallet", "Cash, PayPal or a prepaid card", "paypal", {
    name: "Cash",
    nowhere: "Cash",
  }),
  invest("401k", "401(k)", "401k", US),
  invest("403b", "403(b), 457(b) or TSP", "403b", { ...US, name: "Work retirement plan" }),
  invest("ira", "Traditional IRA", "ira", US),
  invest("roth_ira", "Roth IRA", "roth", US),
  invest("sep_ira", "SEP or SIMPLE IRA", "sep ira", { ...US, name: "SEP or SIMPLE IRA" }),
  invest("hsa", "HSA", "hsa", US),
  invest("529", "529 college savings", "529", US),
  invest("rrsp", "RRSP", "rrsp", { countries: ["CA"] }),
  invest("tfsa", "TFSA", "tfsa", { countries: ["CA"] }),
  invest("resp", "RESP", "resp", { countries: ["CA"] }),
  invest("isa", "Stocks and shares ISA", "isa", { countries: ["GB"], name: "ISA" }),
  invest("sipp", "SIPP", "sipp", { countries: ["GB"] }),
  invest("pension", "Pension", "pension", {
    hint: "its cash or transfer value; one that only pays monthly has no balance to add",
  }),
  invest("brokerage", "Brokerage", "brokerage"),
  invest("crypto", "Crypto", "crypto exchange", {
    holds: false,
    nowhere: "Crypto",
    hint: "what it's worth today",
  }),
  invest("annuity", "Annuity", "other annuity", {
    holds: false,
    hint: "what cashing it in would pay",
  }),
  invest("other_investment", "Another investment", "other", {
    name: "Investment",
    needs_name: true,
  }),
  debt("mortgage", "Mortgage", "mortgage", { liability: "mortgage" }),
  debt("home_equity", "Home equity loan or credit line", "home equity", {
    liability: "mortgage",
    name: "Home equity loan",
  }),
  debt("auto_loan", "Car loan", "auto"),
  debt("student_loan", "Student loan", "student", { liability: "student" }),
  debt("loan", "Anything else you owe", "loan", {
    name: "Loan",
    hint: "a personal loan, a medical bill, taxes, money borrowed from family",
  }),
  own("real_estate", "Home or other property", "real estate"),
  own("vehicle", "Car or other vehicle", "vehicle", { name: "Vehicle" }),
  own("life_insurance", "Life insurance with a cash value", "life insurance", {
    name: "Life insurance",
    hint: "its cash value today, not what it pays out",
  }),
  own("owed_to_you", "Money someone owes you", "owed to you", {
    name: "Money owed to you",
  }),
  own("business", "A business or a share of one", "business", {
    name: "Business",
    hint: "their share of it, at their best estimate",
  }),
  own("other_asset", "Something else", "other asset", { needs_name: true }),
];

/** The kinds as someone in `country` names them. */
function kindsIn(country: string): Kind[] {
  return ACCOUNT_KINDS.map((k) => ({
    ...k,
    ...(k.id === "checking" && country !== "US"
      ? { label: country === "CA" ? "Chequing" : "Current account" }
      : {}),
  }));
}

const kindOf = (a: { type: string; subtype: string | null }) =>
  ACCOUNT_KINDS.find((k) => k.type === a.type && k.subtype === a.subtype);

/** An account imported from the command line may have no subtype: its type says enough. */
const BY_TYPE: Record<string, string> = {
  depository: "checking",
  credit: "credit_card",
  loan: "loan",
  investment: "brokerage",
};
const kindOrType = (a: { type: string; subtype: string | null }) =>
  kindOf(a) ?? (ACCOUNT_KINDS.find((k) => k.id === (BY_TYPE[a.type] ?? "other_asset")) as Kind);

export interface EnteredHolding {
  /** A ticker, or the fund's name. */
  name: string;
  /** What it is, when its ticker or name doesn't say; from catalog/securities.json. */
  asset_class?: string | null | undefined;
  value: string;
}

export interface LoanTerms {
  /** Percent a year, like "6.25". For a bank account, what it pays; the rest is for debts. */
  apr?: string | null | undefined;
  minimum_payment?: string | null | undefined;
  /** A day the payment is due; it comes round monthly from there. */
  due_on?: string | null | undefined;
}

export interface StatementFile {
  text: string;
  /** Turn money in and out around from how the file was read. */
  swap?: boolean | undefined;
  /** Which sign money out has in the file, from someone who looked at it. */
  out?: "negative" | "positive" | undefined;
  /** Also save rows that may be there already in other words (ImportPreview's left_out). */
  doubtful?: boolean | undefined;
}

export interface AccountInput {
  kind: string;
  institution?: string | null | undefined;
  name?: string | null | undefined;
  /** A decimal string. For a card or a loan, what's owed. */
  balance: string;
  /** The day the balance is from. */
  as_of: string;
  terms?: LoanTerms | undefined;
  holdings?: EnteredHolding[] | undefined;
}

export interface Where {
  userId: string;
  country: string;
  currency: string;
  catalog?: SecurityCatalog | undefined;
  /** The owner's day. */
  today: string;
  now?: Date;
  /** The owner's agent, writing down what they told it: "mcp:<client>". */
  agent?: string | undefined;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const fail = (message: string): never => {
  throw new AddedAccountError(message);
};

const SIGNS: Record<string, string> = { $: "USD CAD", "€": "EUR", "£": "GBP" };

function amount(raw: string | null | undefined, what: string, currency: string): string {
  // Everything is counted in one currency, so "€500" is never taken for 500 dollars.
  const sign = /[$€£]/.exec(raw ?? "")?.[0];
  if (sign && !SIGNS[sign]?.includes(currency)) {
    fail(`${what} should be in ${currency}: everything here is counted in one currency.`);
  }
  const s = (raw ?? "").replace(/[$€£,\s]/g, "");
  if (!/^-?\d{1,13}(\.\d{1,4})?$/.test(s)) fail(`${what} should be an amount like 1,234.56.`);
  return s;
}

function dayOf(raw: string, what: string): string {
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(raw) && new Date(`${raw}T00:00:00Z`).getTime();
  if (!ok || new Date(ok).toISOString().slice(0, 10) !== raw) fail(`${what} isn't a date.`);
  return raw;
}

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** An input checked and put in the form it's stored in. */
function checked(input: AccountInput, where: Where) {
  const kind =
    kindsIn(where.country).find((k) => k.id === input.kind) ?? fail("Choose what it is.");
  if (kind.needs_name && !clean(input.name)) fail("Give it a name.");
  const name = clean(input.name) || kind.name || kind.label;
  if (name.length > 100) fail("The name is at most 100 characters.");
  const institution = clean(input.institution) || (kind.nowhere ?? "");
  if (!institution) {
    fail(kind.type === "loan" ? "Say who you owe." : "Say where it is, like the bank's name.");
  }
  if (institution.length > 100) fail("The bank's name is at most 100 characters.");
  const owes = kind.type === "credit" || kind.type === "loan";
  const balance = amount(input.balance, owes ? "What you owe" : "The balance", where.currency);
  if (balance.startsWith("-") && kind.type !== "credit" && kind.type !== "depository") {
    fail(owes ? "Enter what you owe without a minus." : "The balance can't be below zero.");
  }
  const on = dayOf(input.as_of, "The day it's from");
  // A day on from ours is still today somewhere.
  if (on > addDays(where.today, 1)) fail("The day the balance is from can't be in the future.");
  return { kind, name, institution, balance, on };
}

function checkedTerms(t: LoanTerms | undefined, where: Where) {
  if (!t) return null;
  const apr = clean(t.apr).replace(/%$/, "").trim();
  if (apr && !/^\d{1,2}(\.\d{1,4})?$/.test(apr)) {
    fail("The interest rate should be a percent like 6.25.");
  }
  const minimum = clean(t.minimum_payment)
    ? amount(t.minimum_payment, "The payment", where.currency)
    : null;
  if (minimum?.startsWith("-")) fail("The payment can't be below zero.");
  const due = clean(t.due_on) ? dayOf(clean(t.due_on), "The due date") : null;
  return { apr: apr || null, minimum, due };
}

/** What each thing an account holds is: its ticker, its class, or a target-date fund's year. */
function checkedHoldings(list: EnteredHolding[], balance: string, where: Where) {
  const { catalog } = where;
  const known = new Map(catalog?.securities.map((s) => [s.ticker, s]) ?? []);
  const rows = new Map<
    string,
    { name: string; ticker: string | null; assetClass: string | null; value: Big }
  >();
  for (const h of list) {
    const said = clean(h.name);
    if (!said || said.length > 100) fail("Give each holding a name or ticker.");
    const value = amount(h.value, said, where.currency);
    if (value.startsWith("-")) fail(`${said} can't be worth less than zero.`);
    const symbol = said.toUpperCase();
    const fund = known.get(symbol);
    // Typed as a ticker is written: its fees and price data may be known even if its mix isn't.
    const ticker = fund || (/^[A-Z][A-Z.]{0,5}$/.test(said) && said !== "CASH") ? symbol : null;
    let assetClass = h.asset_class || null;
    if (assetClass && catalog && !(assetClass in catalog.classes))
      fail("Pick what each holding is.");
    const dated = targetDateMix(catalog, said, Number(where.today.slice(0, 4)));
    // What the catalog knows is closer than one class for the whole fund.
    if (fund || dated) assetClass = null;
    else if (!assetClass) fail(`Say what ${said} is, like US stocks or bonds.`);
    const name = fund?.name ?? said;
    const same = rows.get(name);
    if (same) same.value = same.value.plus(value);
    else rows.set(name, { name, ticker, assetClass, value: new Big(value) });
  }
  const total = [...rows.values()].reduce((s, r) => s.plus(r.value), new Big(0));
  if (rows.size && !total.eq(balance)) {
    const say = (x: Big) => x.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    fail(`What it holds adds up to ${say(total)}, but the balance is ${say(new Big(balance))}.`);
  }
  return [...rows.values()];
}

/** Puts an account's holdings in place of the ones before, keeping the ids of those that stay. */
async function saveHoldings(
  tx: Tx,
  userId: string,
  accountId: string,
  rows: ReturnType<typeof checkedHoldings>,
  on: string,
  now: Date,
) {
  const names = rows.map((r) => r.name);
  const before = await tx
    .select({ id: manualHolding.id, name: manualHolding.name })
    .from(manualHolding)
    .where(eq(manualHolding.accountId, accountId));
  const gone = before.filter((b) => !names.includes(b.name)).map((b) => b.id);
  if (gone.length) await tx.delete(manualHolding).where(inArray(manualHolding.id, gone));
  for (const r of rows) {
    const set = { ticker: r.ticker, assetClass: r.assetClass, value: r.value.toFixed(), asOf: on };
    await tx
      .insert(manualHolding)
      .values({ userId, accountId, name: r.name, ...set })
      .onConflictDoUpdate({
        target: [manualHolding.userId, manualHolding.accountId, manualHolding.name],
        set: { ...set, updatedAt: now },
      });
  }
}

async function saveTerms(
  tx: Tx,
  userId: string,
  accountId: string,
  kind: NonNullable<Kind["liability"]>,
  terms: NonNullable<ReturnType<typeof checkedTerms>>,
  now: Date,
) {
  const values = {
    kind,
    aprPercentage: terms.apr,
    minimumPayment: terms.minimum,
    nextPaymentDueDate: terms.due,
    asOf: now,
  };
  await tx
    .insert(liability)
    .values({ accountId, userId, ...values })
    .onConflictDoUpdate({ target: liability.accountId, set: values });
}

/** What's given has to mean something for the kind: nothing is dropped without saying so. */
function applies(kind: Kind, terms: ReturnType<typeof checkedTerms>, holdings?: unknown[]) {
  if (holdings?.length && !kind.holds) {
    fail(`What it holds can't be saved for ${kind.label}: enter its value as the balance.`);
  }
  if ((terms?.minimum || terms?.due) && !kind.liability) {
    fail(`A payment or due date is for what you owe, not ${kind.label}.`);
  }
  if (terms?.apr && !kind.liability && kind.type !== "depository") {
    fail(`An interest rate can't be saved for ${kind.label}.`);
  }
}

const audit = (tx: Tx, where: Where, event: string, data: object) =>
  tx.insert(auditEvent).values({
    userId: where.userId,
    actor: where.agent ?? "admin",
    event,
    proposalId: null,
    data,
  });

const takesFile = (type: string) => type === "depository" || type === "credit";

function readFile(file: StatementFile, type: string, where: Where): Statement {
  if (!takesFile(type)) fail("Transactions go into bank accounts and cards.");
  try {
    return readStatement(file.text, {
      accountType: type,
      country: where.country,
      swap: !!file.swap,
      out: file.out,
    });
  } catch (err) {
    if (err instanceof UnknownColumns) throw new NoColumns(err.message);
    if (err instanceof StatementError) fail(err.message);
    throw err;
  }
}

/** Adds an account with its balance and, when given, its terms and holdings. */
export async function addAccount(
  db: Db,
  input: AccountInput,
  where: Where,
): Promise<{ account_id: string; item_id: string }> {
  const a = checked(input, where);
  const terms = checkedTerms(input.terms, where);
  applies(a.kind, terms, input.holdings);
  const holdings = a.kind.holds ? checkedHoldings(input.holdings ?? [], a.balance, where) : [];
  const now = where.now ?? new Date();
  const { userId } = where;
  return db.transaction(async (tx) => {
    const itemId = await addedItem(tx, userId, a.institution);
    await freeName(tx, itemId, a.name);
    const [made] = await tx
      .insert(account)
      .values({
        userId,
        itemId,
        name: a.name,
        type: a.kind.type,
        subtype: a.kind.subtype,
        currency: where.currency,
        apy: a.kind.type === "depository" ? (terms?.apr ?? null) : null,
      })
      .returning();
    if (!made) throw new Error("account insert returned no row");
    await saveBalance(tx, made, a.balance, a.on, now);
    if (a.kind.liability) {
      const none = { apr: null, minimum: null, due: null };
      await saveTerms(tx, userId, made.id, a.kind.liability, terms ?? none, now);
    }
    await saveHoldings(tx, userId, made.id, holdings, a.on, now);
    await touchAdded(tx, itemId, now);
    await audit(tx, where, "account.added", {
      account_id: made.id,
      name: a.name,
      institution: a.institution,
      kind: a.kind.id,
      entered: await enteredFor(tx, userId, made.id),
    });
    return { account_id: made.id, item_id: itemId };
  });
}

/** Two accounts at one place need two names, or nobody could tell them apart. */
async function freeName(tx: Tx, itemId: string, name: string, except?: string) {
  const same = await tx
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.itemId, itemId), sql`lower(${account.name}) = lower(${name})`));
  if (same.some((x) => x.id !== except)) {
    fail(`${name} is already added there. Update it, or use another name.`);
  }
}

/** One of the owner's accounts, or an error that says it isn't one. */
async function addedAccount(tx: Tx | Db, userId: string, id: string) {
  const [row] = await tx
    .select({ account, source: item.source, institution: item.institutionName })
    .from(account)
    .innerJoin(item, eq(item.id, account.itemId))
    .where(and(eq(account.id, id), eq(account.userId, userId)));
  if (!row) return fail("No such account.");
  return row;
}

export type AccountChange = Partial<Omit<AccountInput, "kind" | "institution">> & {
  /** The newest balance there was wrong, its amount or its day: this one takes its place. */
  replaces?: boolean | undefined;
};

/**
 * Updates an account the owner added. What's left out stays. A new balance without holdings moves
 * each of them with it, in proportion, so the mix stays as it was entered.
 */
export async function updateAccount(
  db: Db,
  id: string,
  change: AccountChange,
  where: Where,
): Promise<void> {
  const now = where.now ?? new Date();
  const { userId } = where;
  await db.transaction(async (tx) => {
    const { account: acc, source, institution } = await addedAccount(tx, userId, id);
    if (source !== "csv") fail("Its bank keeps this one up to date.");
    const kind = kindOrType(acc);
    const before = await enteredFor(tx, userId, id);
    const entered = await readEntered(tx, id);
    if (!entered.balance && change.balance === undefined) fail("Enter its balance.");
    const a = checked(
      {
        kind: kind.id,
        institution,
        name: change.name ?? acc.name,
        balance: change.balance ?? entered.balance ?? "0",
        as_of: change.as_of ?? entered.as_of ?? where.today,
      },
      where,
    );
    if (clean(change.name) && a.name !== acc.name) {
      await freeName(tx, acc.itemId, a.name, id);
      // Agents can't write to `account`, so functions do these two things for them.
      if (where.agent) {
        await tx.execute(sql`select tidysum_rename_added_account(${id}, ${a.name})`);
      } else {
        await tx.update(account).set({ name: a.name, updatedAt: now }).where(eq(account.id, id));
      }
    }
    const moved =
      entered.balance === null || !new Big(a.balance).eq(entered.balance) || a.on !== entered.as_of;
    if (moved) {
      let last = entered;
      if (change.replaces && last.id !== null && a.on !== last.as_of) {
        // Only the one that was wrong goes, and the history before it stays.
        await tx
          .delete(balanceSnapshot)
          .where(and(eq(balanceSnapshot.accountId, id), eq(balanceSnapshot.id, last.id)));
        last = await readEntered(tx, id);
      }
      if (last.as_of && a.on < last.as_of) {
        fail(`It already has a balance from ${last.as_of}, which is newer.`);
      }
      if (last.as_of && a.on === last.as_of) {
        // The same day's, corrected: it keeps its time.
        await tx
          .update(balanceSnapshot)
          .set({ current: a.balance, importId: null })
          .where(and(eq(balanceSnapshot.accountId, id), eq(balanceSnapshot.id, last.id ?? 0)));
      } else {
        await saveBalance(tx, acc, a.balance, a.on, now);
      }
    }
    const old = before?.terms;
    const terms = checkedTerms(
      change.terms && {
        apr: change.terms.apr === undefined ? old?.apr : change.terms.apr,
        minimum_payment:
          change.terms.minimum_payment === undefined
            ? old?.minimum_payment
            : change.terms.minimum_payment,
        due_on: change.terms.due_on === undefined ? old?.due_on : change.terms.due_on,
      },
      where,
    );
    applies(kind, terms, change.holdings);
    if (terms && acc.type === "depository") {
      if (where.agent) await tx.execute(sql`select tidysum_set_entered_rate(${id}, ${terms.apr})`);
      else await tx.update(account).set({ apy: terms.apr }).where(eq(account.id, id));
    }
    if (terms && kind.liability) await saveTerms(tx, userId, id, kind.liability, terms, now);
    if (acc.type === "investment") {
      if (change.holdings) {
        const rows = checkedHoldings(change.holdings, a.balance, where);
        await saveHoldings(tx, userId, id, rows, a.on, now);
      } else if (moved) {
        await scaleHoldings(tx, id, a.balance, a.on, now);
      }
    }
    await touchAdded(tx, acc.itemId, now);
    await audit(tx, where, "account.updated", {
      account_id: id,
      name: a.name,
      institution,
      as_of: a.on,
      ...(a.name !== acc.name ? { was_called: acc.name } : {}),
      ...changedFrom(before, await enteredFor(tx, userId, id)),
    });
  });
}

/**
 * Moves an account's holdings to add up to a new balance; the last one takes the rounding. An
 * emptied account holds nothing, so what it held goes: there'd be no proportions to come back to.
 */
async function scaleHoldings(tx: Tx, accountId: string, balance: string, on: string, now: Date) {
  const rows = await tx
    .select({ id: manualHolding.id, value: manualHolding.value })
    .from(manualHolding)
    .where(eq(manualHolding.accountId, accountId))
    .orderBy(manualHolding.value);
  const total = rows.reduce((s, r) => s.plus(r.value), new Big(0));
  if (total.lte(0) || new Big(balance).lte(0)) {
    await tx.delete(manualHolding).where(eq(manualHolding.accountId, accountId));
    return;
  }
  let left = new Big(balance);
  for (const [i, r] of rows.entries()) {
    const last = i === rows.length - 1;
    const value = last ? left : new Big(r.value).times(balance).div(total).round(2);
    left = left.minus(value);
    await tx
      .update(manualHolding)
      .set({ value: value.toFixed(), asOf: on, updatedAt: now })
      .where(eq(manualHolding.id, r.id));
  }
}

/** One transaction of a file, as an agent shows it: which way it went is a word, not a sign. */
export interface ReadRow {
  date: string;
  description: string;
  money_out?: string;
  money_in?: string;
}
const readRow = ({ date, description, amount: a }: Statement["rows"][number]): ReadRow => {
  const size = new Big(a).abs();
  const money = /\.\d{3}/.test(a) ? size.toFixed() : size.toFixed(2);
  return { date, description, ...(a.startsWith("-") ? { money_in: money } : { money_out: money }) };
};

/** What a file would add to an account, and how it was read. */
export interface ImportPreview {
  account: string;
  institution: string | null;
  /** Transactions read from the file. */
  rows: number;
  add: number;
  already: number;
  /** Rows from days a linked account covers that its link doesn't show. */
  unmatched: ReadRow[];
  /** Rows with the day and amount of one from another file, in other words. */
  alike: ReadRow[];
  /** Rows an earlier file brought with money in and out the other way round. */
  turned: ReadRow[];
  linked_from: string | null;
  pending: number;
  from: string;
  to: string;
  /** What the rows in the file add up to, each way. */
  out: string;
  in: string;
  unsure: boolean;
  /** Which sign money out was read as; null when the file says it by itself. */
  sign: Statement["out"];
  balance: Statement["balance"];
  sample: ReadRow[];
}

/** Reads a file for an account. Saves nothing. */
export async function previewImport(
  db: Db,
  id: string,
  file: StatementFile,
  where: Where,
): Promise<ImportPreview> {
  const { account: acc, institution } = await addedAccount(db, where.userId, id);
  const s = readFile(file, acc.type, where);
  const plan = await planImport(db, acc.id, s.rows, { doubtful: !!file.doubtful });
  const sum = (out: boolean) =>
    s.rows
      .filter((r) => r.amount.startsWith("-") !== out)
      .reduce((t, r) => t.plus(new Big(r.amount).abs()), new Big(0))
      .toFixed(2);
  return {
    account: acc.name,
    institution,
    rows: s.rows.length,
    add: plan.add.length,
    already: plan.already,
    unmatched: plan.unmatched.map(readRow),
    alike: plan.alike.map(readRow),
    turned: plan.turned.map(readRow),
    linked_from: plan.linked_from,
    pending: s.pending,
    from: s.rows.reduce((d, r) => (r.date < d ? r.date : d), s.rows[0]?.date ?? ""),
    to: newestDay(s.rows) ?? "",
    out: sum(true),
    in: sum(false),
    unsure: s.unsure,
    sign: s.out,
    balance: s.balance,
    sample: s.rows.slice(0, 5).map(readRow),
  };
}

export interface Imported {
  /** What takes this import back; null when it added nothing. */
  import_id: string | null;
  added: number;
  already: number;
  /** Rows left out because they may be there already. */
  left_out: number;
  /** The balance the file brought to an account nothing syncs. */
  balance: Statement["balance"];
}

/** Adds a file's transactions to any bank account or card, linked or added. */
export async function importInto(
  db: Db,
  id: string,
  file: StatementFile,
  where: Where,
): Promise<Imported> {
  const now = where.now ?? new Date();
  const importId = randomUUID();
  return db.transaction(async (tx) => {
    const { account: acc, source, institution } = await addedAccount(tx, where.userId, id);
    const s = readFile(file, acc.type, where);
    const plan = await planImport(tx, id, s.rows, { doubtful: !!file.doubtful });
    const added = await saveImport(tx, acc, plan, importId);
    // A linked account's balance comes from its bank; an added one's file may carry a newer one.
    let balance: Statement["balance"] = null;
    if (source === "csv") {
      const { as_of } = await readEntered(tx, id);
      if (s.balance && s.balance.on <= where.today && (!as_of || s.balance.on > as_of)) {
        balance = s.balance;
        await saveBalance(tx, acc, balance.amount, balance.on, now, importId);
      }
      await touchAdded(tx, acc.itemId, now);
    }
    const something = added > 0 || balance !== null;
    if (something) {
      await audit(tx, where, "account.imported", {
        account_id: id,
        name: acc.name,
        institution,
        import_id: importId,
        transactions: added,
        ...(balance ? { balance } : {}),
      });
    }
    return {
      import_id: something ? importId : null,
      added,
      already: plan.already,
      left_out: plan.unmatched.length + plan.alike.length + plan.turned.length,
      balance,
    };
  });
}

/**
 * Takes an import back: its transactions, and the balance it brought. Left without an id, that's
 * the account's latest. The same file can then be imported again.
 */
export async function undoImport(
  db: Db,
  id: string,
  importId: string | null,
  where: Where,
): Promise<{ import_id: string; removed: number; from: string | null; to: string | null }> {
  const now = where.now ?? new Date();
  return db.transaction(async (tx) => {
    const { account: acc, source, institution } = await addedAccount(tx, where.userId, id);
    const which = importId ?? (await latestImport(tx, id)) ?? fail("No import to take back there.");
    const gone = await tx
      .delete(transaction)
      .where(and(eq(transaction.accountId, id), eq(transaction.importId, which)))
      .returning({ date: transaction.date });
    let balances = 0;
    if (source === "csv") {
      const taken = await tx
        .delete(balanceSnapshot)
        .where(and(eq(balanceSnapshot.accountId, id), eq(balanceSnapshot.importId, which)))
        .returning({ id: balanceSnapshot.id });
      balances = taken.length;
      await touchAdded(tx, acc.itemId, now);
    }
    if (!gone.length && !balances) fail("That import isn't there: it may be taken back already.");
    await audit(tx, where, "account.import_undone", {
      account_id: id,
      name: acc.name,
      institution,
      import_id: which,
      transactions: gone.length,
    });
    const days = gone.map((t) => t.date).sort();
    return {
      import_id: which,
      removed: gone.length,
      from: days[0] ?? null,
      to: days.at(-1) ?? null,
    };
  });
}

/** The last import that still has something there. */
async function latestImport(tx: Tx, id: string): Promise<string | null> {
  const [last] = await tx
    .select({ id: sql<string>`${auditEvent.data}->>'import_id'` })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.event, "account.imported"),
        sql`${auditEvent.data}->>'account_id' = ${id}`,
        sql`exists (select 1 from transaction t where t.account_id = ${id}::uuid
            and t.import_id::text = ${auditEvent.data}->>'import_id'
          union all select 1 from balance_snapshot b where b.account_id = ${id}::uuid
            and b.import_id::text = ${auditEvent.data}->>'import_id')`,
      ),
    )
    .orderBy(desc(auditEvent.id))
    .limit(1);
  return last?.id ?? null;
}

/**
 * Deletes an account the owner added, and its institution when it was the last there. Findings
 * that relied on it are withdrawn on the next refresh, never counted as fixed (ledger.ts).
 */
export async function removeAccount(db: Db, id: string, where: Where): Promise<{ name: string }> {
  return db.transaction(async (tx) => {
    const { account: acc, source, institution } = await addedAccount(tx, where.userId, id);
    if (source !== "csv") {
      fail("It's linked. The owner removes its bank on the Accounts page, which ends the link.");
    }
    const [used] = await tx
      .select({ title: proposal.title })
      .from(proposalAction)
      .innerJoin(proposal, eq(proposal.id, proposalAction.proposalId))
      .where(or(eq(proposalAction.fromAccountId, id), eq(proposalAction.toAccountId, id)))
      .limit(1);
    if (used) {
      fail(
        `An action names it${used.title ? ` (${used.title})` : ""}. The owner can remove its bank on the ` +
          "Accounts page, which takes that action too.",
      );
    }
    const had = await enteredFor(tx, where.userId, id);
    await tx.delete(account).where(eq(account.id, id));
    const [left] = await tx
      .select({ id: account.id })
      .from(account)
      .where(eq(account.itemId, acc.itemId))
      .limit(1);
    if (!left) await tx.delete(item).where(eq(item.id, acc.itemId));
    await audit(tx, where, "account.removed", {
      account_id: id,
      name: acc.name,
      institution,
      kind: kindOrType(acc).id,
      type: acc.type,
      entered: had,
    });
    return { name: acc.name };
  });
}

/** What an added account has now, as the log keeps it. */
async function enteredFor(tx: Tx, userId: string, id: string) {
  const e = (await readAddedAccounts(tx, userId, id)).get(id);
  return e && { balance: e.balance, as_of: e.as_of, terms: e.terms, holdings: e.holdings };
}
type Logged = Awaited<ReturnType<typeof enteredFor>>;

/** What an update changed, before and after, so the log shows what anyone's agent wrote. */
function changedFrom(before: Logged, after: Logged) {
  if (!before || !after) return {};
  const keys = (Object.keys(after) as (keyof typeof after)[]).filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  );
  const pick = (from: typeof after) => Object.fromEntries(keys.map((k) => [k, from[k]]));
  return { before: pick(before), after: pick(after) };
}

const plainRate = (s: string | null) => (s === null ? null : new Big(s).toFixed());

/** An added account's latest balance and its day. */
async function readEntered(tx: Tx | Db, id: string) {
  const [b] = await tx
    .select({
      id: balanceSnapshot.id,
      balance: balanceSnapshot.current,
      as_of: sql<string>`to_char(${balanceSnapshot.asOf} at time zone 'UTC', 'YYYY-MM-DD')`,
    })
    .from(balanceSnapshot)
    .where(eq(balanceSnapshot.accountId, id))
    .orderBy(sql`${balanceSnapshot.asOf} desc`)
    .limit(1);
  return { id: b?.id ?? null, balance: b?.balance ?? null, as_of: b?.as_of ?? null };
}

export interface EnteredAccount {
  kind: string | null;
  balance: string | null;
  as_of: string | null;
  terms: { apr: string | null; minimum_payment: string | null; due_on: string | null } | null;
  holdings: { name: string; asset_class: string | null; value: string }[];
}

/** What the owner entered for each account they added, by id, for the page to show and edit. */
export async function readAddedAccounts(
  db: Db | Tx,
  userId: string,
  only?: string,
): Promise<Map<string, EnteredAccount>> {
  const rows = await db
    .select({ id: account.id, type: account.type, subtype: account.subtype, apy: account.apy })
    .from(account)
    .innerJoin(item, eq(item.id, account.itemId))
    .where(
      and(
        eq(account.userId, userId),
        eq(item.source, "csv"),
        only ? eq(account.id, only) : undefined,
      ),
    );
  const out = new Map<string, EnteredAccount>();
  if (!rows.length) return out;
  const ids = rows.map((r) => r.id);
  const plain = (s: string) => new Big(s).toFixed(2);
  const terms = await db.select().from(liability).where(inArray(liability.accountId, ids));
  const held = await db
    .select()
    .from(manualHolding)
    .where(and(isNotNull(manualHolding.accountId), inArray(manualHolding.accountId, ids)))
    .orderBy(sql`${manualHolding.value} desc`, manualHolding.name);
  for (const r of rows) {
    const { balance, as_of } = await readEntered(db, r.id);
    const t = terms.find((x) => x.accountId === r.id);
    out.set(r.id, {
      kind: kindOf(r)?.id ?? null,
      balance: balance === null ? null : plain(balance),
      as_of,
      terms: t
        ? {
            apr: plainRate(t.aprPercentage),
            minimum_payment: t.minimumPayment === null ? null : plain(t.minimumPayment),
            due_on: t.nextPaymentDueDate,
          }
        : r.apy !== null
          ? { apr: plainRate(r.apy), minimum_payment: null, due_on: null }
          : null,
      holdings: held
        .filter((h) => h.accountId === r.id)
        .map((h) => ({
          name: h.ticker ?? h.name,
          asset_class: h.assetClass,
          value: plain(h.value),
        })),
    });
  }
  return out;
}
