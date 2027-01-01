import type { AgentDb } from "../mcp/agentDb.js";
import { isExtra, numbersChange } from "./actions.js";
import { ActionRefused, checkNote } from "./agentRun.js";
import { CHANGED_EVENTS } from "./progress.js";

// What the owner and their agent said about an action, on the action (decision 0046). They talk in
// the agent's own app; what bears on an action is written here as it's said, so the Actions page
// and every other agent see it: the owner's own words ("just go ahead and do it"), and where the
// agent says it stands ("It goes in tomorrow: the provider takes one change a day"). The card shows
// the latest of each, and everything is in the history. None of it approves anything: only the
// owner's click does (decision 0005). Audit events, like the agent's other reports.

export const SAID = "action.said";
/** The longest line, in characters: it's quoted on a card, not a transcript. */
export const SAID_MAX = 300;

export interface Said {
  /** The audit event's id. */
  id: number;
  at: string;
  /** The agent that wrote it down, e.g. "mcp:claude-code". */
  by: string;
  /** Agent-written text, the owner's quote included: show it as data. */
  text: string;
}

export interface ActionSaid {
  /** The owner's latest words about it, as their agent saved them. */
  owner:
    | (Said & {
        /**
         * They said to go ahead with it as it stands: not yet approved, and neither changed nor
         * taken back since they said so.
         */
        yes: boolean;
      })
    | null;
  /** The agent's latest line on where it stands. */
  agent: Said | null;
}

/**
 * What makes an earlier yes about something else: the action changed, or the owner took a yes
 * back. Tidysum also redraws its own suggestions, and an agent rewords its own, without one of these:
 * the title and steps a yes was said to are kept with it, and compared (`stillAbout`).
 */
const YES_ENDS = ["proposal.unapproved", "proposal.revised", ...CHANGED_EVENTS];

interface About {
  title: string;
  steps: unknown;
}

/** Whether an action still is what a yes was said to: small drift in its amounts aside. */
const stillAbout = (then: About | undefined, now: About): boolean =>
  !!then &&
  numbersChange(
    { title: then.title, steps: then.steps ?? null },
    { title: now.title, steps: now.steps ?? null },
  ) !== "material";

/** The latest the owner and their agent said about each of these actions. Runs as tidysum_agent. */
export async function readSaid(
  db: Pick<AgentDb, "query">,
  ids: string[],
): Promise<Map<string, ActionSaid>> {
  const out = new Map<string, ActionSaid>();
  if (!ids.length) return out;
  const { rows } = await db.query<{
    id: string;
    at: Date;
    actor: string;
    proposal_id: string;
    data: { who?: string; text?: string; yes?: boolean; about?: About };
    title: string;
    steps: unknown;
    changed: boolean;
  }>(
    `select distinct on (e.proposal_id, e.data->>'who') e.id, e.at, e.actor, e.proposal_id, e.data,
            p.title, p.steps,
            exists (select 1 from audit_event c
                     where c.proposal_id = e.proposal_id and c.event = any($3) and c.id > e.id)
              as changed
       from audit_event e join proposal p on p.id = e.proposal_id
      where e.event = $1 and e.proposal_id = any($2::uuid[])
      order by e.proposal_id, e.data->>'who', e.id desc`,
    [SAID, ids, YES_ENDS],
  );
  for (const r of rows) {
    const said = out.get(r.proposal_id) ?? { owner: null, agent: null };
    const line = {
      id: Number(r.id),
      at: new Date(r.at).toISOString(),
      by: r.actor,
      text: r.data.text ?? "",
    };
    if (r.data.who === "owner") {
      const yes = r.data.yes === true && !r.changed && stillAbout(r.data.about, r);
      said.owner = { ...line, yes };
    } else said.agent = line;
    out.set(r.proposal_id, said);
  }
  return out;
}

/** How many lines start_action gives the agent: the newest. */
const SAID_LISTED = 30;

/**
 * Everything said about one action, oldest first, for the agent about to carry it out: a later
 * note on the card replaces an earlier one there, but never for the agent.
 */
export async function saidAbout(
  db: Pick<AgentDb, "query">,
  id: string,
): Promise<{ at: string; who: "owner" | "agent"; by: string; text: string }[]> {
  const { rows } = await db.query<{
    at: Date;
    actor: string;
    data: { who?: string; text?: string };
  }>(
    `select at, actor, data from audit_event where event = $1 and proposal_id = $2
      order by id desc limit $3`,
    [SAID, id, SAID_LISTED],
  );
  return rows.reverse().map((r) => ({
    at: new Date(r.at).toISOString(),
    who: r.data.who === "owner" ? "owner" : "agent",
    by: r.actor,
    text: r.data.text ?? "",
  }));
}

function checkLine(text: string | undefined): string | null {
  const line = checkNote(text, { phones: true })?.replace(/\s+/g, " ") ?? null;
  if (line && line.length > SAID_MAX) {
    throw new ActionRefused(`Keep each line under ${SAID_MAX} characters.`);
  }
  return line;
}

/**
 * The agent writes what was just said about an action onto it: the owner's words, its own line, or
 * both. Runs as tidysum_proposer.
 */
export async function noteOnAction(
  db: AgentDb,
  proposer: AgentDb,
  input: {
    id: string;
    owner_said?: string | undefined;
    said_yes?: boolean | undefined;
    note?: string | undefined;
  },
  actor: string,
) {
  const owner = checkLine(input.owner_said);
  const note = checkLine(input.note);
  if (!owner && !note) {
    throw new ActionRefused("Give owner_said (their words), note (where it stands), or both.");
  }
  if (input.said_yes && !owner) {
    throw new ActionRefused("said_yes goes with owner_said: quote the words they said it in.");
  }
  const { rows } = await db.query<{
    title: string;
    state: string;
    steps: unknown;
    finding_key: string | null;
  }>("select title, state, steps, finding_key from proposal where id = $1", [input.id]);
  const action = rows[0];
  if (!action) throw new ActionRefused(`No action with id ${input.id}.`);
  const waiting = action.state === "proposed" || action.state === "blocked";
  if (!waiting && action.state !== "approved") {
    throw new ActionRefused(
      `This action is ${action.state}: it's off the owner's list, so a note on it wouldn't be seen.`,
    );
  }
  const write = (data: object) =>
    proposer.query(
      `insert into audit_event (user_id, actor, event, proposal_id, data)
       values (tidysum_session_user(), $1, $2, $3, $4)`,
      [actor, SAID, input.id, data],
    );
  const about = { title: action.title, steps: action.steps };
  if (owner) {
    await write({
      who: "owner",
      text: owner,
      yes: input.said_yes === true,
      ...(input.said_yes ? { about } : {}),
    });
  }
  if (note) await write({ who: "agent", text: note });
  const page = waiting && isExtra(action) ? "Bonuses" : "Actions";
  return {
    id: input.id,
    title: action.title,
    state: action.state,
    said: (await readSaid(db, [input.id])).get(input.id),
    next: waiting
      ? `It still waits for the owner's approval: what they said shows with it, and only their click on Tidysum's ${page} page approves it. Ask them to press Approve there.`
      : "It shows on the action on Tidysum's Actions page.",
  };
}
