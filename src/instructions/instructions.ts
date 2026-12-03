import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { financialPlan } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";

// The owner's instructions for their agent, like an AGENTS.md for their money: what it is for,
// goals, where each dollar goes, the rules they keep and how they like to work. The owner writes
// them as Markdown on the Agent page (or `tidysum instructions set <file>`). Every agent reads them
// (get_instructions) before it suggests or does anything; the page shows them as the plain text
// they are, never as HTML. Stored in financial_plan, their name until 2026-12.

export const MAX_INSTRUCTIONS_LENGTH = 100_000;

export async function setInstructions(db: Db, userId: string, markdown: string): Promise<void> {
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

/** Clearing them leaves the agent with Tidysum's rules alone. */
export async function clearInstructions(db: Db, userId: string): Promise<void> {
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
