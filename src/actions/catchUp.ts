import { decisionsOf, readInstructions } from "../instructions/instructions.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { type Action, listActions, localDay } from "./actions.js";
import { REMINDER_NAME } from "./agentLog.js";
import { listNotes } from "./notes.js";
import { listReminders } from "./reminders.js";
import { listWatches } from "./watches.js";

// Where things stand between the owner and their agents, in one call (decision 0046). An agent's
// own memory of a chat is only its side: the owner also approves, declines and ticks things on
// Tidysum's pages, and other agents work beside it. So each conversation about the owner's money
// starts from here, and ends with whatever was new written back.

/** How many days back `changed` goes when the agent doesn't say. */
export const CATCH_UP_DAYS = 7;
const DECISIONS_SHOWN = 15;
const CHANGES_SHOWN = 50;

/** What the owner does on Tidysum's own pages that an agent wouldn't know of otherwise. */
const OWNER_EVENTS: Record<string, string> = {
  "proposal.approved": "approved",
  "proposal.unapproved": "withdrew their approval",
  "proposal.dismissed": "said no thanks",
  "proposal.done": "marked it done",
  "proposal.started_early": "moved it up to today",
  "action.step_done": "ticked a step",
  "action.step_undone": "unticked a step",
  "action.stopped": "couldn't finish it",
  "reminder.added": "set a reminder",
  "reminder.changed": "changed a reminder",
  "reminder.done": "did what a reminder was for",
  "reminder.dropped": "dropped a reminder",
  "watch.stopped": "stopped a watch",
  "owner.note_closed": "marked a note done",
};

const brief = (a: Action) => ({
  id: a.id,
  title: a.headline ?? a.title,
  ...(a.headline ? { about: a.title } : {}),
  ...(a.starts_on ? { starts_on: a.starts_on } : {}),
  ...(a.due_by ? { due_by: a.due_by } : {}),
  ...(a.progress ? { status: a.progress.status } : {}),
  ...(a.said?.owner || a.said?.agent ? { said: a.said } : {}),
});

const WRITE_BACK =
  "Before you end your turn, put what was new in this chat into Tidysum: a decision or standing wish " +
  "with record_decision, words about one action with note_on_action, something to remind the owner of " +
  "with add_reminder, something to keep an eye on with add_watch, a worry, plan or fact with " +
  "save_owner_note, work you did outside Tidysum with log_work.";

export async function catchUp(
  db: AgentDb,
  today: string,
  opts: { since?: string | undefined; now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const since = opts.since ?? localDay(new Date(now.getTime() - CATCH_UP_DAYS * 86_400_000));
  const names = Object.keys(OWNER_EVENTS);
  const [instructions, actions, reminders, watches, notes, changed, recorded] = await Promise.all([
    readInstructions(db),
    listActions(db, today),
    listReminders(db, { now }),
    listWatches(db, { now }),
    listNotes(db),
    db.query<{
      at: Date;
      event: string;
      title: string | null;
      why: string | null;
    }>(
      `select e.at, e.event,
              coalesce(p.title, case when n.event = 'reminder.added' then ${REMINDER_NAME} end,
                       n.data->>'what', n.data->>'text', e.data->>'what') as title,
              coalesce(e.data->>'reason', e.data->>'note') as why
         from audit_event e
         left join proposal p on p.id = e.proposal_id
         left join audit_event n
           on e.proposal_id is null and n.id::text = e.data->>'id'
          and n.event in ('reminder.added', 'watch.added', 'owner.note')
        where e.actor = 'admin' and e.event = any($1) and e.at >= $2::date
        order by e.id desc limit $3`,
      [names, since, CHANGES_SHOWN],
    ),
    db.query<{ key: string; actor: string }>(
      `select distinct on (key) (data->>'on') || ': ' || (data->>'text') as key, actor
         from audit_event where event = 'instructions.decision' order by key, id desc`,
    ),
  ]);
  // Who wrote a decision down: an agent reports the owner's words, and the owner may have typed
  // a line themselves (no record of it then).
  const recordedBy = new Map(recorded.rows.map((r) => [r.key, r.actor]));
  return {
    today: localDay(now),
    decided:
      instructions.state === "ready"
        ? decisionsOf(instructions.markdown)
            .slice(-DECISIONS_SHOWN)
            .reverse()
            .map((d) => {
              const by = recordedBy.get(`${d.on}: ${d.text}`);
              return by ? { ...d, recorded_by: by } : d;
            })
        : [],
    owner_did_in_tidysum: {
      since,
      changes: changed.rows.map((r) => ({
        at: new Date(r.at).toISOString(),
        what: OWNER_EVENTS[r.event],
        about: r.title,
        ...(r.why ? { why: r.why } : {}),
      })),
    },
    waiting_for_approval: [...actions.queue, ...actions.extras].map(brief),
    in_progress: actions.in_progress.map(brief),
    scheduled: actions.scheduled.map(brief),
    reminders: reminders.map(({ told: _, saved_by: __, ...m }) => m),
    watching: watches
      .filter((w) => w.state === "watching")
      .map((w) => ({ id: w.id, what: w.what, last_checked: w.last_checked })),
    told_you: notes.filter((n) => n.open).map((n) => ({ id: n.id, at: n.at, text: n.text })),
    write_back: WRITE_BACK,
  };
}
