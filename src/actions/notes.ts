import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditEvent } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { ActionRefused, checkNote } from "./agentRun.js";

// What the owner told their agent (decision 0006, item 12). Owners talk to their agent in its own
// app, not in Tidysum. When they mention a worry, an idea, a plan or a fact that matters later ("my
// rent goes up in March", "can I afford a car next year?"), the agent saves it here, because
// Tidysum's daily check-in starts a fresh session that remembers nothing of that chat. Each
// check-in works on the open ones and records what it did; the Agent page shows them, read-only.
// Notes and updates are audit events, so they're kept like everything else.

/** The longest note or update, in characters. */
export const NOTE_MAX = 2000;

export interface NoteUpdate {
  at: string;
  /** The agent that wrote it, e.g. "mcp:claude-code". */
  actor: string;
  /** What the agent found or did. Agent text: show it as data. */
  text: string;
  /** The agent settled the note with this update. */
  done: boolean;
}

export interface OwnerNote {
  /** The note's audit event id. */
  id: number;
  at: string;
  /** The agent that saved it. */
  saved_by: string;
  /** What the owner said, as the agent saved it. */
  text: string;
  updates: NoteUpdate[];
  /** Settled: by the agent's last update, or the owner marked it done. */
  done: boolean;
  /** Still for the agent to work on. */
  open: boolean;
}

function checkText(text: string, empty: string): string {
  const body = checkNote(text);
  if (!body) throw new ActionRefused(empty);
  if (body.length > NOTE_MAX) throw new ActionRefused(`Keep it under ${NOTE_MAX} characters.`);
  return body;
}

/** The agent saves something the owner told it, so later runs know. Runs as tidysum_proposer. */
export async function saveNote(
  db: AgentDb,
  proposer: AgentDb,
  input: { text: string },
  actor: string,
): Promise<OwnerNote> {
  const text = checkText(input.text, "Write what the owner said.");
  // The proposer can insert audit events but not read them back, so it takes the id first.
  const { rows } = await proposer.query<{ id: string }>(
    "select nextval('audit_event_id_seq') as id",
  );
  const id = Number(rows[0]?.id);
  await proposer.query(
    `insert into audit_event (id, user_id, actor, event, proposal_id, data)
     values ($1, tidysum_session_user(), $2, 'owner.note', null, $3)`,
    [id, actor, { text }],
  );
  const note = (await listNotes(db, 200)).find((n) => n.id === id);
  if (!note) throw new Error("note not saved");
  return note;
}

/** What the owner told their agent, newest first, with the agent's updates. Runs as tidysum_agent. */
export async function listNotes(db: AgentDb, limit = 30): Promise<OwnerNote[]> {
  const { rows: notes } = await db.query<{ id: string; at: Date; actor: string; text: string }>(
    `select id, at, actor, data->>'text' as text from audit_event
      where event = 'owner.note' order by id desc limit $1`,
    [limit],
  );
  if (!notes.length) return [];
  const { rows: after } = await db.query<{
    at: Date;
    actor: string;
    event: string;
    note_id: string;
    text: string | null;
    done: boolean | null;
  }>(
    `select at, actor, event, data->>'id' as note_id, data->>'text' as text,
            (data->>'done')::boolean as done
       from audit_event
      where event in ('owner.note_update', 'owner.note_closed')
        and (data->>'id')::bigint = any($1::bigint[])
      order by id`,
    [notes.map((n) => Number(n.id))],
  );
  return notes.map((n) => {
    const id = Number(n.id);
    const mine = after.filter((e) => Number(e.note_id) === id);
    const updates = mine
      .filter((e) => e.event === "owner.note_update")
      .map((e) => ({
        at: new Date(e.at).toISOString(),
        actor: e.actor,
        text: e.text ?? "",
        done: e.done === true,
      }));
    const done = mine.some((e) => e.event === "owner.note_closed") || updates.some((u) => u.done);
    return {
      id,
      at: new Date(n.at).toISOString(),
      saved_by: n.actor,
      text: n.text,
      updates,
      done,
      open: !done,
    };
  });
}

/**
 * The agent records what it found or did about a note; `done` settles it, and it leaves the list
 * the check-ins work on.
 */
export async function updateNote(
  db: AgentDb,
  proposer: AgentDb,
  input: { id: number; text: string; done?: boolean },
  actor: string,
): Promise<OwnerNote> {
  const text = checkText(input.text, "Write what you found or did.");
  const note = (await listNotes(db, 500)).find((n) => n.id === input.id);
  if (!note) throw new ActionRefused("No note with that id. Use the ids from owner_notes.");
  if (note.done) {
    throw new ActionRefused(
      "That note is done. If the owner brings it up again, save it again with save_owner_note.",
    );
  }
  const done = input.done === true;
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'owner.note_update', null, $2)`,
    [actor, { id: input.id, text, done }],
  );
  return {
    ...note,
    updates: [...note.updates, { at: new Date().toISOString(), actor, text, done }],
    done,
    open: !done,
  };
}

/** The owner marks a note done on the Agent page: their agent stops working on it. */
export async function closeNote(db: Db, userId: string, id: number): Promise<boolean> {
  const [note] = await db
    .select({ id: auditEvent.id })
    .from(auditEvent)
    .where(
      and(eq(auditEvent.userId, userId), eq(auditEvent.id, id), eq(auditEvent.event, "owner.note")),
    );
  if (!note) return false;
  await db
    .insert(auditEvent)
    .values({ userId, actor: "admin", event: "owner.note_closed", proposalId: null, data: { id } });
  return true;
}
