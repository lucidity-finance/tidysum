import type pg from "pg";
import type { Db } from "../db/client.js";
import type { CardCatalog } from "./cardCatalog.js";
import { identifyCards, readHeldCards } from "./cards.js";

// The owner's cards (decision 0017): the linked card accounts Tidysum finds, plus cards they add
// by hand from the catalog. A linked card is identified from its reported name, or by the owner's
// agent when the name doesn't say (identify_card). Nobody edits a card in place: a wrong one is
// removed and the right one added. Removing a linked card only stops it counting as one of the
// owner's cards; the bank stays linked. The owner (Spending page, CLI) and their agent (MCP) do the
// same things through the same functions, each marked as theirs.

type Pool = Pick<pg.Pool, "query">;

/** Who is changing the cards, through which connection. */
export interface CardWriter {
  /** The owner's connection, or the agent's proposer connection (row-level security applies). */
  pool: Pool;
  userId: string;
  by: "owner" | "agent";
  /** For the audit log: "owner", or the agent's name. */
  actor: string;
}

/** The owner's side, on the app's own connection. */
export const ownerCards = (db: Db, userId: string): CardWriter => ({
  pool: db.$client,
  userId,
  by: "owner",
  actor: "owner",
});

/** The agent's side, on its proposer connection, for the user that connection is limited to. */
export async function agentCards(proposer: Pool, actor: string): Promise<CardWriter> {
  const { rows } = await proposer.query<{ id: string }>("select tidysum_session_user() as id");
  const userId = rows[0]?.id;
  if (!userId) throw new Error("no user for this connection");
  return { pool: proposer, userId, by: "agent", actor };
}

async function audit(w: CardWriter, event: string, data: object) {
  await w.pool.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data) values ($1, $2, $3, null, $4)`,
    [w.userId, w.actor, event, data],
  );
}

function catalogCard(catalog: CardCatalog, cardId: string) {
  const card = catalog.cards.find((c) => c.id === cardId);
  if (!card) throw new Error(`unknown card id ${cardId}; list_cards has the catalog`);
  return card;
}

export type AddResult =
  | { added: true; id: string; card_id: string; card_name: string }
  | { added: true; account_id: string; card_id: string; card_name: string; restored: true };

/**
 * Adds a catalog card to the owner's cards. A linked account they removed that is this card
 * comes back instead, so its transactions stay with it. Refused when they already have it.
 */
export async function addCard(
  w: CardWriter,
  catalog: CardCatalog,
  cardId: string,
): Promise<AddResult> {
  const card = catalogCard(catalog, cardId);
  const held = identifyCards(catalog, await readHeldCards(w.pool, w.userId)).held;
  if (held.some((h) => h.card_id === cardId)) {
    throw new Error(`${card.name} is already one of the cards`);
  }
  const removed = await removedRows(w);
  const back = identifyCards(catalog, removed).held.find((h) => h.card_id === cardId);
  if (back?.account_id) {
    await w.pool.query("delete from removed_card where account_id = $1 and user_id = $2", [
      back.account_id,
      w.userId,
    ]);
    await audit(w, "card.restored", {
      account_id: back.account_id,
      card_id: cardId,
      card_name: card.name,
    });
    return {
      added: true,
      account_id: back.account_id,
      card_id: cardId,
      card_name: card.name,
      restored: true,
    };
  }
  const { rows } = await w.pool.query<{ id: string }>(
    `insert into added_card (user_id, card_id, added_by) values ($1, $2, $3) returning id`,
    [w.userId, cardId, w.by],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`couldn't add ${card.name}`);
  await audit(w, "card.added", { id, card_id: cardId, card_name: card.name });
  return { added: true, id, card_id: cardId, card_name: card.name };
}

/** Linked card accounts the owner removed, shaped like readHeldCards' rows. */
async function removedRows(w: CardWriter) {
  const { rows } = await w.pool.query<{
    account_id: string;
    type: "credit" | "depository";
    name: string;
    official_name: string | null;
    institution_name: string | null;
    assigned_card_id: string | null;
  }>(
    `select a.id as account_id, a.type, a.name, a.official_name, i.institution_name,
       ca.card_id as assigned_card_id
     from removed_card r
     join account a on a.id = r.account_id
     join item i on i.id = a.item_id
     left join card_assignment ca on ca.account_id = a.id
     where r.user_id = $1 and i.status <> 'disconnected'`,
    [w.userId],
  );
  return rows;
}

export type RemoveResult = { removed: true; id: string; linked: boolean };

/**
 * Removes one of the owner's cards: a card added by hand (its id) is deleted; a linked card (its
 * account id) stops counting as a card, while the bank stays linked.
 */
export async function removeCard(
  w: CardWriter,
  catalog: CardCatalog,
  id: string,
): Promise<RemoveResult> {
  const held = identifyCards(catalog, await readHeldCards(w.pool, w.userId)).held;
  const was = held.find((h) => h.added_id === id || h.account_id === id);
  // The catalog card's name, or the account's name when nobody knows which card it is.
  const cardName = was ? (was.card_id ? was.card_name : was.account_name) : undefined;
  const added = await w.pool.query<{ card_id: string }>(
    "delete from added_card where id = $1 and user_id = $2 returning card_id",
    [id, w.userId],
  );
  if (added.rowCount) {
    await audit(w, "card.removed", {
      id,
      card_id: added.rows[0]?.card_id,
      card_name: cardName ?? added.rows[0]?.card_id,
    });
    return { removed: true, id, linked: false };
  }
  const { rows } = await w.pool.query<{ type: string; subtype: string | null }>(
    "select type, subtype from account where id = $1 and user_id = $2",
    [id, w.userId],
  );
  const acct = rows[0];
  if (!acct || (acct.type !== "credit" && acct.type !== "depository")) {
    throw new Error(`no card ${id}; list_cards has the ids`);
  }
  await w.pool.query(
    `insert into removed_card (account_id, user_id, removed_by) values ($1, $2, $3)
     on conflict (account_id) do nothing`,
    [id, w.userId, w.by],
  );
  await audit(w, "card.removed", { account_id: id, card_name: cardName ?? null });
  return { removed: true, id, linked: true };
}

/**
 * Says which catalog card a linked account is, or clears it with null (back to its reported
 * name, or 1% back). The card must be of the account's kind: a credit card for a credit account,
 * a debit card such as PayPal Debit for a bank or wallet account.
 */
export async function identifyCard(
  w: CardWriter,
  catalog: CardCatalog,
  accountId: string,
  cardId: string | null,
): Promise<{ account_id: string; card_id: string | null; card_name: string | null }> {
  const { rows } = await w.pool.query<{ type: string }>(
    "select type from account where id = $1 and user_id = $2",
    [accountId, w.userId],
  );
  const type = rows[0]?.type;
  if (type !== "credit" && type !== "depository") {
    throw new Error(`no card account ${accountId}`);
  }
  if (cardId === null) {
    await w.pool.query("delete from card_assignment where account_id = $1 and user_id = $2", [
      accountId,
      w.userId,
    ]);
    await audit(w, "card.identified", { account_id: accountId, card_id: null, card_name: null });
    return { account_id: accountId, card_id: null, card_name: null };
  }
  const card = catalogCard(catalog, cardId);
  const kind = type === "credit" ? "credit" : "debit";
  if (card.kind !== kind) {
    throw new Error(`${card.name} is a ${card.kind} card, but ${accountId} is a ${type} account`);
  }
  await w.pool.query(
    `insert into card_assignment (account_id, user_id, card_id, set_at, set_by)
     values ($1, $2, $3, now(), $4)
     on conflict (account_id) do update
       set card_id = excluded.card_id, set_at = excluded.set_at, set_by = excluded.set_by`,
    [accountId, w.userId, cardId, w.by],
  );
  await audit(w, "card.identified", {
    account_id: accountId,
    card_id: cardId,
    card_name: card.name,
  });
  return { account_id: accountId, card_id: cardId, card_name: card.name };
}

/** Owner-side shorthand the CLI's card-set uses: identifyCard as the owner. */
export const setCardAssignment = (
  db: Db,
  catalog: CardCatalog,
  userId: string,
  accountId: string,
  cardId: string | null,
) => identifyCard(ownerCards(db, userId), catalog, accountId, cardId);
