import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentDb } from "../mcp/agentDb.js";
import { clientActor, recordAgentEvent } from "../mcp/callLog.js";
import {
  isBrowser,
  ReportedServer,
  type StoredServer,
  storedServers,
  type ToolReport,
} from "./agentTools.js";

// What the owner's agent says about its own tools (decision 0023). Tidysum can read the settings
// of agents on this computer, but not which of those tools actually work, nor the tools of an
// agent elsewhere (ChatGPT, a claude.ai connector). So the agent reports them at its check-in,
// as an audit event: the latest report per agent is what the page shows.

export const TOOLS_REPORTED = "agent.tools_reported";

/** How long a report counts: an agent that stopped reporting has stopped checking. */
const REPORT_DAYS = 30;

/** Each agent's latest report from the last month, newest first. */
export async function readToolReports(db: AgentDb): Promise<ToolReport[]> {
  const { rows } = await db.query<{ actor: string; at: string; data: { servers?: unknown } }>(
    `select distinct on (actor) actor, at, data
       from audit_event
      where event = $1 and at > now() - make_interval(days => $2)
      order by actor, at desc`,
    [TOOLS_REPORTED, REPORT_DAYS],
  );
  return rows
    .map((r) => ({
      actor: r.actor,
      at: new Date(r.at).toISOString(),
      servers: Array.isArray(r.data.servers) ? (r.data.servers as StoredServer[]) : [],
    }))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * Whether any report this month listed a browser. An agent's daily run often has none (no
 * Chrome, no computer use) and reports under the same name as its interactive sessions, so its
 * latest report alone would say the owner has no browser.
 */
export async function browserReportedLately(db: AgentDb): Promise<boolean> {
  const { rows } = await db.query<{ data: { servers?: unknown } }>(
    `select data from audit_event
      where event = $1 and at > now() - make_interval(days => $2)`,
    [TOOLS_REPORTED, REPORT_DAYS],
  );
  return rows.some(
    (r) =>
      Array.isArray(r.data.servers) &&
      (r.data.servers as StoredServer[]).some((s) => typeof s?.name === "string" && isBrowser(s)),
  );
}

/** report_tools: the agent lists its other MCP servers, whether each works, and their safety setting. */
export function registerToolReport(server: McpServer, proposer: AgentDb) {
  server.registerTool(
    "report_tools",
    {
      title: "Report your other tools",
      description:
        "Tells Tidysum which other MCP servers you have besides Tidysum (a browser, Robinhood's " +
        "trading server, ...), so the owner sees on the Accounts page what you can reach and " +
        "whether it works. Call it once per check-in, with every server you can see. A browser " +
        "your app has built in (computer use, a browser extension) counts too: list it under its " +
        "own name, such as claude-in-chrome or computer-use, without opening or capturing anything " +
        "with it. For each other server, " +
        "make one harmless read call if you may (Robinhood: get_trade_approval_setting) and say " +
        "whether it worked; for a server that can trade or pay, say whether the service itself " +
        "makes the owner confirm each order (confirms_each). Never include keys, tokens, " +
        "account numbers or anything from its results beyond that.",
      inputSchema: {
        servers: z.array(ReportedServer).max(60).describe("every MCP server you have but Tidysum"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (a) => {
      const servers = storedServers(a.servers);
      await recordAgentEvent(proposer, clientActor(server), TOOLS_REPORTED, { servers });
      const text = JSON.stringify({ recorded: servers.length, servers }, null, 2);
      return { content: [{ type: "text" as const, text }] };
    },
  );
}
