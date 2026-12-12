import Big from "big.js";
import type pg from "pg";
import type { Db } from "../db/client.js";
import type { BonusCatalog } from "./catalog.js";
import {
  type BonusClaim,
  type BonusState,
  bonusStates,
  datesFrom,
  type PayoutHint,
} from "./find.js";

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
  let keepUntil =
    input.keep_until ?? (input.state === "had_before" ? null : (implied?.keep_until ?? null));
  if (input.state === "paid" && !input.keep_until) {
    // Once paid, only a keep-open day still holds the money there. Before that, keep_until falls
    // back to the paid-by day, which a payout makes moot: left in place, it held the account's
    // cash and paycheck until a day that no longer meant anything. A keep-open day from the
    // offer's terms, or one recorded by hand (a term the catalog doesn't have), stays.
    const { rows } = await w.pool.query<{ started_on: string | null; keep_until: string | null }>(
      `select to_char(started_on, 'YYYY-MM-DD') as started_on,
         to_char(keep_until, 'YYYY-MM-DD') as keep_until
       from bonus_claim where user_id = $1 and offer_id = $2`,
      [w.userId, offer.id],
    );
    const start = input.started_on ?? rows[0]?.started_on ?? null;
    const kept = rows[0]?.keep_until ?? null;
    const paidBy = start ? datesFrom(offer, start).paid_by : null;
    keepUntil = offer.keep_open_days
      ? (kept ?? (start ? datesFrom(offer, start).keep_until : null))
      : kept && kept !== paidBy
        ? kept
        : null;
  }
  const { rows } = await w.pool.query<BonusClaim>(
    `insert into bonus_claim (user_id, offer_id, state, account_id, started_on, deadline_on,
       keep_until, paid_on, paid_amount, note, set_by, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     on conflict (user_id, offer_id) do update set
       state = excluded.state,
       account_id = coalesce(excluded.account_id, bonus_claim.account_id),
       started_on = coalesce(excluded.started_on, bonus_claim.started_on),
       deadline_on = coalesce(excluded.deadline_on, bonus_claim.deadline_on),
       keep_until = case when excluded.state = 'paid' then excluded.keep_until
         else coalesce(excluded.keep_until, bonus_claim.keep_until) end,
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
      keepUntil,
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

/** From this many days before the requirement ends, the agent looks on the provider's site. */
const CHECK_FROM_DAYS = 14;
/** ...at most this often, counted from the last time it recorded the bonus. */
const CHECK_EVERY_DAYS = 3;
/** A bonus this long past its paid-by day is late: the provider is asked. */
const LATE_AFTER_DAYS = 14;

const DAY_MS = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * The bonuses that need the agent today: a payout seen on the provider's accounts or a hint of
 * one, a requirement whose deadline is near or past, a payout due or late, an account whose
 * keep-open day has come. The agent finds out itself, on the provider's site, and asks the owner
 * only when it can't get in: the owner never has to report a bonus.
 */
export function bonusFollowUps(
  claims: (BonusClaim & {
    paid_seen?: string | null;
    deposited?: string;
    hint?: PayoutHint | null;
  })[],
  catalog: BonusCatalog | undefined,
  today: string,
): BonusFollowUp[] {
  const out: BonusFollowUp[] = [];
  for (const c of claims) {
    const offer = catalog?.offers.find((o) => o.id === c.offer_id);
    const n = offer?.name ?? c.offer_id;
    const site = offer ? `${offer.provider}'s site` : "the provider's site";
    const look = `Sign in to ${site} in your browser and look (activity, or a bonus tracker if it has one).`;
    const record =
      "record_bonus what you find: paid with paid_on and paid_amount, met, forfeited with why, or " +
      "the same state again so Tidysum knows you looked. Ask the owner only if you can't get in.";
    const push = (next: string) =>
      out.push({ offer_id: c.offer_id, name: n, state: c.state, next });
    if (c.state === "started" || c.state === "met") {
      const paidBy = c.started_on && offer ? addDays(c.started_on, offer.paid_by_day) : null;
      const checked = !!c.updated_on && addDays(c.updated_on, CHECK_EVERY_DAYS) > today;
      const money = (x: string) => `$${new Big(x).toFixed(2)}`;
      if (c.paid_seen && !checked) {
        push(
          `A ${money(c.paid_seen)} credit named as a bonus shows at the provider: check it is the bonus and record_bonus it as paid (or record the same state again if it isn't).`,
        );
      } else if (c.hint) {
        // A hint only counts what happened after the claim was last recorded: once looked into, it's gone.
        const what =
          c.hint.how === "credit"
            ? `A ${money(c.hint.amount)} credit on ${c.hint.account_name} on ${c.hint.on}`
            : `${c.hint.account_name}'s balance rose ${money(c.hint.amount)} on ${c.hint.on}, with no transaction of that size beside it`;
        push(`${what} looks like the bonus. ${look} Then ${record}`);
      } else if (!offer || checked) {
        // Nothing to look at: an offer no longer in the catalog has no dates to go by.
      } else if (paidBy && today > addDays(paidBy, LATE_AFTER_DAYS)) {
        push(
          `The bonus was due by ${paidBy} and hasn't shown. ${look} If it hasn't posted, ask the provider (chat or secure message), then ${record}`,
        );
      } else if (c.deadline_on && today >= addDays(c.deadline_on, -CHECK_FROM_DAYS)) {
        const ends = today > c.deadline_on ? "ended" : "ends";
        push(
          `The requirement ${ends} ${c.deadline_on}${c.state === "started" && c.deposited ? ` (${money(c.deposited)} of direct deposits seen so far)` : ""}, and the bonus is paid by ${paidBy ?? "the offer's paid-by day"}. ${look} Then ${record}`,
        );
      }
    } else if (c.state === "paid") {
      // Wound down once the offer no longer needs the account: its keep-open day, else its
      // paid-by day (the day the action's steps name too).
      const from =
        c.keep_until ??
        (offer && c.started_on ? addDays(c.started_on, offer.paid_by_day) : c.paid_on);
      if (from && addDays(from, -7) <= today)
        push(
          `It can be wound down from ${from}. If paychecks or bills still go there because it's where the owner banks, keep it and record_bonus closed with a note that it's kept. Otherwise check the offer's terms${offer ? ` (${offer.source_url})` : ""} for a fee or clawback on closing early, then move the money back, undo any paycheck split, close it with the owner's OK and record_bonus closed.`,
        );
    }
  }
  return out;
}
