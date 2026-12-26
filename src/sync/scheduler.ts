import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { TokenCipher } from "../crypto/tokenCipher.js";
import type { Db } from "../db/client.js";
import { loggable } from "../db/loggable.js";
import { item } from "../db/schema.js";
import type { PlaidGateway } from "../plaid/gateway.js";
import { type SyncResult, syncItem } from "./syncItem.js";

/** Sources a sync pulls from; CSV imports are refreshed by importing again. */
export const SYNCED = ["plaid", "enable_banking", "simplefin"] as const;

/**
 * Serializes syncs per Item. Webhooks, the interval timer and the Link page can all ask for a
 * sync at once; an Item never syncs twice concurrently, and a request that arrives mid-sync
 * runs once more afterwards so no update is missed.
 */
export class SyncScheduler {
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly plaid: PlaidGateway,
    private readonly cipher: TokenCipher,
    private readonly onResult: (r: SyncResult) => void = () => {},
  ) {}

  request(itemId: string): Promise<void> {
    const current = this.running.get(itemId);
    if (current) {
      this.again.add(itemId);
      return current;
    }
    const run = (async () => {
      do {
        this.again.delete(itemId);
        try {
          this.onResult(await syncItem(this.db, this.plaid, this.cipher, itemId));
        } catch (err) {
          // syncItem records Plaid failures itself; this is the database being unreachable.
          console.error(`sync of item ${itemId} crashed:`, loggable(err));
        }
      } while (this.again.has(itemId));
    })().finally(() => this.running.delete(itemId));
    this.running.set(itemId, run);
    return run;
  }

  async syncAll(): Promise<void> {
    const items = await this.db
      .select({ id: item.id })
      .from(item)
      .where(and(inArray(item.source, SYNCED), inArray(item.status, ["active", "error"])));
    await Promise.all(items.map((i) => this.request(i.id)));
  }

  /**
   * Try again the Items whose last sync failed on Plaid's or the bank's side. Items that need
   * the owner to reconnect are left alone: retrying can't fix them.
   */
  async retryFailed(): Promise<number> {
    const items = await this.db
      .select({ id: item.id })
      .from(item)
      .where(and(inArray(item.source, SYNCED), eq(item.status, "error")));
    await Promise.all(items.map((i) => this.request(i.id)));
    return items.length;
  }

  /**
   * Sync the Items that are due by the wall clock: never synced, last synced more than `everyMs`
   * ago, or failed on Plaid's or the bank's side. A failed try holds an Item back for `retryMs`,
   * doubling with each failure in a row up to `everyMs`, so a sync that keeps failing isn't
   * retried (and billed) every half hour. A Mac's timers stop while it sleeps and a sync tried
   * in a dark wake (lid closed, no network) fails without marking the Item, so going by the
   * clock is what catches up on waking. `waking` lifts the hold for Items that aren't in error:
   * the network has just come back. Returns how many Items it started syncing.
   */
  async syncDue(opts: {
    everyMs: number;
    retryMs: number;
    waking?: boolean;
    now?: Date;
  }): Promise<number> {
    const now = opts.now ?? new Date();
    const stale = new Date(now.getTime() - opts.everyMs);
    // Spelled out: inside a select list drizzle leaves columns unqualified, and "id" would be
    // sync_run's own.
    const itemId = sql.raw(`"item"."id"`);
    const lastTry = sql<Date | null>`(select max(r.started_at) from sync_run r
      where r.item_id = ${itemId})`;
    const failsInARow = sql<number>`(select count(*)::int from sync_run r
      where r.item_id = ${itemId} and r.status = 'failed'
      and r.started_at > coalesce("item"."last_synced_at", '-infinity'::timestamptz))`;
    const rows = await this.db
      .select({ id: item.id, status: item.status, lastTry, failsInARow })
      .from(item)
      .where(
        and(
          inArray(item.source, SYNCED),
          inArray(item.status, ["active", "error"]),
          or(eq(item.status, "error"), isNull(item.lastSyncedAt), lt(item.lastSyncedAt, stale)),
        ),
      );
    const due = rows.filter((r) => {
      if (this.running.has(r.id)) return false;
      if (!r.lastTry || (opts.waking && r.status === "active")) return true;
      const fails = Math.max(1, Number(r.failsInARow));
      const hold = Math.min(opts.everyMs, opts.retryMs * 2 ** Math.min(fails - 1, 20));
      return now.getTime() - new Date(r.lastTry).getTime() >= hold;
    });
    await Promise.all(due.map((r) => this.request(r.id)));
    return due.length;
  }

  /** Wait for every sync in flight (tests and shutdown). */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running.values());
  }
}
