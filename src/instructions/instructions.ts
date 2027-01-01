import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditEvent, financialPlan } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";

// The owner's instructions for their agent, like an AGENTS.md for their money: what it is for,
// goals, where each dollar goes, the rules they keep and how they like to work. The owner writes
// them as Markdown on the Agent page (or `tidysum instructions set <file>`). Every agent reads them
// (get_instructions) before it suggests or does anything; the page shows them as the plain text
// they are, never as HTML. Stored in financial_plan, their name until 2026-12.

export const MAX_INSTRUCTIONS_LENGTH = 100_000;

export async function setInstructions(
  db: Pick<Db, "insert">,
  userId: string,
  markdown: string,
): Promise<void> {
  const text = markdown.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error("the instructions are empty");
  if (text.length > MAX_INSTRUCTIONS_LENGTH) {
    throw new Error(`the instructions are longer than ${MAX_INSTRUCTIONS_LENGTH} characters`);
  }
  await db
    .insert(financialPlan)
    .values({ userId, markdown: text })
    .onConflictDoUpdate({
      target: financialPlan.userId,
      set: { markdown: text, updatedAt: new Date() },
    });
}

export async function setInstructionsFile(db: Db, userId: string, file: string): Promise<void> {
  await setInstructions(db, userId, await readFile(file, "utf8"));
}

/** The heading the owner's decisions are kept under, at the end of the instructions. */
export const DECISIONS_HEADING = "## What I decided";

/**
 * Adds one decision the owner made, in their words, to their instructions: under "What I decided",
 * dated, once. However the owner made it (talking to their agent, to a person helping them, in a
 * chat elsewhere), whoever records it puts it here, so every agent reads it before it acts: the
 * instructions are the one place an agent is sure to read. Returns whether it was new. Recorded in
 * the audit trail as `instructions.decision`.
 */
export async function addDecision(
  db: Db,
  userId: string,
  decision: { text: string; on: string; by: string },
): Promise<boolean> {
  const text = decision.text.replace(/\s+/g, " ").trim();
  if (!text) throw new Error("the decision is empty");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(decision.on)) throw new Error("the date must be YYYY-MM-DD");
  const [row] = await db
    .select({ markdown: financialPlan.markdown })
    .from(financialPlan)
    .where(eq(financialPlan.userId, userId));
  const next = withDecision(row?.markdown ?? "", text, decision.on);
  if (next === null) return false;
  await setInstructions(db, userId, next);
  await db.insert(auditEvent).values({
    userId,
    actor: decision.by,
    event: "instructions.decision",
    proposalId: null,
    data: { text, on: decision.on },
  });
  return true;
}

/** The instructions with this decision as their newest one, or null when it already is. */
function withDecision(markdown: string, text: string, on: string): string | null {
  const lines = markdown.split("\n");
  const line = `- ${on}: ${text}`;
  const said = (l: string) => {
    const m = /^- \d{4}-\d{2}-\d{2}: (.*)$/.exec(l.trim());
    return m ? (m[1] ?? "").replace(/\s+/g, " ").trim() : null;
  };
  const at = lines.findIndex((l) => l.trim().toLowerCase() === DECISIONS_HEADING.toLowerCase());
  let next: string;
  if (at < 0) {
    next = `${markdown.trimEnd()}${markdown.trim() ? "\n\n" : ""}${DECISIONS_HEADING}\n\n${line}`;
  } else {
    // The end of the section: the next heading of the same or a higher level, or the end.
    let end = lines.findIndex((l, i) => i > at && /^#{1,2} /.test(l));
    if (end < 0) end = lines.length;
    const section = lines.slice(at + 1, end);
    // The newest decision already says it: nothing to add. Said earlier and changed since, it
    // moves to the end with today's date, so the newest line is always what the owner wants now.
    const latest = [...section]
      .reverse()
      .map(said)
      .find((x) => x !== null);
    if (latest === text) return null;
    const kept = section.filter((l) => said(l) !== text);
    while (kept.length && !kept[kept.length - 1]?.trim()) kept.pop();
    if (!kept.some((l) => l.trim())) kept.splice(0, kept.length, "");
    next = [
      ...lines.slice(0, at + 1),
      ...kept,
      line,
      ...(end < lines.length ? ["", ...lines.slice(end)] : []),
    ].join("\n");
  }
  return next;
}

/** The longest decision an agent records, in characters. */
export const DECISION_MAX = 1000;

/**
 * An agent writes down what the owner decided in their chat (the MCP tool record_decision). It runs
 * as tidysum_proposer, which can't write the instructions: the database function behind it only
 * adds a dated line under "What I decided". Returns whether it was new.
 */
export async function addDecisionAsAgent(
  proposer: AgentDb,
  decision: { text: string; on: string },
  actor: string,
): Promise<boolean> {
  const { rows } = await proposer.query<{ added: boolean }>(
    "select tidysum_add_decision($1, $2::date, $3) as added",
    [decision.text, decision.on, actor],
  );
  return rows[0]?.added === true;
}

/** The owner's edit and the decisions recorded meanwhile are together longer than they can be. */
export class InstructionsTooLong extends Error {}

/**
 * Saves the instructions as the owner edited them on the Agent page. `was` is the text their editor
 * opened with: a decision an agent recorded since isn't in it, so the owner never saw that line and
 * its absence isn't a choice. It is kept.
 */
export async function saveEditedInstructions(
  db: Db,
  userId: string,
  markdown: string,
  was: string | undefined,
): Promise<void> {
  await db.transaction(async (tx) => {
    let text = markdown.replace(/\r\n?/g, "\n");
    // Held until the save, so a decision recorded at this moment waits and lands on the new text.
    const [row] = await tx
      .select({ markdown: financialPlan.markdown })
      .from(financialPlan)
      .where(eq(financialPlan.userId, userId))
      .for("update");
    if (was !== undefined) {
      const key = (d: { on: string; text: string }) => `${d.on}: ${d.text}`;
      const seen = new Set([...decisionsOf(was), ...decisionsOf(text)].map(key));
      for (const d of decisionsOf(row?.markdown ?? "")) {
        if (!seen.has(key(d))) text = withDecision(text, d.text, d.on) ?? text;
      }
    }
    if (text.trim().length > MAX_INSTRUCTIONS_LENGTH) {
      throw new InstructionsTooLong(
        "An agent wrote down a decision while you were editing, and both no longer fit. Shorten the text a little and save again.",
      );
    }
    if (text.trim()) await setInstructions(tx, userId, text);
    else await clearInstructions(tx, userId);
  });
}

/** The dated decisions under "What I decided", oldest first, as `addDecision` writes them. */
export function decisionsOf(markdown: string): { on: string; text: string }[] {
  const lines = markdown.split("\n");
  const at = lines.findIndex((l) => l.trim().toLowerCase() === DECISIONS_HEADING.toLowerCase());
  if (at < 0) return [];
  let end = lines.findIndex((l, i) => i > at && /^#{1,2} /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(at + 1, end).flatMap((l) => {
    const m = /^- (\d{4}-\d{2}-\d{2}): (.+)$/.exec(l.trim());
    return m?.[1] && m[2] ? [{ on: m[1], text: m[2].trim() }] : [];
  });
}

/** Clearing them leaves the agent with Tidysum's rules alone. */
export async function clearInstructions(db: Pick<Db, "delete">, userId: string): Promise<void> {
  await db.delete(financialPlan).where(eq(financialPlan.userId, userId));
}

export async function hasInstructions(db: Db, userId: string): Promise<boolean> {
  const rows = await db
    .select({ userId: financialPlan.userId })
    .from(financialPlan)
    .where(eq(financialPlan.userId, userId));
  return rows.length > 0;
}

export type InstructionsReport =
  | { state: "none" }
  | { state: "ready"; markdown: string; updated_at: string };

/** The agent's own user's instructions, through row-level security. */
export async function readInstructions(db: AgentDb): Promise<InstructionsReport> {
  const { rows } = await db.query<{ markdown: string; updated_at: string }>(
    "select markdown, updated_at from financial_plan",
  );
  const row = rows[0];
  return row
    ? { state: "ready", markdown: row.markdown, updated_at: row.updated_at }
    : { state: "none" };
}

/** What the Agent page shows: the instructions as written, for a plain text box and its editor. */
export function instructionsForPage(r: InstructionsReport) {
  return r.state === "ready"
    ? { state: r.state, updated_at: r.updated_at, markdown: r.markdown }
    : r;
}
