import { and, asc, eq } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { account } from "./db/schema.js";

// Each account's job, in the owner's words: "Paycheck lands here; bills", "Emergency reserve".
// The Accounts page edits it next to the account, and agents read it with list_accounts, so the
// owner never has to keep a separate table of what each account is for.

export const MAX_JOB_LENGTH = 200;

/** Sets or clears (null or blank) one account's job. False when the owner has no such account. */
export async function setAccountJob(
  db: Db,
  userId: string,
  accountId: string,
  job: string | null,
): Promise<boolean> {
  const text = job?.replace(/\s+/g, " ").trim() || null;
  if (text && text.length > MAX_JOB_LENGTH) {
    throw new Error(`a job is at most ${MAX_JOB_LENGTH} characters`);
  }
  const rows = await db
    .update(account)
    .set({ job: text })
    .where(and(eq(account.id, accountId), eq(account.userId, userId)))
    .returning({ id: account.id });
  return rows.length > 0;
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
