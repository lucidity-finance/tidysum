import { and, asc, eq } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { account, auditEvent } from "./db/schema.js";
import type { AgentDb } from "./mcp/agentDb.js";

// Each account's job, in one line: "Paycheck lands here; bills", "Emergency reserve". The owner's
// agent fills it in by default (set_account_job), from the account's data and the owner's
// instructions, and keeps it current. The owner can rewrite any on the Accounts page; from then
// on it is theirs, and a database rule keeps the agent off it. Clearing one hands it back.

export const MAX_JOB_LENGTH = 200;

function cleanJob(job: string | null): string | null {
  const text = job?.replace(/\s+/g, " ").trim() || null;
  if (text && text.length > MAX_JOB_LENGTH) {
    throw new Error(`a job is at most ${MAX_JOB_LENGTH} characters`);
  }
  return text;
}

/**
 * The owner sets (theirs from now on) or clears (back to their agent) one account's job. False
 * when the owner has no such account.
 */
export async function setAccountJob(
  db: Db,
  userId: string,
  accountId: string,
  job: string | null,
): Promise<boolean> {
  const text = cleanJob(job);
  const rows = await db
    .update(account)
    .set({ job: text, jobBy: text ? "owner" : null })
    .where(and(eq(account.id, accountId), eq(account.userId, userId)))
    .returning({ id: account.id });
  if (!rows.length) return false;
  await db.insert(auditEvent).values({
    userId,
    actor: "admin",
    event: "account.job_set",
    proposalId: null,
    data: { account_id: accountId, job: text },
  });
  return true;
}

/** The owner's accounts with their jobs, grouped under the connection they came from. */
export async function accountsByItem(db: Db, userId: string) {
  const rows = await db
    .select({
      id: account.id,
      itemId: account.itemId,
      name: account.name,
      officialName: account.officialName,
      type: account.type,
      subtype: account.subtype,
      mask: account.mask,
      job: account.job,
      jobBy: account.jobBy,
    })
    .from(account)
    .where(eq(account.userId, userId))
    .orderBy(asc(account.createdAt), asc(account.name));
  const byItem = new Map<string, Omit<(typeof rows)[number], "itemId">[]>();
  for (const { itemId, ...a } of rows) {
    const list = byItem.get(itemId) ?? [];
    list.push(a);
    byItem.set(itemId, list);
  }
  return byItem;
}

export type AgentJobResult =
  | { saved: true; account_id: string; job: string | null }
  | { saved: false; account_id: string; reason: string };

/**
 * The agent writes (or clears, with null) an account's job, as tidysum_proposer. Row-level
 * security limits it to the owner's accounts, and a restrictive policy to jobs that are empty or
 * the agent's own: one the owner wrote is left alone.
 */
export async function setAccountJobAsAgent(
  proposer: AgentDb,
  accountId: string,
  job: string | null,
): Promise<AgentJobResult> {
  const text = cleanJob(job);
  const { rowCount } = await proposer.query(
    "update account set job = $2, job_by = $3 where id = $1 and job_by is distinct from 'owner'",
    [accountId, text, text ? "agent" : null],
  );
  if (rowCount) return { saved: true, account_id: accountId, job: text };
  const { rows } = await proposer.query("select job_by from account where id = $1", [accountId]);
  return {
    saved: false,
    account_id: accountId,
    reason: rows.length
      ? "The owner wrote this one. Leave it as it is; they can hand it back by clearing it."
      : "No such account. list_accounts has the ids.",
  };
}
