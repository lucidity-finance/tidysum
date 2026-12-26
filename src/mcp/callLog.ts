import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loggable } from "../db/loggable.js";
import type { AgentDb } from "./agentDb.js";

// The agent's activity log (decision 0020): every tool call the owner's agent makes leaves an audit
// event, so the Agent page can show what it looked at as well as what it changed. Writes already
// record their own events (action.*, proposal.created, actions.ordered, card.*, ...); this adds the
// reads (`agent.looked`) and every call Tidysum refused (`agent.refused`). It wraps registerTool
// before any tool is registered, so a new tool can't leave it out.

export const LOOKED = "agent.looked";
export const REFUSED = "agent.refused";

/** Who is calling, as audit events name an agent: `mcp:` and the client's own name. */
export const clientActor = (server: McpServer) =>
  `mcp:${signedInAs.get(server) ?? server.server.getClientVersion()?.name ?? "unknown"}`;

/**
 * Agents that signed in (OAuth, decision 0045) are named by what the person let in, since a
 * stateless HTTP request carries no client name of its own.
 */
const signedInAs = new WeakMap<McpServer, string>();
export const nameClient = (server: McpServer, name: string) => void signedInAs.set(server, name);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEXT_MAX = 80;

/** Runs of six or more digits (codes, account numbers) are masked; dates and ids are kept. */
function scalar(v: unknown): unknown {
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  if (typeof v !== "string") return undefined;
  if (UUID.test(v)) return v;
  const masked = v.replace(/(?:\d[ -]?){5,}\d/g, (m) =>
    /^\d{4}-\d{2}-\d{2}$/.test(m) ? m : "••••",
  );
  return masked.length > TEXT_MAX ? `${masked.slice(0, TEXT_MAX)}…` : masked;
}

/**
 * What a call asked for, short enough to keep for every call: scalars as they were (long text cut,
 * digit runs masked), short lists of scalars, and the length of anything bigger.
 */
export function argSummary(args: unknown): Record<string, unknown> | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      out[k] =
        v.length <= 5 && v.every((x) => typeof x !== "object" || x === null)
          ? v.map(scalar)
          : `${v.length} items`;
      continue;
    }
    const s = scalar(v);
    if (s !== undefined) out[k] = s;
  }
  return Object.keys(out).length ? out : null;
}

type Handler = (...rest: unknown[]) => unknown;
interface ToolConfig {
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

/** Writes one event for the calling agent; a failed write never fails the tool call. */
export async function recordAgentEvent(
  proposer: AgentDb,
  actor: string,
  event: string,
  data: object,
  proposalId: string | null = null,
) {
  try {
    await proposer.query(
      `insert into audit_event (user_id, actor, event, proposal_id, data)
       values (tidysum_session_user(), $1, $2, $3, $4)`,
      [actor, event, proposalId, data],
    );
  } catch (err) {
    console.error(`tidysum: couldn't log ${event}:`, loggable(err));
  }
}

/**
 * From here on, every tool registered on `server` logs its calls: a read once it answered, and any
 * call that failed (Tidysum refused it, or the input was wrong) with why.
 */
export function logToolCalls(server: McpServer, proposer: AgentDb, actor: () => string) {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: ToolConfig,
    handler: Handler,
  ) => unknown;
  const wrapped = (name: string, config: ToolConfig, handler: Handler) =>
    register(name, config, async (...rest: unknown[]) => {
      const args = config.inputSchema ? argSummary(rest[0]) : null;
      try {
        const result = await handler(...rest);
        if (config.annotations?.readOnlyHint) {
          await recordAgentEvent(proposer, actor(), LOOKED, { tool: name, args });
        }
        return result;
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        await recordAgentEvent(proposer, actor(), REFUSED, {
          tool: name,
          args,
          error: why.length > 300 ? `${why.slice(0, 300)}…` : why,
        });
        throw err;
      }
    });
  (server as unknown as { registerTool: typeof wrapped }).registerTool = wrapped;
}
