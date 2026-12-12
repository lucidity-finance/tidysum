import { and, eq } from "drizzle-orm";
import { ActionRefused, checkNote } from "../actions/agentRun.js";
import type { Db } from "../db/client.js";
import { auditEvent } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { PAGES } from "./checks.js";

// Problems the owner's agent found on the pages and couldn't fix with its own tools (decision
// 0026): a number that disagrees with another page or with what it knows, a row that still says
// what was true before, wording that asks the owner to do the agent's work. Each is an audit
// event, so the Agent page's history shows it; whoever fixes it (the agent once it can, or a
// change to Tidysum) closes it with what was done.
//
// Two kinds. Most are `code`: Tidysum works something out or words it wrong, and a change to
// Tidysum (its rules, its pages, its prompts) fixes it for everyone. A few are `data`: something
// about this owner's own data the agent can't put right with its tools (a bank that stopped
// sharing transactions, a fact only the owner knows), for the owner or the agent to settle. A
// data problem that keeps coming back is a code problem: Tidysum should handle it.

export const PROBLEM_PAGES = [...PAGES, "other"] as const;
export type ProblemPage = (typeof PROBLEM_PAGES)[number];

/** A stored problem's page; the Bonuses page was called Extras, so its old problems say so. */
function problemPage(page: string): ProblemPage {
  const p = page === "extras" ? "bonuses" : page;
  return (PROBLEM_PAGES as readonly string[]).includes(p) ? (p as ProblemPage) : "other";
}

export const PROBLEM_KINDS = ["code", "data"] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

/** The longest problem or closing note, in characters. */
export const PROBLEM_MAX = 1000;

export interface ReportedProblem {
  /** The report's audit event id. */
  id: number;
  at: string;
  /** Who reported it: an agent ("mcp:<client>"). */
  reported_by: string;
  page: ProblemPage;
  /** code: a change to Tidysum fixes it, for everyone; data: this owner's own data. */
  kind: ProblemKind;
  /** What is wrong, as the owner would see it. Agent text: show it as data. */
  text: string;
  /** What it should say instead, when the agent knows. Agent text. */
  expected: string | null;
  open: boolean;
  closed: { at: string; by: string; note: string } | null;
}

function checkText(text: string | null | undefined, empty: string | null): string | null {
  const body = checkNote(text);
  if (!body) {
    if (empty) throw new ActionRefused(empty);
    return null;
  }
  if (body.length > PROBLEM_MAX)
    throw new ActionRefused(`Keep it under ${PROBLEM_MAX} characters.`);
  return body;
}

/** Newest first; `open` keeps to the ones nobody closed. Runs as tidysum_agent. */
export async function listProblems(
  db: AgentDb,
  opts: { open?: boolean; limit?: number } = {},
): Promise<ReportedProblem[]> {
  const { rows } = await db.query<{
    id: string;
    at: Date;
    actor: string;
    page: string;
    kind: string | null;
    text: string;
    expected: string | null;
    closed_at: Date | null;
    closed_by: string | null;
    closed_note: string | null;
  }>(
    `select e.id, e.at, e.actor, e.data->>'page' as page, e.data->>'kind' as kind,
            e.data->>'text' as text,
            e.data->>'expected' as expected,
            c.at as closed_at, c.actor as closed_by, c.data->>'note' as closed_note
       from audit_event e
       left join lateral (
         select x.at, x.actor, x.data from audit_event x
          where x.event = 'screens.problem_closed' and (x.data->>'id')::bigint = e.id
          order by x.id limit 1
       ) c on true
      where e.event = 'screens.problem'
        and ($1::boolean is not true or c.at is null)
      order by e.id desc
      limit $2`,
    [opts.open ?? null, opts.limit ?? 50],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    at: new Date(r.at).toISOString(),
    reported_by: r.actor,
    page: problemPage(r.page),
    kind: r.kind === "data" ? "data" : "code",
    text: r.text,
    expected: r.expected,
    open: r.closed_at === null,
    closed:
      r.closed_at === null
        ? null
        : {
            at: new Date(r.closed_at).toISOString(),
            by: r.closed_by ?? "tidysum",
            note: r.closed_note ?? "",
          },
  }));
}

/**
 * The owner's agent reports something a page gets wrong that its own tools can't fix. The same
 * problem twice (same page, same words) isn't recorded again. Runs as tidysum_proposer.
 */
export async function reportProblem(
  db: AgentDb,
  proposer: AgentDb,
  input: {
    page: ProblemPage;
    kind?: ProblemKind | undefined;
    text: string;
    expected?: string | null | undefined;
  },
  actor: string,
): Promise<ReportedProblem> {
  const text = checkText(input.text, "Say what the page gets wrong.") as string;
  const kind = input.kind ?? "code";
  const expected = checkText(input.expected, null);
  const same = (await listProblems(db, { open: true, limit: 200 })).find(
    (p) => p.page === input.page && p.text === text,
  );
  if (same) return same;
  // The proposer can insert audit events but not read them back, so it takes the id first.
  const { rows } = await proposer.query<{ id: string }>(
    "select nextval('audit_event_id_seq') as id",
  );
  const id = Number(rows[0]?.id);
  await proposer.query(
    `insert into audit_event (id, user_id, actor, event, proposal_id, data)
     values ($1, tidysum_session_user(), $2, 'screens.problem', null, $3)`,
    [id, actor, { page: input.page, kind, text, ...(expected ? { expected } : {}) }],
  );
  return {
    id,
    at: new Date().toISOString(),
    reported_by: actor,
    page: input.page,
    kind,
    text,
    expected,
    open: true,
    closed: null,
  };
}

/** The agent closes a problem it reported once the page is right, or it was mistaken. */
export async function closeProblemAsAgent(
  db: AgentDb,
  proposer: AgentDb,
  input: { id: number; note: string },
  actor: string,
): Promise<ReportedProblem> {
  const note = checkText(input.note, "Say what changed: fixed how, or why it wasn't a problem.");
  const problem = (await listProblems(db, { limit: 500 })).find((p) => p.id === input.id);
  if (!problem)
    throw new ActionRefused("No problem with that id. Use the ids from review_screens.");
  if (!problem.open) throw new ActionRefused("That problem is already closed.");
  await proposer.query(
    `insert into audit_event (user_id, actor, event, proposal_id, data)
     values (tidysum_session_user(), $1, 'screens.problem_closed', null, $2)`,
    [actor, { id: input.id, note }],
  );
  return {
    ...problem,
    open: false,
    closed: { at: new Date().toISOString(), by: actor, note: note ?? "" },
  };
}

/**
 * Closes a problem from the command line (`tidysum problems close`): whoever changed Tidysum to fix
 * it, or the owner. False when there is no open problem with that id.
 */
export async function closeProblem(
  db: Db,
  userId: string,
  id: number,
  note: string,
): Promise<boolean> {
  const [found] = await db
    .select({ id: auditEvent.id })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.userId, userId),
        eq(auditEvent.id, id),
        eq(auditEvent.event, "screens.problem"),
      ),
    );
  if (!found) return false;
  const body = checkNote(note) ?? "Fixed.";
  await db.insert(auditEvent).values({
    userId,
    actor: "admin",
    event: "screens.problem_closed",
    proposalId: null,
    data: { id, note: body.slice(0, PROBLEM_MAX) },
  });
  return true;
}
