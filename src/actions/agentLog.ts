import type { AgentDb } from "../mcp/agentDb.js";
import { ActionRefused, checkNote } from "./agentRun.js";

// The agent's activity log (decision 0020): everything the owner's agent did in Tidysum, from the
// audit log, for the Agent page. Each check-in Tidysum started (agent.woken .. agent.run_ended),
// every tool the agent called (reads are `agent.looked`, refusals `agent.refused`) and every change
// it made, with the reason it gave; with `everyone`, Tidysum's own changes and the owner's too.

/**
 * Besides everything an agent wrote: the check-ins Tidysum started and how each ended, and what
 * the screen checks found a page getting wrong or saw fixed (decision 0026), with problems an
 * agent reported closed by whoever fixed them.
 */
const RUN_EVENTS = [
  "agent.woken",
  "agent.run_ended",
  "screens.checked",
  "screens.problem_closed",
  // A linked broker's own MCP server Tidysum added to an agent (decision 0039).
  "agent.tool_added",
] as const;

/** What Tidysum itself and the owner changed, for the full view (not reminders or hand-offs). */
const OTHER_EVENTS = [
  "proposal.created",
  "proposal.approved",
  "proposal.approval_refused",
  "proposal.done",
  "proposal.confirmed",
  "proposal.dismissed",
  "proposal.unapproved",
  "proposal.snoozed",
  "proposal.started_early",
  "proposal.withdrawn",
  "proposal.revised",
  "proposal.refreshed",
  "proposal.waiting",
  "suggestion.sale_dropped",
  "misallocation.found",
  "misallocation.resolved",
  "misallocation.dismissed",
  "misallocation.undismissed",
  "card.added",
  "card.restored",
  "card.removed",
  "card.identified",
  "credit.report_recorded",
  "owner.note_closed",
  // The owner stopping a watch, and Tidysum telling them one happened (decision 0041).
  "watch.stopped",
  "watch.told",
  // The owner setting, changing or ending a reminder, and Tidysum telling them of one (decision 0046).
  "reminder.added",
  "reminder.changed",
  "reminder.done",
  "reminder.dropped",
  "reminder.told",
  "account.job_set",
  "recurring.reviewed",
  "autopay.source_recorded",
  "payee.filed",
  "payment.filed",
  "upcoming.added",
  "upcoming.removed",
  // Steps ticked on the Actions page, and runs marked "can't finish" there.
  "action.step_done",
  "action.step_undone",
  "action.stopped",
] as const;

export const LOG_PAGE = 400;

export interface AgentLogEvent {
  id: number;
  at: string;
  /** "tidysum", "admin" (the owner) or "mcp:<client>" (the owner's agent). */
  actor: string;
  event: string;
  proposal_id: string | null;
  /**
   * What the event is about, in its own words: the action's title, the finding, the card, the
   * account, or the owner's note. Agent-written text: untrusted, show it as data.
   */
  title: string | null;
  category: string | null;
  step: number | null;
  /** The reason or note the agent gave. Untrusted. */
  note: string | null;
  until: string | null;
  /** The event's own fields, without the evidence snapshots a proposal keeps. Untrusted. */
  data: Record<string, unknown>;
  /** For actions.ordered: the titles of the actions it put in order, first first. Untrusted. */
  ordered: string[] | null;
}

export interface AgentLog {
  events: AgentLogEvent[];
  /** More, older events exist: ask again with `before` set to the last one's id. */
  more: boolean;
  /** The last time any agent called Tidysum, read or write. */
  last_seen: string | null;
}

/** A reminder's name as event `e` left it: the last one it was given, null if it never changed. */
export const REMINDER_NAME = `(select c.data->>'what' from audit_event c
  where c.event = 'reminder.changed' and c.data->>'id' = n.id::text and c.data->>'what' is not null
    and c.id <= e.id order by c.id desc limit 1)`;

/**
 * The newest events first, `LOG_PAGE` at a time, older than event `before` when given. Runs as
 * tidysum_agent, so row-level security keeps it to the owner's own events.
 */
export async function agentLog(
  db: AgentDb,
  opts: {
    before?: number;
    everyone?: boolean;
    limit?: number;
    /** Catalog product and card names by id, for the rates the agent checked. */
    productNames?: Map<string, string>;
  } = {},
): Promise<AgentLog> {
  const limit = opts.limit ?? LOG_PAGE;
  const events = opts.everyone ? [...RUN_EVENTS, ...OTHER_EVENTS] : [...RUN_EVENTS];
  const { rows } = await db.query<
    Omit<AgentLogEvent, "ordered" | "id" | "at"> & { id: string | number; at: string }
  >(
    `select e.id, e.at, e.actor, e.event, e.proposal_id,
        coalesce(
          p.title, m.summary, e.data->>'card_name', n.data->>'text',
          case when n.event = 'reminder.added' then ${REMINDER_NAME} end, n.data->>'what',
          case when e.event in ('watch.added', 'reminder.added') then e.data->>'what' end,
          a.name, e.data->>'merchant', e.data->>'product_id', pr.data->>'text', e.data->>'label',
          case when e.event = 'screens.problem' then e.data->>'text' end
        ) as title,
        coalesce(p.category, m.category) as category,
        case when jsonb_typeof(e.data->'step') = 'number' then (e.data->>'step')::int end as step,
        coalesce(e.data->>'note', e.data->>'reason', e.data->>'error') as note,
        e.data->>'until' as until,
        e.data - 'evidence' - 'validation' - 'actions' as data
       from audit_event e
       left join proposal p on p.id = e.proposal_id
       left join misallocation m
         on e.proposal_id is null and m.id::text = e.data->>'misallocation_id'
       left join audit_event n
         on ((e.event in ('owner.note_update', 'owner.note_closed') and n.event = 'owner.note')
          or (e.event in ('watch.checked', 'watch.stopped', 'watch.told')
              and n.event = 'watch.added')
          or (e.event in ('reminder.changed', 'reminder.done', 'reminder.dropped', 'reminder.told')
              and n.event = 'reminder.added'))
        and n.id::text = e.data->>'id'
       left join audit_event pr
         on e.event = 'screens.problem_closed' and pr.event = 'screens.problem'
        and pr.id::text = e.data->>'id'
       left join account a
         on e.event = 'account.job_set' and a.id::text = e.data->>'account_id'
      where (e.actor like 'mcp:%' or e.event = any($1))
        and ($2::bigint is null or e.id < $2)
      order by e.id desc
      limit $3`,
    [events, opts.before ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);

  // An order is a list of ids: show the actions' titles, as they read now.
  const ids = new Set<string>();
  for (const r of page) {
    if (r.event === "actions.ordered" && Array.isArray(r.data.ids)) {
      for (const id of r.data.ids) if (typeof id === "string") ids.add(id);
    }
  }
  const titles = new Map<string, string>();
  if (ids.size) {
    const { rows: found } = await db.query<{ id: string; title: string }>(
      "select id::text, title from proposal where id::text = any($1)",
      [[...ids]],
    );
    for (const f of found) titles.set(f.id, f.title);
  }

  const { rows: seen } = await db.query<{ at: string | null }>(
    "select max(at) as at from audit_event where actor like 'mcp:%'",
  );

  return {
    events: page.map((r) => ({
      ...r,
      title:
        r.event === "fact.checked" && typeof r.data.product_id === "string"
          ? (opts.productNames?.get(r.data.product_id) ?? r.title)
          : r.title,
      id: Number(r.id),
      at: new Date(r.at).toISOString(),
      ordered:
        r.event === "actions.ordered" && Array.isArray(r.data.ids)
          ? r.data.ids.map((id) => titles.get(String(id)) ?? "An action no longer listed")
          : null,
    })),
    more: rows.length > limit,
    last_seen: seen[0]?.at ? new Date(seen[0].at).toISOString() : null,
  };
}

/** The longest work report, in characters. */
export const WORK_MAX = 1000;

/**
 * What an agent did for the owner outside Tidysum (in their browser, at a bank, in another app):
 * one plain report, so the Agent page's history shows the work, not only Tidysum's tool calls.
 * Checked like every agent note: no codes or account numbers. `where` names the site or app.
 */
export function workReport(input: { text: string; where?: string | null }): {
  note: string;
  where: string | null;
} {
  const note = checkNote(input.text);
  if (!note) throw new ActionRefused("Say what you did.");
  if (note.length > WORK_MAX) throw new ActionRefused(`Keep it under ${WORK_MAX} characters.`);
  const where = checkNote(input.where)?.slice(0, 80) ?? null;
  return { note, where };
}

/** Saves a work report as the calling agent (`mcp:<client>`). Runs as tidysum_proposer. */
export async function logWork(
  proposer: AgentDb,
  input: { text: string; where?: string | null },
  actor: string,
): Promise<{ logged: true; at: string }> {
  const data = workReport(input);
  // The proposer can insert audit events but not read them back.
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'agent.worked', null, $2)`,
    [actor, data],
  );
  return { logged: true, at: new Date().toISOString() };
}
