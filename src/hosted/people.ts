import { AgentRuns, checkSchedule } from "../actions/schedule.js";
import type { TokenCipher } from "../crypto/tokenCipher.js";
import { type Db, outliveDatabase } from "../db/client.js";
import { loggable } from "../db/loggable.js";
import { type AgentDb, connectAgent, connectProposer, connectTenant } from "../mcp/agentDb.js";
import { nameClient } from "../mcp/callLog.js";
import { createTidysumMcpServer, type PolicyTools, type ProductTools } from "../mcp/server.js";
import { reassessUser } from "../passes.js";
import type { PlaidGateway } from "../plaid/gateway.js";
import type { PlaidWebhookVerifier } from "../plaid/webhookVerifier.js";
import { loadActivePolicy } from "../policy/store.js";
import { createApp, serveMcp } from "../server/app.js";
import type { SimpleFinClient } from "../simplefin/client.js";
import type { SyncScheduler } from "../sync/scheduler.js";
import { Turns, within } from "./limits.js";

export interface PeopleDeps {
  databaseUrl: string;
  /** This server's public https origin. */
  origin: string;
  plaid: PlaidGateway;
  /** Whether the operator set up Plaid for everyone here. */
  offersPlaid: boolean;
  cipher: TokenCipher;
  scheduler: SyncScheduler;
  verifier: PlaidWebhookVerifier;
  simplefin: SimpleFinClient;
  daysRequested: number;
  products: (agentDb: AgentDb) => ProductTools;
  today: () => string;
}

interface Person {
  db: Db;
  agentDb: AgentDb;
  policy: PolicyTools;
  products: ProductTools;
  app: ReturnType<typeof createApp>;
  usedAt: number;
  /** Requests and passes using the connections now: they are closed only once there are none. */
  uses: number;
  closed: boolean;
  pages: Turns;
  calls: Turns;
}

/** Forget someone's app once nobody has used it for this long. */
const IDLE_MS = 30 * 60_000;
/**
 * Few connections each, given back after a second, because everyone shares Postgres's limit. One
 * that can't be had in time fails that request instead of holding it for good.
 */
const LIMITS = { max: 2, idleTimeoutMillis: 1000, connectionTimeoutMillis: 20_000 };

/** This person deleted their account a moment ago. */
export class Gone extends Error {}

/**
 * Each person's own Tidysum on a shared server (decision 0045): the same pages, tools and passes
 * as a single-user install, on database connections that can only see that person's rows.
 */
export class People {
  private readonly open = new Map<string, Person>();
  /** Deleted since this server started, so a pass already going doesn't open them again. */
  private readonly gone = new Set<string>();

  constructor(private readonly deps: PeopleDeps) {}

  private person(userId: string): Person {
    const known = this.open.get(userId);
    if (known) return known;
    if (this.gone.has(userId)) throw new Gone("this account was deleted");
    const d = this.deps;
    const db = connectTenant(d.databaseUrl, userId, LIMITS);
    const agentDb = connectAgent(d.databaseUrl, userId, LIMITS);
    const proposer = connectProposer(d.databaseUrl, userId, LIMITS);
    // A dropped idle connection (Postgres restarting) must not end everyone's server.
    for (const pool of [db.$client, agentDb, proposer]) outliveDatabase(pool);
    const products = d.products(agentDb);
    const app = createApp({
      db,
      agentDb,
      userId,
      signedIn: true,
      hosted: { plaid: d.offersPlaid, mcpUrl: `${d.origin}/mcp` },
      plaid: d.plaid,
      cipher: d.cipher,
      scheduler: d.scheduler,
      verifier: d.verifier,
      simplefin: d.simplefin,
      daysRequested: d.daysRequested,
      linkSessionRetryMs: 1000,
      products,
      // For when their agent last checked in. No commands and no addresses: this server never
      // starts anyone's agent, and none of its own settings may apply to them.
      agentRuns: new AgentRuns(db, agentDb, userId, () => ({ command: undefined, hours: [8, 21] })),
    });
    const person = {
      db,
      agentDb,
      products,
      app,
      policy: { proposer, loadPolicy: () => loadActivePolicy(agentDb), hosted: true },
      usedAt: Date.now(),
      uses: 0,
      closed: false,
      pages: new Turns(6, 60),
      calls: new Turns(4, 40),
    };
    this.open.set(userId, person);
    return person;
  }

  private async using<T>(userId: string, work: (p: Person) => Promise<T>): Promise<T> {
    const p = this.person(userId);
    p.uses++;
    try {
      return await work(p);
    } finally {
      p.uses--;
      if (p.closed && p.uses === 0) await end(p);
    }
  }

  /** Answers a signed-in person's request to their own pages. */
  page(userId: string, request: Request): Promise<Response> {
    return this.using(userId, (p) => {
      p.usedAt = Date.now();
      return p.pages.take(async () => p.app.fetch(request));
    });
  }

  /** Answers one MCP request from an agent this person let in. */
  mcp(userId: string, clientName: string, request: Request): Promise<Response> {
    return this.using(userId, (p) => {
      p.usedAt = Date.now();
      return p.calls.take(() => {
        const server = createTidysumMcpServer(p.agentDb, p.policy, p.products, { research: false });
        nameClient(server, clientName);
        return serveMcp(request, server);
      });
    });
  }

  /** What a single-user install does after a sync and every hour, for one person. */
  reassess(userId: string): Promise<void> {
    return this.using(userId, async ({ db, agentDb, products }) => {
      const { today } = this.deps;
      await reassessUser({ db, agentDb, userId, products, today });
      const now = new Date();
      // No way to notify anyone from here: what is due shows on their pages and to their agent.
      await checkSchedule(db, agentDb, userId, today(), { hour: now.getUTCHours(), now });
    });
  }

  /** Lets go of someone's connections, once what is using them is done. */
  async close(userId: string): Promise<void> {
    const p = this.open.get(userId);
    if (!p) return;
    this.open.delete(userId);
    p.closed = true;
    if (p.uses === 0) await end(p);
  }

  /** For someone whose account was just deleted: closes them, and opens them no more. */
  async forget(userId: string): Promise<void> {
    this.gone.add(userId);
    await this.close(userId);
  }

  async closeIdle(now = Date.now()): Promise<void> {
    for (const [id, p] of this.open) if (now - p.usedAt > IDLE_MS) await this.close(id);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.open.keys()].map((id) => this.close(id)));
  }
}

/** A pool waits for every connection to come back; one that never does mustn't hold up the rest. */
const end = (p: Person) =>
  within(Promise.all([p.db.$client.end(), p.agentDb.end(), p.policy.proposer.end()]), 10_000).catch(
    (err) => console.error("closing connections:", loggable(err)),
  );
