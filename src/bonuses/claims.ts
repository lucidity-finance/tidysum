import Big from "big.js";
import type pg from "pg";
import type { Db } from "../db/client.js";
import type { BonusCatalog } from "./catalog.js";
import { type BonusClaim, type BonusState, bonusStates, datesFrom } from "./find.js";

// Recording welcome bonuses (decision 0029): the owner (CLI) and their agent (MCP) go through the
// same functions, each marked as theirs, like the cards (decision 0017). A claim follows one bonus
// from the account opened to the bonus paid and the account wound down; had_before records an
// account the owner already had, so new-customer offers aren't suggested again.

type Pool = Pick<pg.Pool, "query">;

export interface BonusWriter {
  pool: Pool;
  userId: string;
  by: "owner" | "agent";
  actor: string;
}

export const ownerBonuses = (db: Db, userId: string): BonusWriter => ({
  pool: db.$client,
  userId,
  by: "owner",
  actor: "owner",
});

export async function agentBonuses(proposer: Pool, actor: string): Promise<BonusWriter> {
  const { rows } = await proposer.query<{ id: string }>("select tidysum_session_user() as id");
  const userId = rows[0]?.id;
  if (!userId) throw new Error("no user for this connection");
  return { pool: proposer, userId, by: "agent", actor };
}

export interface RecordBonusInput {
  offer_id: string;
  state: BonusState;
  account_id?: string | null | undefined;
  started_on?: string | null | undefined;
  deadline_on?: string | null | undefined;
  keep_until?: string | null | undefined;
  paid_on?: string | null | undefined;
  paid_amount?: string | null | undefined;
  note?: string | null | undefined;
}

export const NOTE_MAX = 500;
const isoDay = /^\d{4}-\d{2}-\d{2}$/;

/** Records (or moves along) one bonus. Dates the offer implies are filled in when left out. */
export async function recordBonus(
  w: BonusWriter,
  catalog: BonusCatalog,
  input: RecordBonusInput,
): Promise<BonusClaim> {
  const offer = catalog.offers.find((o) => o.id === input.offer_id);
  if (!offer) throw new Error(`unknown offer ${input.offer_id}; list_bonuses has the offer ids`);
  if (!(bonusStates as readonly string[]).includes(input.state)) {
    throw new Error(`state must be one of ${bonusStates.join(", ")}`);
  }
  for (const d of ["started_on", "deadline_on", "keep_until", "paid_on"] as const) {
    const v = input[d];
    if (v && !isoDay.test(v)) throw new Error(`${d} must be a date like 2026-12-04`);
  }
  if (input.paid_amount && !/^\d{1,9}(\.\d{1,2})?$/.test(input.paid_amount)) {
    throw new Error("paid_amount must be a decimal string like 400.00");
  }
  if (input.note && input.note.length > NOTE_MAX)
    throw new Error(`note is over ${NOTE_MAX} characters`);
  if ((input.state === "started" || input.state === "met") && !input.started_on) {
    const { rows } = await w.pool.query<{ started_on: string | null }>(
      "select to_char(started_on, 'YYYY-MM-DD') as started_on from bonus_claim where user_id = $1 and offer_id = $2",
      [w.userId, offer.id],
    );
    if (!rows[0]?.started_on)
      throw new Error("started_on is needed: the day the account was opened");
  }
  if (input.state === "paid" && (!input.paid_on || !input.paid_amount)) {
    throw new Error("paid needs paid_on and paid_amount, as the account shows them");
  }
  if (input.account_id) {
    const { rows } = await w.pool.query("select 1 from account where id = $1 and user_id = $2", [
      input.account_id,
      w.userId,
    ]);
    if (!rows.length) throw new Error(`no account ${input.account_id}; list_accounts has the ids`);
  }
  const implied = input.started_on ? datesFrom(offer, input.started_on) : null;
  const { rows } = await w.pool.query<BonusClaim>(
    `insert into bonus_claim (user_id, offer_id, state, account_id, started_on, deadline_on,
       keep_until, paid_on, paid_amount, note, set_by, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     on conflict (user_id, offer_id) do update set
       state = excluded.state,
       account_id = coalesce(excluded.account_id, bonus_claim.account_id),
       started_on = coalesce(excluded.started_on, bonus_claim.started_on),
       deadline_on = coalesce(excluded.deadline_on, bonus_claim.deadline_on),
       keep_until = coalesce(excluded.keep_until, bonus_claim.keep_until),
       paid_on = coalesce(excluded.paid_on, bonus_claim.paid_on),
       paid_amount = coalesce(excluded.paid_amount, bonus_claim.paid_amount),
       note = coalesce(excluded.note, bonus_claim.note),
       set_by = excluded.set_by, updated_at = now()
     returning offer_id, state, account_id::text as account_id,
       to_char(started_on, 'YYYY-MM-DD') as started_on,
       to_char(deadline_on, 'YYYY-MM-DD') as deadline_on,
       to_char(keep_until, 'YYYY-MM-DD') as keep_until,
       to_char(paid_on, 'YYYY-MM-DD') as paid_on,
       paid_amount::numeric(19,2)::text as paid_amount, note, set_by`,
    [
      w.userId,
      offer.id,
      input.state,
      input.account_id ?? null,
      input.started_on ?? null,
      input.deadline_on ?? (input.state === "had_before" ? null : (implied?.meet_by ?? null)),
      input.keep_until ?? (input.state === "had_before" ? null : (implied?.keep_until ?? null)),
      input.paid_on ?? null,
      input.paid_amount ?? null,
      input.note ?? null,
      w.by,
    ],
  );
  const claim = rows[0];
  if (!claim) throw new Error("couldn't record the bonus");
  await w.pool.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data) values ($1, $2, $3, null, $4)`,
    [w.userId, w.actor, "bonus.recorded", { ...claim, offer_name: offer.name }],
  );
  return claim;
}

/** The owner's US state, for offers only some states get. */
export async function setHomeState(w: BonusWriter, state: string): Promise<{ home_state: string }> {
  const code = state.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw new Error("state must be a two-letter US state code like TN");
  if (w.by === "agent") {
    const { rows } = await w.pool.query<{ set_by: string; home_state: string | null }>(
      "select set_by, home_state from bonus_profile where user_id = $1",
      [w.userId],
    );
    if (rows[0]?.set_by === "owner" && rows[0].home_state && rows[0].home_state !== code) {
      throw new Error(
        `the owner set their state to ${rows[0].home_state}; only they can change it`,
      );
    }
  }
  await w.pool.query(
    `insert into bonus_profile (user_id, home_state, set_by, set_at) values ($1, $2, $3, now())
     on conflict (user_id) do update set home_state = excluded.home_state,
       set_by = excluded.set_by, set_at = now()`,
    [w.userId, code, w.by],
  );
  await w.pool.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data) values ($1, $2, $3, null, $4)`,
    [w.userId, w.actor, "bonus.home_state", { home_state: code }],
  );
  return { home_state: code };
}

export interface BonusFollowUp {
  offer_id: string;
  name: string;
  state: BonusState;
  /** What the agent should do about it now. */
  next: string;
}

/**
 * The bonuses that need the agent today: a requirement whose deadline is near, a payout due or
 * seen on the account, an account whose keep-open day has come.
 */
export function bonusFollowUps(
  claims: (BonusClaim & { paid_seen?: string | null; deposited?: string })[],
  catalog: BonusCatalog | undefined,
  today: string,
): BonusFollowUp[] {
  const name = (id: string) => catalog?.offers.find((o) => o.id === id)?.name ?? id;
  const soon = (d: string | null, days: number) =>
    !!d && Date.parse(d) - Date.parse(today) <= days * 86_400_000;
  const out: BonusFollowUp[] = [];
  for (const c of claims) {
    const n = name(c.offer_id);
    if ((c.state === "started" || c.state === "met") && c.paid_seen) {
      out.push({
        offer_id: c.offer_id,
        name: n,
        state: c.state,
        next: `A ${new Big(c.paid_seen).toFixed(2)} credit named as a bonus shows on the account: check it is the bonus and record_bonus it as paid.`,
      });
    } else if (c.state === "started" && soon(c.deadline_on, 14)) {
      out.push({
        offer_id: c.offer_id,
        name: n,
        state: c.state,
        next: `The requirement ends ${c.deadline_on}${c.deposited ? ` (${c.deposited} of direct deposits seen so far)` : ""}: check it will be met, and record_bonus met once it is.`,
      });
    } else if (c.state === "met" && soon(c.deadline_on, -45)) {
      out.push({
        offer_id: c.offer_id,
        name: n,
        state: c.state,
        next: "The bonus is late: check the account, and ask the provider if it hasn't posted.",
      });
    } else if (c.state === "paid" && soon(c.keep_until, 7)) {
      out.push({
        offer_id: c.offer_id,
        name: n,
        state: c.state,
        next: `It can be closed from ${c.keep_until}: move the money back, undo any paycheck split, then close it (or keep it if it's free and useful) and record_bonus closed. Ask the owner first if closing needs them.`,
      });
    }
  }
  return out;
}
