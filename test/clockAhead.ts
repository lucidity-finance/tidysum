/**
 * Runs the tests as if today were later: `TEST_DAYS_AHEAD=400 pnpm test`, or `pnpm test:ahead`. A
 * test with a date written into it that is in the future today passes until that date comes, then
 * fails on a commit that was green. Ahead of time it fails here first. Both clocks move, the
 * tests' (`Date`) and their throwaway Postgres's, because the code compares one with the other.
 */
export const daysAhead = Number(process.env.TEST_DAYS_AHEAD ?? 0);
if (!Number.isFinite(daysAhead)) throw new Error("TEST_DAYS_AHEAD must be a number of days.");

/** Moves `Date` in this process. Timers and durations are unchanged. */
export function moveDate(days: number) {
  const RealDate = Date;
  const ms = days * 86_400_000;
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length === 0 ? [target.now() + ms] : args, newTarget),
    apply: (target) => new target(target.now() + ms).toString(),
    get: (target, key, receiver) =>
      key === "now" ? () => target.now() + ms : Reflect.get(target, key, receiver),
  });
}

/**
 * Moves Postgres's clock, for the test cluster only: replaces the functions the schema's defaults and
 * the app's queries read the time with. `current_date` and `current_timestamp` can't be replaced;
 * nothing here uses them.
 */
export function moveDatabaseClock(days: number) {
  const by = `interval '${days * 86_400} seconds'`;
  return `
    set allow_system_table_mods = on;
    create or replace function pg_catalog.now() returns timestamptz
      language sql stable parallel safe as $$ select transaction_timestamp() + ${by} $$;
    create or replace function pg_catalog.clock_timestamp() returns timestamptz
      language sql volatile parallel safe as $$ select timeofday()::timestamptz + ${by} $$;`;
}
