import { and, eq, inArray, ne } from "drizzle-orm";
import { type AddBrokersFn, addBrokers, addsBrokers, type Run } from "../agentSetup.js";
import type { Db } from "../db/client.js";
import { auditEvent, item } from "../db/schema.js";
import { brokersLinked } from "./agentTools.js";

// Linked brokers' own MCP servers, added by the running Tidysum (decision 0039). When the owner
// links Robinhood (or another broker with an official MCP server), Tidysum adds that server to
// every agent on this computer that has Tidysum's, once per agent and broker: an entry the owner
// later removes stays removed. The owner signs in to it from the agent; Tidysum never holds that
// login. TIDYSUM_ADD_BROKERS=off turns this off (tidysum agent setup --no-brokers).

/** Added now: shown in the Agent page's history, with how to sign in. */
export const TOOL_ADDED = "agent.tool_added";
/** Found there already, or a server of the owner's has its name: remembered, not shown. */
export const TOOL_SEEN = "agent.tool_seen";

export interface BrokerAddsResult {
  added: number;
  failed: number;
}

/**
 * One pass: the brokers linked now, against the agents connected to Tidysum, leaving out each
 * agent and broker handled before. Never changes an agent's existing entry.
 */
export async function addLinkedBrokers(
  db: Db,
  userId: string,
  opts: { env?: NodeJS.ProcessEnv; run?: Run; home?: string; add?: AddBrokersFn } = {},
): Promise<BrokerAddsResult> {
  const none = { added: 0, failed: 0 };
  if (!addsBrokers(opts.env)) return none;
  // Passes can meet (a sync, the hourly one, waking): one at a time, or both would add.
  if (going) return none;
  going = true;
  try {
    return await pass(db, userId, opts);
  } finally {
    going = false;
  }
}

let going = false;
/** Failures already logged, so a retry each pass doesn't fill the log. */
const logged = new Set<string>();

async function pass(
  db: Db,
  userId: string,
  opts: { run?: Run; home?: string; add?: AddBrokersFn },
): Promise<BrokerAddsResult> {
  const none = { added: 0, failed: 0 };
  // Linked through a bank connection now: not a CSV import, not one the owner disconnected.
  const items = await db
    .select({ name: item.institutionName })
    .from(item)
    .where(and(eq(item.userId, userId), ne(item.status, "disconnected"), ne(item.source, "csv")));
  const tools = brokersLinked(items.map((i) => i.name));
  if (!tools.length) return none;
  const before = await db
    .select({ data: auditEvent.data })
    .from(auditEvent)
    .where(and(eq(auditEvent.userId, userId), inArray(auditEvent.event, [TOOL_ADDED, TOOL_SEEN])));
  const done = new Set(
    before.map((e) => {
      const d = e.data as { agent_id?: string; tool?: string };
      return `${d.agent_id}\n${d.tool}`;
    }),
  );
  const results = await (opts.add ?? addBrokers)({
    tools,
    skip: (agent, tool) => done.has(`${agent}\n${tool}`),
    ...(opts.run ? { run: opts.run } : {}),
    ...(opts.home ? { home: opts.home } : {}),
  });
  let added = 0;
  let failed = 0;
  for (const r of results) {
    // A failure is tried again next pass; the rest is settled for good.
    if (r.result === "failed") {
      failed++;
      const key = `${r.agent}\n${r.tool}`;
      if (!logged.has(key)) console.error(`brokers: ${r.agentName}: ${r.line}`);
      logged.add(key);
      continue;
    }
    // Nothing written, and worked out again cheaply each pass: a later release may widen where a
    // broker's server works, or the owner may connect the Claude app's file one day.
    if (r.result === "unsupported" || r.result === "manual") continue;
    if (r.result === "added") added++;
    await db.insert(auditEvent).values({
      userId,
      actor: "tidysum",
      event: r.result === "added" ? TOOL_ADDED : TOOL_SEEN,
      proposalId: null,
      data: {
        agent: r.agentName,
        agent_id: r.agent,
        tool: r.tool,
        tool_name: r.toolName,
        server: r.server,
        result: r.result,
        ...(r.sign_in ? { sign_in: r.sign_in } : {}),
      },
    });
  }
  return { added, failed };
}
