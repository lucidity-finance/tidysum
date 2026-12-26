import { DrizzleQueryError } from "drizzle-orm/errors";
import pg from "pg";

/**
 * An error as it may be logged or kept. A failed query's own message lists every value it was
 * given (names, amounts, an email), and Postgres repeats some of them, so for those only the
 * statement and what kind of failure it was remain.
 */
export function loggable(err: unknown): string {
  if (err instanceof DrizzleQueryError) {
    const at = (err.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l));
    return [`${loggable(err.cause).split("\n")[0]} in: ${err.query.slice(0, 300)}`, ...at].join(
      "\n",
    );
  }
  if (err instanceof pg.DatabaseError) {
    const where = [err.table, err.column, err.constraint].filter(Boolean).join(" ");
    // Class 42 is a wrong statement (no such column, not permitted): it names no values.
    const what = err.code?.startsWith("42") ? `: ${err.message}` : "";
    return `database error ${err.code}${where ? ` (${where})` : ""}${what}`;
  }
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}
