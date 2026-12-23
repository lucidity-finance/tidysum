import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { draftActions } from "../actions/actions.js";
import { TokenCipher } from "../crypto/tokenCipher.js";
import { type Db, runMigrations } from "../db/client.js";
import { account, appUser, auditEvent, marketReading, recurringReview } from "../db/schema.js";
import { TREASURY_SERIES } from "../facts/refresh.js";
import { setInstructions } from "../instructions/instructions.js";
import type { AgentDb } from "../mcp/agentDb.js";
import type { ProductTools } from "../mcp/server.js";
import { loadCatalogs } from "../misallocation/detect.js";
import { refreshMisallocations } from "../misallocation/ledger.js";
import { parsePolicy } from "../policy/policy.js";
import { activatePolicy } from "../policy/store.js";
import { readAllocation } from "../portfolio/allocation.js";
import { setIraYear } from "../retirement/ira.js";
import { readWorkplacePlans, setWorkplacePlan } from "../retirement/workplace.js";
import { linkItem } from "../sync/items.js";
import { syncItem } from "../sync/syncItem.js";
import { TOOLS_REPORTED } from "../tools/reports.js";
import { resolveUserId } from "../users.js";
import { DemoPlaid } from "./gateway.js";
import { playDemoHistory } from "./history.js";
import type { DemoHousehold } from "./household.js";
import { TBILL_13W } from "./realWorld.js";
import { DEMO_TOOL_REPORT } from "./tools.js";

/**
 * The demo's own database, in a Postgres server of its own: by default one Tidysum runs itself
 * (`tidysum demo`), or TIDYSUM_DEMO_DATABASE_URL (`docker compose up -d demo-db` makes one).
 */
export const DEMO_DATABASE = "tidysum_demo";

const SYSTEM_DATABASES = new Set(["postgres", "template0", "template1", DEMO_DATABASE]);

/** A container that just started can take a few seconds to take connections. */
async function connectWithRetry(connectionString: string, attempts = 20): Promise<pg.Client> {
  for (let i = 1; ; i++) {
    const client = new pg.Client({ connectionString });
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (i >= attempts) {
        throw new Error(
          `can't reach the demo database (${(err as Error).message}). Is the server at TIDYSUM_DEMO_DATABASE_URL running?`,
        );
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/**
 * Starts the demo database from scratch. The demo's roles are server-wide, so this drops them
 * too, and refuses unless the server holds nothing but the demo: it never touches a server that
 * has a real Tidysum database on it.
 */
export async function resetDemoDatabase(databaseUrl: string): Promise<void> {
  const url = new URL(databaseUrl);
  if (url.pathname.replace(/^\//, "") !== DEMO_DATABASE) {
    throw new Error(`the demo only runs in a database named ${DEMO_DATABASE}`);
  }
  url.pathname = "/postgres";
  const client = await connectWithRetry(url.toString());
  try {
    const { rows } = await client.query<{ datname: string }>("select datname from pg_database");
    const others = rows.map((r) => r.datname).filter((n) => !SYSTEM_DATABASES.has(n));
    // Tidysum's tables can live in the default database too.
    const { rows: tidysum } = await client.query<{ found: string | null }>(
      "select to_regclass('public.app_user')::text as found",
    );
    if (tidysum[0]?.found) others.push("Tidysum tables in the postgres database");
    if (others.length > 0) {
      throw new Error(
        `refusing to reset: this Postgres server also holds ${others.join(", ")}. ` +
          "The demo needs a server of its own: leave TIDYSUM_DEMO_DATABASE_URL unset and Tidysum runs one.",
      );
    }
    await client.query(`drop database if exists ${DEMO_DATABASE} with (force)`);
    for (const role of ["tidysum_proposer", "tidysum_agent", "purser_proposer", "purser_agent"]) {
      await client.query(`drop role if exists ${role}`);
    }
    await client.query(`create database ${DEMO_DATABASE}`);
  } finally {
    await client.end();
  }
}

/** What each of the made-up person's accounts is for, as they'd write it on the Accounts page. */
const DEMO_JOBS: Record<string, string> = {
  "demo-checking": "Paycheck lands here. Pays the bills and both cards, and keeps a cushion on top",
  "demo-savings": "Emergency reserve, about 3 months of spending",
  "demo-chase": "Everyday spending, paid in full",
  "demo-citi": "Everything the Chase card doesn't earn extra on, paid in full",
  "demo-brokerage": "Long-term investing after the 401(k) and IRA are full",
  "demo-401k": "Retirement: full match first, then up to the yearly limit",
};

/**
 * What the made-up person's agent made of their repeating charges (decision 0018), keyed as
 * src/spending/spending.ts keys payees. The gym becomes an action to approve; Netflix stays.
 */
const DEMO_REVIEWS: Pick<
  typeof recurringReview.$inferInsert,
  "merchant" | "verdict" | "reason" | "amount"
>[] = [
  {
    merchant: "anytime-fitness",
    verdict: "cancel",
    reason:
      "You told me you've been running outside since spring and haven't been to the gym, so it's $45 a month for nothing.",
    amount: "44.99",
  },
  {
    merchant: "netflix",
    verdict: "keep",
    reason:
      "You watch it most weeks, and the new price is Netflix's own list price for Standard, so asking won't bring it down.",
    amount: "19.99",
  },
];

/**
 * Fills a fresh demo database with the made-up household through the same path real data takes:
 * link, sync, record the 401(k) and IRA, set rules, instructions and account jobs, then find and price what's in the
 * wrong place and draft the actions, and (with `connectProposer`) play a few weeks of approving
 * and carrying them out.
 */
export async function seedDemo(
  db: Db,
  household: DemoHousehold,
  products: ProductTools,
  connectAgentDb: (userId: string) => AgentDb,
  opts: {
    userId?: string;
    instructionsFile?: string;
    /** As tidysum_proposer, for the agent's reports: given, the household gets weeks of history. */
    connectProposer?: (userId: string) => AgentDb;
  } = {},
): Promise<{ userId: string; plaid: DemoPlaid; cipher: TokenCipher; agentDb: AgentDb }> {
  await runMigrations(db);
  // Where this run's records begin, so the history can date them back.
  const [{ seedStart }] = (await db.execute(sql`select clock_timestamp() as "seedStart"`)).rows as [
    { seedStart: string },
  ];
  // A fresh demo database has one user, made by the migration.
  const userId = opts.userId ?? (await resolveUserId(db, {}));
  await db
    .update(appUser)
    .set({ displayName: "Demo household", investingEnabled: true })
    .where(eq(appUser.id, userId));

  const plaid = new DemoPlaid(household);
  // A throwaway key: the demo's "access tokens" are made up and the database is reset each run.
  const cipher = new TokenCipher(randomBytes(32).toString("base64"));
  const now = () => new Date();
  for (const inst of household.institutions) {
    const itemId = await linkItem(db, plaid, cipher, userId, inst.token);
    const r = await syncItem(db, plaid, cipher, itemId, now);
    if (r.status !== "succeeded") throw new Error(`demo sync of ${inst.name} failed: ${r.error}`);
  }

  const [k401] = await db
    .select({ id: account.id })
    .from(account)
    .where(eq(account.plaidAccountId, household.workplace.plaidAccountId));
  if (!k401) throw new Error("demo 401(k) account missing after sync");
  await setWorkplacePlan(db, userId, k401.id, household.workplace.facts);
  await setIraYear(db, userId, household.ira);
  await activatePolicy(db, userId, parsePolicy(household.policy));
  await setInstructions(
    db,
    userId,
    await readFile(
      opts.instructionsFile ?? new URL("../../docs/instructions.example.md", import.meta.url),
      "utf8",
    ),
  );
  // Written by the made-up person's agent, as a real one would on its first run.
  for (const [plaidAccountId, job] of Object.entries(DEMO_JOBS)) {
    await db
      .update(account)
      .set({ job, jobBy: "agent" })
      .where(and(eq(account.plaidAccountId, plaidAccountId), eq(account.userId, userId)));
  }

  // What the made-up person's agent said about their repeating charges on its first check-in.
  for (const r of DEMO_REVIEWS) {
    await db.insert(recurringReview).values({ userId, ...r, reviewedBy: "agent" });
  }

  // The cash yardstick, as Treasury published it, so idle cash is priced without a network fetch.
  await db
    .insert(marketReading)
    .values({ series: TREASURY_SERIES, day: TBILL_13W.day, value: TBILL_13W.yield })
    .onConflictDoNothing();

  const agentDb = connectAgentDb(userId);
  const securities = products.loadSecurityCatalog
    ? await products.loadSecurityCatalog()
    : undefined;
  const findAndDraft = async () => {
    await refreshMisallocations(db, agentDb, userId, await loadCatalogs(products), household.today);
    await draftActions(
      db,
      userId,
      now(),
      securities ? await readAllocation(agentDb, securities, household.today) : undefined,
      await readWorkplacePlans(agentDb),
    );
  };
  await findAndDraft();
  if (opts.connectProposer) {
    const proposer = opts.connectProposer(userId);
    try {
      await playDemoHistory(db, agentDb, proposer, userId, household.today, seedStart);
    } finally {
      await proposer.end();
    }
  }
  // The tools its agent said it has on its last check-in, two hours ago (after the history and
  // before the look below, so the log stays in order).
  await db.insert(auditEvent).values({
    userId,
    at: new Date(Date.now() - 2 * 3600_000),
    actor: DEMO_TOOL_REPORT.actor,
    event: TOOLS_REPORTED,
    data: { servers: DEMO_TOOL_REPORT.servers },
  });
  // Tidysum looks again after the history, as it does every hour: what the done and approved
  // actions changed reaches the open ones.
  if (opts.connectProposer) await findAndDraft();

  return { userId, plaid, cipher, agentDb };
}
