import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditEvent } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { ActionRefused, checkNote } from "./agentRun.js";
import type { Notify } from "./schedule.js";

// Watches (decision 0041): something the owner is waiting for that only a look outside Tidysum can
// tell, like "my 401(k) provider's site is back after its outage" or "the card I want takes
// applications again". The owner asks their agent in its own app; the agent starts a watch with
// add_watch, and each daily check-in looks once (check_watch) and stays quiet while nothing has
// changed. The check that finds it happened ends the watch, and Tidysum tells the owner with a
// notification. The Agent page lists what is being watched, and the owner can stop one there.
// Watches and checks are audit events, so they're kept like everything else.

/** The longest watch or check, in characters. */
export const WATCH_MAX = 1000;

/** How many watches can be open at once: each is a look at every check-in. */
export const WATCHES_OPEN_MAX = 20;

/** How many of a watch's latest checks it carries: it can be checked every day for months. */
const CHECKS_SHOWN = 5;

/** How long a watch that ended stays on the Agent page and in list_watches, in days. */
const ENDED_DAYS = 14;

/**
 * A watch looked at in the last this many hours isn't due again: once a day, by the clock rather
 * than the calendar, so a look at 5 PM doesn't count for tomorrow morning's check-in in any time
 * zone, and a check-in a little earlier than yesterday's still looks.
 */
const LOOK_HOURS = 20;

export interface WatchCheck {
  at: string;
  /** The agent that looked, e.g. "mcp:claude-code". */
  actor: string;
  /** What it found. Agent text: show it as data. */
  text: string;
  /** The thing it watches for has happened: the check ended the watch. */
  happened: boolean;
}

export interface Watch {
  /** The watch's audit event id. */
  id: number;
  at: string;
  /** The agent that started it. */
  started_by: string;
  /** What the owner is waiting for, in their words. */
  what: string;
  /** How to check: the pages to open, what to look for. */
  how: string;
  /** What to do once it happens, beyond telling the owner. */
  afterwards: string | null;
  /** watching until a check finds it happened, or someone stops it. */
  state: "watching" | "happened" | "stopped";
  /** The latest checks, oldest first. */
  checks: WatchCheck[];
  checks_total: number;
  last_checked: string | null;
  /** Open and not looked at in the last 20 hours: the next check-in looks. */
  due: boolean;
  ended_at: string | null;
  /** Why it was stopped, and by whom ("admin" is the owner). */
  stopped: { by: string; why: string | null } | null;
  /** Tidysum told the owner it happened (a notification). */
  told: boolean;
}

function checkText(text: string | undefined, empty: string): string {
  const body = checkNote(text);
  if (!body) throw new ActionRefused(empty);
  if (body.length > WATCH_MAX) throw new ActionRefused(`Keep it under ${WATCH_MAX} characters.`);
  return body;
}

const sameWords = (a: string, b: string) =>
  a.toLowerCase().replace(/\s+/g, " ") === b.toLowerCase().replace(/\s+/g, " ");

/**
 * The owner's watches, newest first: open ones and ones that ended in the last two weeks, with
 * their latest checks. Runs as tidysum_agent (row
 * security keeps it to the owner's own) or, with a user id, as the admin connection.
 */
export async function listWatches(
  db: Pick<AgentDb, "query">,
  opts: { all?: boolean; now?: Date } = {},
): Promise<Watch[]> {
  const now = opts.now ?? new Date();
  const { rows: started } = await db.query<{
    id: string;
    at: Date;
    actor: string;
    what: string;
    how: string;
    afterwards: string | null;
  }>(
    `select id, at, actor, data->>'what' as what, data->>'how' as how, data->>'afterwards' as afterwards
       from audit_event where event = 'watch.added' order by id desc limit 200`,
  );
  if (!started.length) return [];
  const { rows: after } = await db.query<{
    at: Date;
    actor: string;
    event: string;
    watch_id: string;
    text: string | null;
    happened: boolean | null;
  }>(
    `select at, actor, event, data->>'id' as watch_id,
            coalesce(data->>'text', data->>'why') as text,
            (data->>'happened')::boolean as happened
       from audit_event
      where event in ('watch.checked', 'watch.stopped', 'watch.told')
        and (data->>'id')::bigint = any($1::bigint[])
      order by id`,
    [started.map((w) => Number(w.id))],
  );
  const cutoff = now.getTime() - ENDED_DAYS * 86_400_000;
  const watches: Watch[] = [];
  for (const w of started) {
    const id = Number(w.id);
    const mine = after.filter((e) => Number(e.watch_id) === id);
    const checks = mine
      .filter((e) => e.event === "watch.checked")
      .map((e) => ({
        at: new Date(e.at).toISOString(),
        actor: e.actor,
        text: e.text ?? "",
        happened: e.happened === true,
      }));
    // Whichever ended it first: a stop and a look can meet, and the later one doesn't count.
    const end = mine.find(
      (e) => e.event === "watch.stopped" || (e.event === "watch.checked" && e.happened === true),
    );
    const hit = end?.event === "watch.checked" ? end : undefined;
    const stop = end?.event === "watch.stopped" ? end : undefined;
    const state = hit ? "happened" : stop ? "stopped" : "watching";
    const endedAt = end ? new Date(end.at).toISOString() : null;
    if (!opts.all && endedAt && Date.parse(endedAt) < cutoff) continue;
    const last = checks.at(-1);
    watches.push({
      id,
      at: new Date(w.at).toISOString(),
      started_by: w.actor,
      what: w.what,
      how: w.how,
      afterwards: w.afterwards || null,
      state,
      checks: checks.slice(-CHECKS_SHOWN),
      checks_total: checks.length,
      last_checked: last?.at ?? null,
      due:
        state === "watching" &&
        (!last || now.getTime() - Date.parse(last.at) >= LOOK_HOURS * 3_600_000),
      ended_at: endedAt,
      stopped: stop ? { by: stop.actor, why: stop.text || null } : null,
      told: mine.some((e) => e.event === "watch.told"),
    });
  }
  return watches;
}

/** The agent starts watching for something the owner is waiting for. Runs as tidysum_proposer. */
export async function addWatch(
  db: AgentDb,
  proposer: AgentDb,
  input: { what: string; how: string; afterwards?: string | undefined },
  actor: string,
): Promise<Watch> {
  const what = checkText(input.what, "Say what the owner is waiting for.");
  const how = checkText(input.how, "Say how to check: the pages to open and what to look for.");
  const afterwards = input.afterwards === undefined ? null : checkNote(input.afterwards);
  if (afterwards && afterwards.length > WATCH_MAX) {
    throw new ActionRefused(`Keep afterwards under ${WATCH_MAX} characters.`);
  }
  const open = (await listWatches(db)).filter((w) => w.state === "watching");
  const twin = open.find((w) => sameWords(w.what, what));
  if (twin) {
    throw new ActionRefused(
      `You're already watching for that (watch ${twin.id}). Change how by stopping it and starting a new one.`,
    );
  }
  if (open.length >= WATCHES_OPEN_MAX) {
    throw new ActionRefused(
      `${WATCHES_OPEN_MAX} watches are open, the most there can be: stop one that no longer matters first.`,
    );
  }
  // The proposer can insert audit events but not read them back, so it takes the id first.
  const { rows } = await proposer.query<{ id: string }>(
    "select nextval('audit_event_id_seq') as id",
  );
  const id = Number(rows[0]?.id);
  await proposer.query(
    `insert into audit_event (id, user_id, actor, event, proposal_id, data)
     values ($1, tidysum_session_user(), $2, 'watch.added', null, $3)`,
    [id, actor, { what, how, ...(afterwards ? { afterwards } : {}) }],
  );
  const watch = (await listWatches(db)).find((w) => w.id === id);
  if (!watch) throw new Error("watch not saved");
  return watch;
}

async function openWatch(db: AgentDb, id: number): Promise<Watch> {
  const watch = (await listWatches(db, { all: true })).find((w) => w.id === id);
  if (!watch) throw new ActionRefused("No watch with that id. Use the ids from list_watches.");
  if (watch.state === "happened") {
    throw new ActionRefused("That watch has ended: what it watched for happened.");
  }
  if (watch.state === "stopped") {
    throw new ActionRefused(
      "That watch was stopped. If the owner still wants it, start it again with add_watch.",
    );
  }
  return watch;
}

/**
 * The agent records one look: what it found, and whether the thing has happened. happened ends
 * the watch, and Tidysum's next hourly pass tells the owner.
 */
export async function checkWatch(
  db: AgentDb,
  proposer: AgentDb,
  input: { id: number; text: string; happened: boolean },
  actor: string,
): Promise<Watch> {
  const text = checkText(input.text, "Write what you found.");
  await openWatch(db, input.id);
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'watch.checked', null, $2)`,
    [actor, { id: input.id, text, happened: input.happened === true }],
  );
  const watch = (await listWatches(db, { all: true })).find((w) => w.id === input.id);
  if (!watch) throw new Error("watch not found");
  return watch;
}

/** The agent stops a watch: the owner no longer needs it, or it can't be checked. */
export async function stopWatchAsAgent(
  db: AgentDb,
  proposer: AgentDb,
  input: { id: number; why: string },
  actor: string,
): Promise<Watch> {
  const why = checkText(input.why, "Say why you're stopping it.");
  await openWatch(db, input.id);
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'watch.stopped', null, $2)`,
    [actor, { id: input.id, why }],
  );
  const watch = (await listWatches(db, { all: true })).find((w) => w.id === input.id);
  if (!watch) throw new Error("watch not found");
  return watch;
}

/** The owner stops a watch on the Agent page. False when there is no such open watch. */
export async function stopWatch(db: Db, userId: string, id: number): Promise<boolean> {
  const [added] = await db
    .select({ id: auditEvent.id })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        eq(auditEvent.id, id),
        eq(auditEvent.event, "watch.added"),
      ),
    );
  if (!added) return false;
  const after = await db
    .select({ event: auditEvent.event, data: auditEvent.data })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        inArray(auditEvent.event, ["watch.stopped", "watch.checked"]),
      ),
    );
  const ended = after.some((e) => {
    const d = e.data as { id?: number; happened?: boolean } | null;
    return d?.id === id && (e.event === "watch.stopped" || d.happened === true);
  });
  if (ended) return false;
  await db
    .insert(auditEvent)
    .values({ userId, actor: "admin", event: "watch.stopped", proposalId: null, data: { id } });
  return true;
}

/** The longest notification body, in characters: macOS shows about this much. */
const TOLD_MAX = 240;

/**
 * Tells the owner, once, about each watch a check found happened in the last two weeks: part of
 * Tidysum's hourly pass. A watch stopped before that look isn't told. Returns the ids it told about.
 */
export async function tellWatches(
  db: Db,
  userId: string,
  notify: Notify,
  now = new Date(),
): Promise<number[]> {
  const events = await db
    .select({ at: auditEvent.at, event: auditEvent.event, data: auditEvent.data })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        inArray(auditEvent.event, ["watch.checked", "watch.stopped", "watch.told"]),
      ),
    )
    .orderBy(asc(auditEvent.id));
  const ended = new Map<number, { happened: boolean; at: Date; text: string }>();
  const told = new Set<number>();
  for (const e of events) {
    const d = e.data as { id?: number; text?: string; happened?: boolean } | null;
    if (typeof d?.id !== "number") continue;
    if (e.event === "watch.told") told.add(d.id);
    else if (!ended.has(d.id) && (e.event === "watch.stopped" || d.happened === true)) {
      ended.set(d.id, { happened: e.event === "watch.checked", at: e.at, text: d.text ?? "" });
    }
  }
  const since = now.getTime() - ENDED_DAYS * 86_400_000;
  const out: number[] = [];
  for (const [id, end] of ended) {
    if (!end.happened || told.has(id) || end.at.getTime() < since) continue;
    // Recorded first: a notification that fails is better missed than repeated every hour.
    await db
      .insert(auditEvent)
      .values({ userId, actor: "tidysum", event: "watch.told", proposalId: null, data: { id } });
    const body = end.text.length > TOLD_MAX ? `${end.text.slice(0, TOLD_MAX - 1)}…` : end.text;
    await notify("Tidysum: what you were waiting for", body);
    out.push(id);
  }
  return out;
}
