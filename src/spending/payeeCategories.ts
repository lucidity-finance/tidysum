import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditEvent, payeeCategory } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import {
  NOT_SPENDING_PICK,
  PAYEE_CATEGORIES,
  payeeLabel,
  readCountedTxns,
  readPayeeRules,
} from "./counts.js";
import { CATEGORY_LABELS } from "./spending.js";

// Filing a payee (decision 0047): "always treat this payee as ...". The owner picks a category on
// the Spending page, or says it isn't spending; a transfer that was really spending starts to
// count the same way. It holds for everything paid to them, before and after, until it's changed.
// Their agent may file one too, so the owner needn't, but never over what the owner picked.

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
      t.payee_key === key && key !== "unknown" && (t.counts_as !== "card_payment" || t.guessed),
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
