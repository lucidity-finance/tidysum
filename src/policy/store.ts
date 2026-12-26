import { desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { policyVersion } from "../db/schema.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { readRegion } from "../users.js";
import {
  type LoadedPolicy,
  type Policy,
  type Preferences,
  parsePolicy,
  type StyleId,
} from "./policy.js";
import { applyStyle, type Change, changesBetween } from "./styles.js";

/**
 * Makes `loaded` the user's active policy. Versions are kept (proposals point at the one they
 * were checked against); setting an existing version again just reactivates it.
 */
export async function activatePolicy(db: Db, userId: string, loaded: LoadedPolicy) {
  await db
    .insert(policyVersion)
    .values({ userId, id: loaded.versionId, content: loaded.policy })
    .onConflictDoUpdate({
      target: [policyVersion.userId, policyVersion.id],
      set: { activatedAt: sql`now()` },
    });
}

/** The session user's active policy, read through row-level security. */
export async function loadActivePolicy(db: AgentDb): Promise<LoadedPolicy> {
  const { rows } = await db.query<{ id: string; content: unknown }>(
    "select id, content from policy_version order by activated_at desc limit 1",
  );
  const [row] = rows;
  if (!row)
    throw new Error(
      "no policy set for this user; the owner picks a money style on the Investments page, or runs `tidysum policy set <file>`",
    );
  const loaded = parsePolicy(row.content);
  if (loaded.versionId !== row.id) {
    // Defaults added since the version was stored change the canonical form; keep the stored id
    // so proposals still point at the row that exists.
    return { versionId: row.id, policy: loaded.policy };
  }
  return loaded;
}

/** The session user's standing preferences (none without a policy), read through row-level security. */
export async function readPreferences(db: AgentDb): Promise<Preferences> {
  const { rows } = await db.query("select 1 from policy_version limit 1");
  if (rows.length === 0) return {};
  return (await loadActivePolicy(db)).policy.preferences ?? {};
}

/** The user's active policy, read as the owner, or null when none is set. */
export async function readOwnerPolicy(db: Db, userId: string): Promise<LoadedPolicy | null> {
  const [row] = await db
    .select({ id: policyVersion.id, content: policyVersion.content })
    .from(policyVersion)
    .where(eq(policyVersion.userId, userId))
    .orderBy(desc(policyVersion.activatedAt))
    .limit(1);
  if (!row) return null;
  return { versionId: row.id, policy: parsePolicy(row.content).policy };
}

/**
 * Fills the user's policy from a money style and makes it active, or with `dryRun` only says what
 * would change. Only the owner does this (the command line or the admin page): an agent's MCP
 * tools can read styles but never rewrite the rules they are checked against.
 */
export async function setStyle(
  db: Db,
  userId: string,
  id: StyleId,
  opts: { age?: number; dryRun?: boolean } = {},
): Promise<{ versionId: string; policy: Policy; changes: Change[]; applied: boolean }> {
  const current = await readOwnerPolicy(db, userId);
  const { country } = await readRegion(db, userId);
  const next = parsePolicy(
    applyStyle(current?.policy ?? null, id, {
      ...(opts.age !== undefined ? { age: opts.age } : {}),
      country,
    }),
  );
  const changes = changesBetween(current?.policy ?? null, next.policy);
  if (!opts.dryRun) await activatePolicy(db, userId, next);
  return { versionId: next.versionId, policy: next.policy, changes, applied: !opts.dryRun };
}

/**
 * Changes the owner's standing preferences (only the owner: the command line or the admin page)
 * and makes that the active policy; the rest of the rules stay as they are. A preference set to
 * false is dropped, so turning one off restores the earlier version. Turning on `own_picks` also
 * drops the money style's label: with its mix gone the rules are the owner's own. Turning it off
 * brings the targets back, not the label.
 */
export async function setPreferences(
  db: Db,
  userId: string,
  changes: Preferences,
): Promise<{ versionId: string; policy: Policy; changed: boolean }> {
  const current = await readOwnerPolicy(db, userId);
  if (!current) throw new Error("pick a money style or set a policy first");
  const merged: Record<string, boolean> = { ...current.policy.preferences, ...changes };
  const kept = Object.fromEntries(Object.entries(merged).filter(([, v]) => v === true));
  const { preferences: _old, style, ...rules } = current.policy;
  const rest = style && !changes.own_picks ? { ...rules, style } : rules;
  const next = parsePolicy(Object.keys(kept).length ? { ...rest, preferences: kept } : rest);
  const changed = next.versionId !== current.versionId;
  if (changed) await activatePolicy(db, userId, next);
  return { versionId: next.versionId, policy: next.policy, changed };
}

/**
 * Changes how big the owner's cash buffer is (only the owner: the command line), keeping every
 * other rule. A policy filled from a money style keeps its style, so it shows as that style with
 * the owner's own buffer.
 */
export async function setBuffer(db: Db, userId: string, buffer: Policy["cash"]["buffer"]) {
  return setCashRules(db, userId, (cash) => ({ ...cash, buffer }));
}

/**
 * Picks the brokerage account cash above the buffer goes to (only the owner: the command line),
 * or with null goes back to the biggest taxable one.
 */
export async function setSpareCashTo(db: Db, userId: string, accountId: string | null) {
  return setCashRules(db, userId, ({ spare_cash_to: _old, ...cash }) =>
    accountId ? { ...cash, spare_cash_to: accountId } : cash,
  );
}

async function setCashRules(
  db: Db,
  userId: string,
  change: (cash: Policy["cash"]) => Policy["cash"],
): Promise<{ versionId: string; policy: Policy; changes: Change[]; changed: boolean }> {
  const current = await readOwnerPolicy(db, userId);
  if (!current) throw new Error("pick a money style or set a policy first");
  const next = parsePolicy({ ...current.policy, cash: change(current.policy.cash) });
  const changed = next.versionId !== current.versionId;
  if (changed) await activatePolicy(db, userId, next);
  return {
    versionId: next.versionId,
    policy: next.policy,
    changes: changesBetween(current.policy, next.policy),
    changed,
  };
}
