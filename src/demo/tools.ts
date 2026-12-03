import { type AgentServers, storedServers } from "../tools/agentTools.js";

// The made-up person's agent and its other tools (decision 0023): Claude Code with Robinhood's
// trading server and a browser, as its settings would list them and as it reported them on its
// last check-in, Trade approvals on.

export const DEMO_AGENT_SERVERS: AgentServers[] = [
  {
    agent: "claude-code",
    name: "Claude Code",
    found: true,
    connected: true,
    servers: [
      {
        name: "robinhood-trading",
        transport: "http",
        host: "agent.robinhood.com",
        known: "robinhood-trading",
      },
      { name: "playwright", transport: "stdio", program: "@playwright/mcp", known: "browser" },
    ],
  },
];

export const DEMO_TOOL_REPORT = {
  actor: "mcp:claude-code",
  servers: storedServers([
    {
      name: "robinhood-trading",
      url: "https://agent.robinhood.com/mcp/trading",
      tools: ["get_accounts", "get_portfolio", "get_trade_approval_setting", "review_equity_order"],
      works: true,
      confirms_each: true,
    },
    { name: "playwright", tools: ["browser_navigate", "browser_click"], works: true },
  ]),
};
