import type { AgentDb } from "../mcp/agentDb.js";
import { listActions } from "./actions.js";
import { ActionRefused } from "./agentRun.js";
import { agentPrompt, agentWork, localDay, runOutput } from "./schedule.js";

// Check-ins the owner's agent starts itself (decision 0031). Some agents run on a schedule of
// their own (a scheduled task in the agent's own app, a cron job in another harness) with the
// owner's chats and memory at hand, which a fresh session Tidysum starts can't have. That agent
// opens its check-in with start_check_in and closes it with finish_check_in: the same request
// Tidysum would give it, and the same history on the Agent page as a check-in Tidysum started.

/** The longest check-in summary, in characters: as much as Tidysum keeps of a run it started. */
export const SUMMARY_MAX = 6000;

/** How long a check-in stays open for finish_check_in: as long as the Agent page's history keeps one open. */
const OPEN_HOURS = 3;

export interface CheckInStarted {
  started_at: string;
  /** The owner's day it counts for. */
  day: string;
  /** The approved actions ready for the agent now, in order (todays_work). */
  action_ids: string[];
  /** What to do, step by step: the daily check-in request. */
  request: string;
}

const FINISH =
  "When you're done, call finish_check_in with that summary: I read it on Tidysum's Agent page.";

/**
 * Opens a check-in the agent started itself: the day's `agent.woken`, by "agent", as the calling
 * agent. Tidysum counts it as the day's check-in, so it doesn't start another of its own. Runs the
 * reads as tidysum_agent and the write as tidysum_proposer.
 */
export async function startCheckIn(
  db: AgentDb,
  proposer: AgentDb,
  actor: string,
  today: string,
  now = new Date(),
): Promise<CheckInStarted> {
  const work = agentWork(await listActions(db, today), now);
  const day = localDay(now);
  const action_ids = work.map((a) => a.id);
  await proposer.query(
    `insert into audit_event (user_id, at, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, $2, 'agent.woken', null, $3)`,
    [now, actor, { day, action_ids, by: "agent" }],
  );
  // Each action it takes up today, as a hand-over: Tidysum doesn't start another run on it today,
  // and the action's own log says the agent took it up.
  for (const id of action_ids) {
    await proposer.query(
      `insert into audit_event (user_id, at, actor, event, proposal_id, data)
       values (tidysum_session_user(), $1, $2, 'proposal.dispatched', $3, $4)`,
      [now, actor, id, { day, run: action_ids.length, by: "agent" }],
    );
  }
  return {
    started_at: now.toISOString(),
    day,
    action_ids,
    request: `${agentPrompt(work)} ${FINISH}`,
  };
}

/**
 * Closes the calling agent's open check-in with its summary, as the end of a run Tidysum started
 * reads (`agent.run_ended`): the Agent page shows it as what the agent said last time. Codes and
 * account numbers are masked, like a run's output.
 */
export async function finishCheckIn(
  db: AgentDb,
  proposer: AgentDb,
  input: { summary: string },
  actor: string,
  now = new Date(),
): Promise<{ finished: true; seconds: number }> {
  const output = runOutput(input.summary ?? "");
  if (!output)
    throw new ActionRefused("Write your summary: what you did and anything for the owner.");
  if (output.length > SUMMARY_MAX) {
    throw new ActionRefused(`Keep the summary under ${SUMMARY_MAX} characters.`);
  }
  const { rows } = await db.query<{ id: string; at: Date; action_ids: unknown }>(
    `select s.id, s.at, s.data->'action_ids' as action_ids
       from audit_event s
      where s.event = 'agent.woken' and s.actor = $1
        and s.at > $2::timestamptz - make_interval(hours => $3)
        and not exists (
          select 1 from audit_event e
           where e.event = 'agent.run_ended' and e.actor = $1 and e.id > s.id)
      order by s.id desc
      limit 1`,
    [actor, now, OPEN_HOURS],
  );
  const start = rows[0];
  if (!start) {
    throw new ActionRefused(
      `No check-in of yours is open: call start_check_in first, and finish it within ${OPEN_HOURS} hours.`,
    );
  }
  const startedAt = new Date(start.at);
  const seconds = Math.max(0, Math.round((now.getTime() - startedAt.getTime()) / 1000));
  await proposer.query(
    `insert into audit_event (user_id, at, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, $2, 'agent.run_ended', null, $3)`,
    [
      now,
      actor,
      {
        action_ids: Array.isArray(start.action_ids) ? start.action_ids : [],
        started_at: startedAt.toISOString(),
        seconds,
        ok: true,
        timed_out: false,
        exit_code: 0,
        output,
        by: "agent",
      },
    ],
  );
  return { finished: true, seconds };
}
