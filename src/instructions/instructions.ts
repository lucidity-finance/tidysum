import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { financialPlan } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { instructionsLayout } from "./layout.js";

// The owner's instructions for their agent, like an AGENTS.md for their money: what it is for,
// goals, where each dollar goes, the rules they keep and how they like to work. The owner writes
// them as Markdown on the Agent page (or `tidysum instructions set <file>`). Every agent reads them
// (get_instructions) before it suggests or does anything; the page shows them parsed into plain
// blocks, so it never renders HTML from text. Stored in financial_plan, their name until 2026-12.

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

// Markdown, the subset instructions need -------------------------------------------------------------

/** A run of text. `href` is only ever an http(s) URL. */
export interface Span {
  text: string;
  bold?: true;
  code?: true;
  href?: string;
}

export type Block =
  | { type: "heading"; level: 1 | 2 | 3 | 4; spans: Span[] }
  | { type: "paragraph"; spans: Span[] }
  | { type: "list"; ordered: boolean; start: number; items: Span[][] }
  | { type: "table"; header: Span[][]; rows: Span[][][] };

const INLINE = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;

export function parseInline(text: string): Span[] {
  const spans: Span[] = [];
  const plain = (t: string) => {
    if (!t) return;
    const last = spans.at(-1);
    if (last && !last.bold && !last.code && !last.href) last.text += t;
    else spans.push({ text: t });
  };
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    plain(text.slice(at, m.index));
    const [whole, bold, code, label, href] = m;
    if (bold !== undefined) spans.push({ text: bold, bold: true });
    else if (code !== undefined) spans.push({ text: code, code: true });
    else if (label !== undefined && href !== undefined && /^https?:\/\//i.test(href)) {
      spans.push({ text: label, href });
    } else plain(whole);
    at = m.index + whole.length;
  }
  plain(text.slice(at));
  return spans;
}

const HEADING = /^(#{1,4})\s+(.*?)\s*#*\s*$/;
const ITEM = /^ {0,3}([-*+]|(\d{1,9})[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => parseInline(c.trim()));

export function parseMarkdown(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: { ordered: boolean; start: number; items: string[] } | null = null;

  const flush = () => {
    if (para.length) blocks.push({ type: "paragraph", spans: parseInline(para.join(" ")) });
    para = [];
    if (list) {
      blocks.push({
        type: "list",
        ordered: list.ordered,
        start: list.start,
        items: list.items.map(parseInline),
      });
    }
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    // A quote reads as the plain text it holds.
    const line = (lines[i] ?? "").replace(/^ {0,3}> ?/, "");
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading?.[1] && heading[2] !== undefined) {
      flush();
      const level = heading[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: "heading", level, spans: parseInline(heading[2]) });
      continue;
    }
    if (line.trimStart().startsWith("|") && TABLE_RULE.test(lines[i + 1] ?? "")) {
      flush();
      const header = cells(line);
      const rows: Span[][][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").trimStart().startsWith("|")) {
        rows.push(cells(lines[i] ?? ""));
        i++;
      }
      i--;
      blocks.push({ type: "table", header, rows });
      continue;
    }
    const item = ITEM.exec(line);
    if (item?.[1] && item[3] !== undefined) {
      const ordered = item[2] !== undefined;
      if (!list || list.ordered !== ordered) {
        flush();
        list = { ordered, start: ordered ? Number(item[2]) : 1, items: [] };
      }
      list.items.push(item[3]);
      continue;
    }
    if (list && /^\s/.test(line)) {
      // An indented line continues the last item.
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (list) flush();
    para.push(line.trim());
  }
  flush();
  return blocks;
}

/**
 * What the Agent page shows: the instructions laid out in sections of plain text runs, never
 * HTML, and the Markdown itself for the editor.
 */
export function instructionsForPage(r: InstructionsReport) {
  return r.state === "ready"
    ? {
        state: r.state,
        updated_at: r.updated_at,
        markdown: r.markdown,
        ...instructionsLayout(parseMarkdown(r.markdown)),
      }
    : r;
}
