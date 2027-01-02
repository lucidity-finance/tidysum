import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditEvent, payeeCategory, paymentCategory } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import {
  type CountedTxn,
  categoryOf,
  NOT_SPENDING_PICK,
  PAYEE_CATEGORIES,
  payeeLabel,
  readCountedTxns,
  readPayeeRules,
  readPaymentRules,
} from "./counts.js";
import { CATEGORY_LABELS } from "./spending.js";

// Filing a payee (decision 0047): "always treat this payee as ...". The owner picks a category on
// the Spending page, or says it isn't spending; a transfer that was really spending starts to
// count the same way. It holds for everything paid to them, before and after, until it's changed.
// Their agent may file one too, so the owner needn't, but never over what the owner picked.
// One payment can be filed by itself (decision 0050), where its payee covers different things.

/** Back to how the bank files it. */
export const AUTOMATIC = "automatic";
export const PAYEE_PICKS = [...PAYEE_CATEGORIES, AUTOMATIC];

/** What a pick is called in a sentence and on the page. */
export const pickLabel = (category: string) =>
  category === NOT_SPENDING_PICK ? "Not spending" : (CATEGORY_LABELS[category] ?? category);

/** A payee has to be looked up among the ones paid lately: as far back as the page reads. */
const LOOK_DAYS = 760;

export type FileResult =
  | { saved: true; payee: string; category: string; next: string }
  | { saved: false; reason: string };

const CAN_RULE_OUT = new Set(["spending", "transfer", "ruled_out"]);

/** The payee's name as the page shows it, or null when nothing was paid to that key. */
async function findPayee(
  db: AgentDb,
  today: string,
  key: string,
  category: string,
): Promise<string | null> {
  const txns = await readCountedTxns(db, today, LOOK_DAYS);
  // A card's payment isn't spending whoever files it, and a line with no name isn't one payee.
  const theirs = txns.filter(
    (t) =>
      t.payee_key === key &&
      key !== "unknown" &&
      !t.filed_alone &&
      (t.counts_as !== "card_payment" || t.guessed),
  );
  const last = theirs[theirs.length - 1];
  // A loan or a fee is left out already: there is nothing for "not spending" to change.
  if (category === NOT_SPENDING_PICK && !theirs.some((t) => CAN_RULE_OUT.has(t.counts_as)))
    return null;
  return last ? payeeLabel(last.payee).slice(0, 200) || null : null;
}

const nextLine = (payee: string, category: string) =>
  category === AUTOMATIC
    ? `${payee} is filed the way the bank files it again.`
    : category === NOT_SPENDING_PICK
      ? `${payee} no longer counts as spending.`
      : `${payee} counts under ${pickLabel(category)} from now on, earlier payments too.`;

/** The owner files a payee, or gives it back to the bank's own category. */
export async function filePayee(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  input: { payee: string; category: string },
  today: string,
  now = new Date(),
): Promise<FileResult> {
  if (!PAYEE_PICKS.includes(input.category)) return { saved: false, reason: "No such category." };
  const payee = await findPayee(agentDb, today, input.payee, input.category);
  if (!payee) return { saved: false, reason: "No payment to that payee can be filed." };
  await db.transaction(async (tx) => {
    if (input.category === AUTOMATIC) {
      await tx
        .delete(payeeCategory)
        .where(and(eq(payeeCategory.userId, userId), eq(payeeCategory.payeeKey, input.payee)));
    } else {
      const set = { payee, category: input.category, setBy: "owner" as const, setAt: now };
      await tx
        .insert(payeeCategory)
        .values({ userId, payeeKey: input.payee, ...set })
        .onConflictDoUpdate({ target: [payeeCategory.userId, payeeCategory.payeeKey], set });
    }
    await tx.insert(auditEvent).values({
      userId,
      at: now,
      actor: "admin",
      event: "payee.filed",
      data: { label: payee, payee_key: input.payee, category: input.category },
    });
  });
  return {
    saved: true,
    payee,
    category: input.category,
    next: nextLine(payee, input.category),
  };
}

/** The owner's agent files a payee (set_payee_category), as tidysum_proposer. */
export async function filePayeeAsAgent(
  proposer: AgentDb,
  db: AgentDb,
  input: { payee: string; category: string },
  source: string,
  today: string,
): Promise<FileResult> {
  const no = (reason: string): FileResult => ({ saved: false, reason });
  const payee = await findPayee(db, today, input.payee, input.category);
  if (!payee) {
    return no(
      "No payment to a payee with that key can be filed that way. get_spending lists them by key.",
    );
  }
  // Checked first, since row-level security refuses the owner's row with an error, not a count.
  const rule = (await readPayeeRules(db)).find((r) => r.payee_key === input.payee);
  const ownerSaid = `The owner filed ${payee} themselves. Leave it as they said.`;
  if (rule?.set_by === "owner") return no(ownerSaid);
  if (input.category === AUTOMATIC) {
    if (!rule) return no(`${payee} is filed the way the bank files it already.`);
    await proposer.query(
      "delete from payee_category where user_id = tidysum_session_user() and payee_key = $1",
      [input.payee],
    );
  } else {
    try {
      await proposer.query(
        `insert into payee_category (user_id, payee_key, payee, category, set_by, set_at)
         values (tidysum_session_user(), $1, $2, $3, 'agent', now())
         on conflict (user_id, payee_key) do update set
           payee = excluded.payee, category = excluded.category, set_by = 'agent', set_at = now()`,
        [input.payee, payee, input.category],
      );
    } catch (err) {
      // The owner filed it in the moment between.
      if ((err as { code?: string }).code === "42501") return no(ownerSaid);
      throw err;
    }
  }
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'payee.filed', null, $2)`,
    [source, { label: payee, payee_key: input.payee, category: input.category }],
  );
  return { saved: true, payee, category: input.category, next: nextLine(payee, input.category) };
}

/** Where a list on the Spending page has a payment: its category, or why it isn't counted. */
const placeOf = (t: CountedTxn) =>
  t.counts_as === "spending"
    ? categoryOf(t.category_primary, t.category_detailed)
    : t.counts_as === "ruled_out"
      ? "ruled_out"
      : `${t.counts_as}s`;

/** Money that went out, and that filing can make count or not: not what paid off a card, or came back. */
const canFile = (t: CountedTxn) =>
  !t.amount.startsWith("-") &&
  t.counts_as !== "returned" &&
  t.counts_as !== "income" &&
  (t.counts_as !== "card_payment" || t.guessed);

export interface PayeePayment {
  id: string;
  date: string;
  amount: string;
  /** Who filed it by itself, when someone did. */
  filed_by: "owner" | "agent" | null;
}

/** The last year's payments behind one payee in one list on the Spending page, newest first. */
export async function readPayeePayments(
  db: AgentDb,
  today: string,
  payee: string,
  place: string,
): Promise<PayeePayment[]> {
  return (await readCountedTxns(db, today, 365))
    .filter((t) => t.id && t.payee_key === payee && placeOf(t) === place && canFile(t))
    .map((t) => ({
      id: t.id as string,
      date: t.date,
      amount: t.amount,
      filed_by: t.filed_alone,
    }))
    .reverse();
}

export interface PaymentFiling {
  payment: string;
  category: string;
  /** Who it went to, where the bank names only the app. */
  paid_to?: string | undefined;
}

const NO_PAYMENT = "That payment can't be filed that way.";

async function findPayment(db: AgentDb, today: string, input: PaymentFiling) {
  const t = (await readCountedTxns(db, today, LOOK_DAYS)).find((x) => x.id === input.payment);
  if (!t || !canFile(t)) return null;
  if (input.category === NOT_SPENDING_PICK && !CAN_RULE_OUT.has(t.counts_as)) return null;
  return t;
}

function paymentNext(t: CountedTxn, name: string, category: string) {
  const day = new Date(t.date).toLocaleDateString("en-US", {
    dateStyle: "medium",
    timeZone: "UTC",
  });
  const which = `The ${day} payment to ${name}`;
  return category === AUTOMATIC
    ? `${which} is no longer filed by itself.`
    : category === NOT_SPENDING_PICK
      ? `${which} no longer counts as spending.`
      : `${which} counts under ${pickLabel(category)}.`;
}

const paymentEvent = (t: CountedTxn, name: string, category: string) => ({
  label: name,
  transaction_id: t.id,
  date: t.date,
  category,
});

/** The owner files one payment by itself, or takes that back. */
export async function filePayment(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  input: PaymentFiling,
  today: string,
  now = new Date(),
): Promise<FileResult> {
  if (!PAYEE_PICKS.includes(input.category)) return { saved: false, reason: "No such category." };
  const t = await findPayment(agentDb, today, input);
  if (!t) return { saved: false, reason: NO_PAYMENT };
  const name = payeeLabel(t.payee).slice(0, 200);
  await db.transaction(async (tx) => {
    if (input.category === AUTOMATIC) {
      await tx
        .delete(paymentCategory)
        .where(
          and(eq(paymentCategory.userId, userId), eq(paymentCategory.transactionId, input.payment)),
        );
    } else {
      // Who it went to stays as their agent wrote it.
      const set = { category: input.category, setBy: "owner" as const, setAt: now };
      await tx
        .insert(paymentCategory)
        .values({ userId, transactionId: input.payment, ...set })
        .onConflictDoUpdate({
          target: [paymentCategory.userId, paymentCategory.transactionId],
          set,
        });
    }
    await tx.insert(auditEvent).values({
      userId,
      at: now,
      actor: "admin",
      event: "payment.filed",
      data: paymentEvent(t, name, input.category),
    });
  });
  const next = paymentNext(t, name, input.category);
  return { saved: true, payee: name, category: input.category, next };
}

/** The owner's agent files one payment by itself (set_payment_category), as tidysum_proposer. */
export async function filePaymentAsAgent(
  proposer: AgentDb,
  db: AgentDb,
  input: PaymentFiling,
  source: string,
  today: string,
): Promise<FileResult> {
  const no = (reason: string): FileResult => ({ saved: false, reason });
  const t = await findPayment(db, today, input);
  if (!t)
    return no(
      `${NO_PAYMENT} query_transactions has the ids of money that went out; a pending one can be filed once it posts.`,
    );
  const ownerSaid = "The owner filed this payment themselves. Leave it as they said.";
  const rule = (await readPaymentRules(db)).find((r) => r.transaction_id === input.payment);
  if (rule?.set_by === "owner") return no(ownerSaid);
  if (input.category === AUTOMATIC) {
    if (!rule) return no("This payment isn't filed by itself.");
    await proposer.query(
      "delete from payment_category where user_id = tidysum_session_user() and transaction_id = $1",
      [input.payment],
    );
  } else {
    // What the owner said of the payee holds for its payments, whatever they were named since.
    const key = (t.with_payee ?? t).payee_key;
    const payeeRule = (await readPayeeRules(db)).find((r) => r.payee_key === key);
    if (payeeRule?.set_by === "owner") {
      return no(
        `The owner filed every payment to ${payeeLabel(t.payee)} themselves. Ask them to change this one on the Spending page.`,
      );
    }
    try {
      await proposer.query(
        `insert into payment_category (user_id, transaction_id, category, paid_to, set_by, set_at)
         values (tidysum_session_user(), $1, $2, $3, 'agent', now())
         on conflict (user_id, transaction_id) do update set category = excluded.category,
           paid_to = coalesce(excluded.paid_to, payment_category.paid_to),
           set_by = 'agent', set_at = now()`,
        [input.payment, input.category, input.paid_to?.trim() || null],
      );
    } catch (err) {
      // The owner filed it in the moment between.
      if ((err as { code?: string }).code === "42501") return no(ownerSaid);
      throw err;
    }
  }
  const after = (await findPayment(db, today, input)) ?? t;
  const name = payeeLabel(after.payee).slice(0, 200);
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'payment.filed', null, $2)`,
    [source, paymentEvent(t, name, input.category)],
  );
  const next = paymentNext(t, name, input.category);
  return { saved: true, payee: name, category: input.category, next };
}
