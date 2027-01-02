import Big from "big.js";
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import {
  account,
  auditEvent,
  balanceSnapshot,
  item,
  liability,
  manualHolding,
} from "./db/schema.js";
import {
  addedItem,
  balanceTime,
  newestDay,
  planImport,
  saveBalance,
  saveImport,
  touchAdded,
} from "./ingest/csv.js";
import { readStatement, type Statement, StatementError } from "./ingest/statement.js";
import { addDays } from "./policy/balances.js";
import { type SecurityCatalog, targetDateMix } from "./portfolio/securityCatalog.js";
import type { CountryCode } from "./region.js";

// Accounts the owner adds themselves (decision 0048): a bank no link reaches, a loan, a 401(k), a
// house. They live in the same tables as linked ones, under an item with no login (source `csv`),
// so every page counts them the same way. What the owner types is enough: a kind, a balance and
// the day it's from, then, if they like, a loan's terms, what an investment account holds, or a
// file of transactions from the bank's site.

export class AddedAccountError extends Error {}

interface Kind {
  id: string;
  label: string;
  /** How the picker groups them. Each group ends with a kind that fits anything else in it. */
  group: "Bank accounts and cards" | "Investments and retirement" | "Debts" | "Anything else";
  type: "depository" | "credit" | "loan" | "investment" | "other";
  subtype: string;
  /** For loans and cards: what a liability of this kind is. */
  liability?: "credit" | "mortgage" | "student" | "loan";
  /** What the account is called when the owner doesn't say; its label otherwise. */
  name?: string;
  /** What the form asks for where it is. Null where that's no question, like a house. */
  where: string | null;
  /** Where it's listed when the owner leaves that out. Without this, they have to say. */
  nowhere?: string;
  /** Its label says too little, so the owner names it: what the form asks. */
  ask_name?: string;
  /** A sentence on what counts, where that isn't plain. */
  hint?: string;
  /** Whether saying what it holds puts it in the investment mix. */
  holds?: boolean;
  /** Only offered in these countries. */
  countries?: readonly CountryCode[];
}

type Extra = Partial<Kind>;
const OTHER_ASSETS = "Other assets";
const bank = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  group: "Bank accounts and cards",
  type: "depository",
  subtype,
  where: "Which bank or credit union",
  ...more,
});
const invest = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  group: "Investments and retirement",
  type: "investment",
  subtype,
  where: "Who it's with",
  holds: true,
  ...more,
});
const debt = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  group: "Debts",
  type: "loan",
  subtype,
  liability: "loan",
  where: "Who you owe",
  ...more,
});
const own = (id: string, label: string, subtype: string, more: Extra = {}): Kind => ({
  id,
  label,
  group: "Anything else",
  type: "other",
  subtype,
  where: null,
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
    where: "Where it is",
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
    hint: "Enter its cash or transfer value. One that only pays you each month has no balance to add.",
  }),
  invest("brokerage", "Brokerage", "brokerage"),
  invest("crypto", "Crypto", "crypto exchange", {
    holds: false,
    where: "Where you hold it",
    nowhere: "Crypto",
    hint: "Enter what it's worth today. It counts in what you own, not in your investment mix.",
  }),
  invest("annuity", "Annuity", "other annuity", {
    holds: false,
    hint: "Enter what you'd get if you cashed it in.",
  }),
  invest("other_investment", "Another investment", "other", {
    name: "Investment",
    ask_name: "Its name",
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
    hint: "A personal loan, a medical bill, taxes, money borrowed from family.",
  }),
  own("real_estate", "Home or other property", "real estate"),
  own("vehicle", "Car or other vehicle", "vehicle", { name: "Vehicle" }),
  own("life_insurance", "Life insurance with a cash value", "life insurance", {
    name: "Life insurance",
    where: "Which insurer",
    hint: "Enter its cash value today, not what it pays out.",
  }),
  own("owed_to_you", "Money someone owes you", "owed to you", {
    name: "Money owed to you",
    where: "Who owes you",
  }),
  own("business", "A business or a share of one", "business", {
    name: "Business",
    hint: "Your share of it, at your best estimate.",
  }),
  own("other_asset", "Something else", "other asset", { ask_name: "Its name" }),
];

/** The kinds as someone in `country` knows them. The first is for an account there already. */
export function kindsIn(country: string): (Kind & { here: boolean })[] {
  return ACCOUNT_KINDS.map((k) => ({
    ...k,
    ...(k.id === "checking" && country !== "US"
      ? { label: country === "CA" ? "Chequing" : "Current account" }
      : {}),
    here: !k.countries || (k.countries as readonly string[]).includes(country),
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
  /** Turn money in and out around. */
  swap?: boolean | undefined;
  /** For a linked account: also save rows from days its link covers but doesn't show. */
  unmatched?: boolean | undefined;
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
  file?: StatementFile | undefined;
}

export interface Where {
  userId: string;
  country: string;
  currency: string;
  catalog?: SecurityCatalog | undefined;
  /** The owner's day. */
  today: string;
  now?: Date;
  /** The owner's agent, writing down what they told it: "mcp:<client>". Left out for the owner. */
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
  if (kind.ask_name && !clean(input.name)) fail("Give it a name.");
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
    });
  } catch (err) {
    if (err instanceof StatementError) fail(err.message);
    throw err;
  }
}

/** Adds an account with its balance and, when given, its terms, holdings and transactions. */
export async function addAccount(
  db: Db,
  input: AccountInput,
  where: Where,
): Promise<{ account_id: string; item_id: string; transactions: number }> {
  const a = checked(input, where);
  const terms = checkedTerms(input.terms, where);
  applies(a.kind, terms, input.holdings);
  const holdings = a.kind.holds ? checkedHoldings(input.holdings ?? [], a.balance, where) : [];
  const file = input.file ? readFile(input.file, a.kind.type, where) : null;
  const now = where.now ?? new Date();
  const { userId } = where;
  return db.transaction(async (tx) => {
    const itemId = await addedItem(tx, userId, a.institution);
    const [same] = await tx
      .select({ id: account.id })
      .from(account)
      .where(and(eq(account.itemId, itemId), sql`lower(${account.name}) = lower(${a.name})`));
    if (same)
      fail(`You already added ${a.name} at ${a.institution}. Update it, or use another name.`);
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
    const transactions = file
      ? await saveImport(tx, made, await planImport(tx, made.id, file.rows))
      : 0;
    await touchAdded(tx, itemId, now);
    await audit(tx, where, "account.added", {
      account_id: made.id,
      name: a.name,
      institution: a.institution,
      kind: a.kind.id,
      entered: await enteredFor(tx, userId, made.id),
      ...(transactions ? { transactions } : {}),
    });
    return { account_id: made.id, item_id: itemId, transactions };
  });
}

/** An account the owner added, or an error that says it isn't one. */
async function addedAccount(tx: Tx | Db, userId: string, id: string) {
  const [row] = await tx
    .select({ account, source: item.source, institution: item.institutionName })
    .from(account)
    .innerJoin(item, eq(item.id, account.itemId))
    .where(and(eq(account.id, id), eq(account.userId, userId)));
  if (!row) return fail("No such account.");
  return row;
}

export type AccountChange = Partial<Omit<AccountInput, "kind" | "institution">>;

/**
 * Updates an account the owner added. What's left out stays. A new balance without holdings moves
 * each of them with it, in proportion, so the mix stays as it was entered.
 */
export async function updateAccount(
  db: Db,
  id: string,
  change: AccountChange,
  where: Where,
): Promise<{ transactions: number }> {
  const now = where.now ?? new Date();
  const { userId } = where;
  return db.transaction(async (tx) => {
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
      await tx.update(account).set({ name: a.name, updatedAt: now }).where(eq(account.id, id));
    }
    const moved =
      entered.balance === null || !new Big(a.balance).eq(entered.balance) || a.on !== entered.as_of;
    if (moved && where.agent && entered.as_of && a.on <= entered.as_of) {
      // An agent never takes back a balance: only the owner says a later one was wrong. It can
      // correct the one from the same day, which keeps its time.
      if (a.on < entered.as_of) {
        fail(`It already has a balance from ${entered.as_of}, which is newer.`);
      }
      await tx
        .update(balanceSnapshot)
        .set({ current: a.balance })
        .where(and(eq(balanceSnapshot.accountId, id), eq(balanceSnapshot.id, entered.id ?? 0)));
    } else if (moved) {
      // The owner says what it holds as of that day, so a later entry was wrong.
      if (!where.agent) {
        const from = balanceTime(a.on, now);
        await tx
          .delete(balanceSnapshot)
          .where(and(eq(balanceSnapshot.accountId, id), gt(balanceSnapshot.asOf, from)));
      }
      await saveBalance(tx, acc, a.balance, a.on, now);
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
      // Agents can't write to `account`, so a function does this one thing for them.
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
    let transactions = 0;
    if (change.file) {
      const file = readFile(change.file, acc.type, where);
      transactions = await saveImport(tx, acc, await planImport(tx, id, file.rows));
    }
    await touchAdded(tx, acc.itemId, now);
    await audit(tx, where, "account.updated", {
      account_id: id,
      name: a.name,
      institution,
      as_of: a.on,
      ...changedFrom(before, await enteredFor(tx, userId, id)),
      ...(transactions ? { transactions } : {}),
    });
    return { transactions };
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

/** What a file would add to an account, for the owner to look over before it's saved. */
export interface ImportPreview {
  add: number;
  already: number;
  unmatched: number;
  linked_from: string | null;
  pending: number;
  from: string;
  to: string;
  /** What the rows in the file add up to, each way. */
  out: string;
  in: string;
  unsure: boolean;
  balance: Statement["balance"];
  sample: { date: string; description: string; amount: string }[];
}

/** Reads a file for an account there is, or for one of `kind` being added. Saves nothing. */
export async function previewImport(
  db: Db,
  target: { account_id: string } | { kind: string },
  file: StatementFile,
  where: Where,
): Promise<ImportPreview> {
  const acc =
    "account_id" in target
      ? (await addedAccount(db, where.userId, target.account_id)).account
      : null;
  const type =
    acc?.type ??
    ACCOUNT_KINDS.find((k) => "kind" in target && k.id === target.kind)?.type ??
    fail("Choose what it is.");
  const s = readFile(file, type, where);
  const plan = acc
    ? await planImport(db, acc.id, s.rows, { unmatched: !!file.unmatched })
    : { add: s.rows, already: 0, unmatched: 0, linked_from: null };
  const sum = (out: boolean) =>
    s.rows
      .filter((r) => r.amount.startsWith("-") !== out)
      .reduce((t, r) => t.plus(new Big(r.amount).abs()), new Big(0))
      .toFixed(2);
  return {
    add: plan.add.length,
    already: plan.already,
    unmatched: plan.unmatched,
    linked_from: plan.linked_from,
    pending: s.pending,
    from: s.rows.reduce((d, r) => (r.date < d ? r.date : d), s.rows[0]?.date ?? ""),
    to: newestDay(s.rows) ?? "",
    out: sum(true),
    in: sum(false),
    unsure: s.unsure,
    balance: s.balance,
    sample: s.rows
      .slice(0, 3)
      .map(({ date, description, amount: a }) => ({ date, description, amount: a })),
  };
}

/** Adds a file's transactions to any bank account or card, linked or added. */
export async function importInto(
  db: Db,
  id: string,
  file: StatementFile,
  where: Where,
): Promise<{ added: number; already: number; unmatched: number }> {
  const now = where.now ?? new Date();
  return db.transaction(async (tx) => {
    const { account: acc, source, institution } = await addedAccount(tx, where.userId, id);
    const s = readFile(file, acc.type, where);
    const plan = await planImport(tx, id, s.rows, { unmatched: !!file.unmatched });
    const added = await saveImport(tx, acc, plan);
    // A linked account's balance comes from its bank; an added one's file may carry a newer one.
    if (source === "csv") {
      const { as_of } = await readEntered(tx, id);
      if (s.balance && (!as_of || s.balance.on > as_of)) {
        await saveBalance(tx, acc, s.balance.amount, s.balance.on, now);
      }
      await touchAdded(tx, acc.itemId, now);
    }
    await audit(tx, where, "account.imported", {
      account_id: id,
      name: acc.name,
      institution,
      transactions: added,
    });
    return { added, already: plan.already, unmatched: plan.unmatched };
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
