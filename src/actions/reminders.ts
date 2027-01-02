import type { Db } from "../db/client.js";
import { auditEvent } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { localDay } from "./actions.js";
import { ActionRefused, checkNote } from "./agentRun.js";
import type { Notify } from "./schedule.js";

// Reminders (decision 0046): something the owner does themselves on a day, and asked their agent to
// remind them of ("remind me to call my 401(k) provider at the end of January") or wrote down
// themselves on the Actions page. Asking for it is all the approval it needs: it moves no money and gives no agent any work, so it goes straight
// under Scheduled on the Actions page, and under For you once its day comes. Tidysum tells the
// owner then. Work for an agent is still an action, which the owner approves (schedule_action).
// Reminders are audit events, so they're kept like everything else.

/** The longest thing to do, in characters: it reads as a row's title. */
export const REMINDER_WHAT_MAX = 120;
/** The longest details or outcome, in characters. */
export const REMINDER_DETAILS_MAX = 2000;
/** How many can be open at once, so a runaway agent can't flood the page. */
export const REMINDERS_OPEN_MAX = 50;
/** When in the day Tidysum tells the owner, if they named no time. */
export const REMINDER_TIME = "09:00";
/** How long one that ended stays listed for agents, in days. */
const ENDED_DAYS = 14;

export interface Reminder {
  /** The reminder's audit event id. */
  id: number;
  at: string;
  /** The agent that saved it, or "admin" when the owner added it on the page. */
  saved_by: string;
  /** What to do, to the owner: "Call your 401(k) provider about the rollover". */
  what: string;
  /** What they need when the day comes: a phone number, the questions to ask. */
  details: string | null;
  /** The day, and the time Tidysum tells them, on this computer's clock. */
  on: string;
  time: string;
  /** scheduled until its day, then due until it's done or dropped. */
  state: "scheduled" | "due" | "done" | "dropped";
  /** What came of it, or why it was dropped. */
  outcome: string | null;
  ended_at: string | null;
  /** Tidysum told the owner, for the day it has now. */
  told: boolean;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const sameWords = (a: string, b: string) =>
  a.toLowerCase().replace(/\s+/g, " ") === b.toLowerCase().replace(/\s+/g, " ");

function checkWhat(text: string): string {
  const what = checkNote(text)?.replace(/\s+/g, " ");
  if (!what) throw new ActionRefused("Say what the owner wants to be reminded to do.");
  if (what.length > REMINDER_WHAT_MAX) {
    throw new ActionRefused(
      `Keep what under ${REMINDER_WHAT_MAX} characters, and put the rest in details.`,
    );
  }
  return what;
}

function checkDetails(text: string | undefined | null, name: string): string | null {
  const body = checkNote(text);
  if (body && body.length > REMINDER_DETAILS_MAX) {
    throw new ActionRefused(`Keep ${name} under ${REMINDER_DETAILS_MAX} characters.`);
  }
  return body;
}

function checkWhen(on: string, time: string | undefined, now: Date, earliest = localDay(now)) {
  // February 31 parses, as a day in March.
  const real = DAY.test(on) ? new Date(`${on}T00:00:00Z`) : null;
  if (!real || Number.isNaN(+real) || real.toISOString().slice(0, 10) !== on) {
    throw new ActionRefused("on must be a day, YYYY-MM-DD.");
  }
  if (time !== undefined && !TIME.test(time)) {
    throw new ActionRefused("time must be HH:MM, on a 24-hour clock.");
  }
  if (on < earliest) throw new ActionRefused(`${on} has already passed.`);
}

/**
 * The first day a reminder can have. `elsewhere`: the owner isn't at this computer (the hosted
 * service), so their today can still be this clock's yesterday.
 */
const firstDay = (now: Date, elsewhere = false) =>
  localDay(elsewhere ? new Date(now.getTime() - 86_400_000) : now);

interface Row {
  id: string;
  at: Date;
  actor: string;
  event: string;
  data: Record<string, unknown>;
}

/** Adds up a reminder's events, oldest first, as it stands now. */
function build(rows: Row[], now: Date): Reminder[] {
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  const today = localDay(now);
  const all = new Map<number, Reminder>();
  for (const r of rows) {
    const d = r.data ?? {};
    if (r.event === "reminder.added") {
      all.set(Number(r.id), {
        id: Number(r.id),
        at: new Date(r.at).toISOString(),
        saved_by: r.actor,
        what: String(d.what ?? ""),
        details: text(d.details),
        on: String(d.on ?? ""),
        time: text(d.time) ?? REMINDER_TIME,
        state: "scheduled",
        outcome: null,
        ended_at: null,
        told: false,
      });
      continue;
    }
    const m = all.get(Number(d.id));
    // Whichever ended it first counts: the owner and their agent can both close one.
    if (!m || m.ended_at) continue;
    if (r.event === "reminder.changed") {
      const when = `${m.on} ${m.time}`;
      if (text(d.what)) m.what = String(d.what);
      if ("details" in d) m.details = text(d.details);
      if (text(d.time)) m.time = String(d.time);
      if (text(d.on)) m.on = String(d.on);
      if (`${m.on} ${m.time}` !== when) m.told = false;
    } else if (r.event === "reminder.told") {
      // One moved while the owner was being told of its old day still has to tell them.
      if (d.on === m.on && d.time === m.time) m.told = true;
    } else {
      m.state = r.event === "reminder.done" ? "done" : "dropped";
      m.outcome = text(d.outcome);
      m.ended_at = new Date(r.at).toISOString();
    }
  }
  const list = [...all.values()];
  for (const m of list) if (!m.ended_at && m.on <= today) m.state = "due";
  return list.sort((a, b) => a.on.localeCompare(b.on) || a.time.localeCompare(b.time));
}

/**
 * The owner's reminders, soonest first: the open ones, and ones that ended in the last two weeks.
 * Runs as tidysum_agent, so row security keeps it to the owner's own.
 */
export async function listReminders(
  db: Pick<AgentDb, "query">,
  opts: { now?: Date } = {},
): Promise<Reminder[]> {
  const now = opts.now ?? new Date();
  const { rows } = await db.query<Row>(
    `select id, at, actor, event, data from audit_event
      where event in ('reminder.added', 'reminder.changed', 'reminder.told', 'reminder.done',
                      'reminder.dropped')
      order by id`,
  );
  const since = now.getTime() - ENDED_DAYS * 86_400_000;
  return build(rows, now).filter((m) => !m.ended_at || Date.parse(m.ended_at) >= since);
}

const isOpen = (m: Reminder) => m.state === "scheduled" || m.state === "due";

async function find(db: Pick<AgentDb, "query">, id: number, now: Date): Promise<Reminder> {
  const found = (await listReminders(db, { now })).find((m) => m.id === id);
  if (!found) throw new ActionRefused("No reminder with that id. catch_up lists them.");
  return found;
}

/** Who writes a reminder down: the owner's agent for them, or the owner on the Actions page. */
export interface ReminderWriter {
  owner: boolean;
  /** Adds an audit event and returns its id. */
  write(event: string, data: Record<string, unknown>): Promise<number>;
}

/** An agent's writer. Runs as tidysum_proposer. */
export const agentWriter = (proposer: AgentDb, actor: string): ReminderWriter => ({
  owner: false,
  async write(event, data) {
    // The proposer can insert audit events but not read them back, so it takes the id first.
    const { rows } = await proposer.query<{ id: string }>(
      "select nextval('audit_event_id_seq') as id",
    );
    const id = Number(rows[0]?.id);
    await proposer.query(
      `insert into audit_event (id, user_id, actor, event, proposal_id, data)
       values ($1, tidysum_session_user(), $2, $3, null, $4)`,
      [id, actor, event, data],
    );
    return id;
  },
});

/** The owner's writer, for the Actions page. */
export const ownerWriter = (db: Db, userId: string): ReminderWriter => ({
  owner: true,
  async write(event, data) {
    const [row] = await db
      .insert(auditEvent)
      .values({ userId, actor: "admin", event, proposalId: null, data })
      .returning({ id: auditEvent.id });
    return Number(row?.id);
  },
});

/** Saves a reminder the owner asked for, or wrote down themselves. */
export async function addReminder(
  db: AgentDb,
  by: ReminderWriter,
  input: {
    what: string;
    on: string;
    time?: string | undefined;
    details?: string | undefined;
  },
  opts: { now?: Date; elsewhere?: boolean } = {},
): Promise<Reminder> {
  const now = opts.now ?? new Date();
  const what = checkWhat(input.what);
  const details = checkDetails(input.details, "details");
  checkWhen(input.on, input.time, now, firstDay(now, opts.elsewhere));
  const open = (await listReminders(db, { now })).filter(isOpen);
  const twin = open.find((m) => m.on === input.on && sameWords(m.what, what));
  if (twin) {
    throw new ActionRefused(
      by.owner
        ? "You already have that reminder on that day."
        : `There is already a reminder for that on ${twin.on} (id ${twin.id}). Change it with update_reminder.`,
    );
  }
  if (open.length >= REMINDERS_OPEN_MAX) {
    throw new ActionRefused(`${REMINDERS_OPEN_MAX} reminders are open, the most there can be.`);
  }
  const id = await by.write("reminder.added", {
    what,
    on: input.on,
    ...(input.time ? { time: input.time } : {}),
    ...(details ? { details } : {}),
  });
  return find(db, id, now);
}

/**
 * Changes a reminder, by the owner or on their word: another day or other details, done with what
 * came of it, or dropped.
 */
export async function updateReminder(
  db: AgentDb,
  by: ReminderWriter,
  input: {
    id: number;
    what?: string | undefined;
    on?: string | undefined;
    time?: string | undefined;
    details?: string | undefined;
    status?: "done" | "dropped" | undefined;
    outcome?: string | undefined;
  },
  opts: { now?: Date; elsewhere?: boolean } = {},
): Promise<Reminder> {
  const now = opts.now ?? new Date();
  const was = await find(db, input.id, now);
  if (!isOpen(was)) throw new ActionRefused(`That reminder is already ${was.state}.`);
  const changes: Record<string, unknown> = {};
  if (input.what !== undefined) changes.what = checkWhat(input.what);
  if (input.details !== undefined) changes.details = checkDetails(input.details, "details");
  if (input.on !== undefined || input.time !== undefined) {
    // Only a day that moves has to be ahead: one already due can still get another time.
    if (input.on !== undefined && input.on !== was.on) {
      checkWhen(input.on, input.time, now, firstDay(now, opts.elsewhere));
    } else checkWhen(localDay(now), input.time, now);
    if (input.on !== undefined) changes.on = input.on;
    if (input.time !== undefined) changes.time = input.time;
  }
  const outcome = checkDetails(input.outcome, "outcome");
  if (outcome && !input.status) {
    throw new ActionRefused("outcome goes with status: done or dropped.");
  }
  if (!Object.keys(changes).length && !input.status) {
    throw new ActionRefused("Say what changed: what, on, time, details or status.");
  }
  const write = (event: string, data: object) => by.write(event, { id: input.id, ...data });
  if (Object.keys(changes).length) await write("reminder.changed", changes);
  if (input.status) await write(`reminder.${input.status}`, outcome ? { outcome } : {});
  return find(db, input.id, now);
}

/** The owner ends a reminder on the Actions page. False when there is no such open one. */
export async function endReminder(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  id: number,
  status: "done" | "dropped",
): Promise<boolean> {
  const open = (await listReminders(agentDb)).find((m) => m.id === id && isOpen(m));
  if (!open) return false;
  await ownerWriter(db, userId).write(`reminder.${status}`, { id });
  return true;
}

/**
 * Tells the owner, once, about each reminder whose day and time have come: called every minute by
 * `serve`, so it comes at the time they asked for. Returns the ids it told about.
 */
export async function tellReminders(
  db: Db,
  agentDb: AgentDb,
  userId: string,
  notify: Notify,
  now = new Date(),
): Promise<number[]> {
  const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const today = localDay(now);
  const out: number[] = [];
  for (const m of await listReminders(agentDb, { now })) {
    if (m.state !== "due" || m.told) continue;
    if (m.on === today && m.time > clock) continue;
    // Recorded first: a notification that fails is better missed than repeated every minute.
    await db.insert(auditEvent).values({
      userId,
      actor: "tidysum",
      event: "reminder.told",
      proposalId: null,
      data: { id: m.id, on: m.on, time: m.time },
    });
    await notify(
      "Tidysum reminder",
      m.details ? `${m.what}. The details are on the Actions page.` : m.what,
    );
    out.push(m.id);
  }
  return out;
}
