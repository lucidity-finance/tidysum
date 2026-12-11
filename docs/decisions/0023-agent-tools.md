# 0023: Your agent's tools, seen from Tidysum

Date: 2026-12-03
Status: accepted (the owner: "in addition to the account connections we should be able to see all
of the MCPs that we are connected to (e.g. i want to start using robinhood mcp for stock trading)
and i want to see that tidysum and my agent are connected to it"; picked "through your agent")

## Context

Tidysum's owner sees every linked bank on the Accounts page, and their agent on the Agent page.
But the agent has other tools besides Tidysum's MCP server: a browser, and now brokers' own
servers. Robinhood's Agentic Trading MCP (`https://agent.robinhood.com/mcp/trading`, 2026) lets
an agent trade in a separate Robinhood account the owner funds, and read every Robinhood account.
Its **Trade approvals** setting (the MCP account's Agent Settings, Safety Controls) makes every
order the agent places wait until the owner places it in the Robinhood app. It is off by default.

The owner couldn't see which of these tools their agent has, whether they work, or whether a tool
that can move money still waits for them.

## Decision

- **Tidysum never connects to these servers itself.** The owner's agent holds the Robinhood link
  (its login can't be limited to reading); Tidysum holds no key that can trade, as before
  ("nothing may move money without an approved proposal"). Tidysum sees Robinhood's accounts
  through the bank link it already has (Plaid, SimpleFIN), and sees the tool through the agent.
- **Two sources, one picture.** Tidysum reads each agent's own MCP settings on this computer
  (`src/agentSetup.ts` AGENTS: `~/.claude.json` with its per-folder servers, Codex's
  `config.toml`, the `mcpServers` files of Gemini CLI, Antigravity, Claude Desktop and Cursor),
  keeping only each server's name, host and program: never headers, environment, query strings or
  other arguments, which can hold keys. And the agent reports what it sees from inside with the
  MCP tool `report_tools` at each check-in: every server, whether one harmless read call worked,
  and, for a broker's or card's server, whether the service makes the owner confirm each order.
  That covers agents whose settings aren't files here (ChatGPT, claude.ai connectors). Reports are
  audit events (`agent.tools_reported`); the latest one per agent from the last 30 days counts.
- **Known tools** (`KNOWN_TOOLS` in `src/tools/agentTools.ts`) say what a tool does, which
  institution it works on, what it can do (read, trade, pay, browse) and its own safety setting:
  Robinhood trading, the Robinhood agentic card, browsers. Others show by their own name.
- **The Agent page** (on the Accounts page until 2026-12-11) gets "Your agent's tools": one row per tool, with each agent that has it
  and when it last worked, whether Tidysum sees that institution's accounts, the safety setting's
  state (amber when it is off), and the trading rule. A linked Robinhood says "Your agent can trade
  here". A known tool for a linked institution that no agent has is offered with each connected
  agent's own add command (`claude mcp add --transport http --scope user ...`, `codex mcp add`).
- **Trading through a broker's tools** keeps the owner's hand on every order: the agent uses them
  only for the order an approved action names, only as a limit order, and only while the broker
  makes the owner place each order (Trade approvals on, read with `get_trade_approval_setting`);
  otherwise it prepares the order on the website as before. A new rule in `AGENT_RULES`, the skill
  and the server's instructions.

## Not chosen

- Tidysum signing in to Robinhood's MCP itself, to read the trading account directly. Its login
  can trade, and Plaid already gives the balances and holdings.
- Running each agent's own `mcp list` command for health: it starts every server (slow, side
  effects) and reports unauthenticated remote servers as connected. The agent's own report of a
  real call is the better signal.

## Limits

Tidysum can't see inside the agent's calls to other servers: the limit-order rule is the agent's
instruction, and Robinhood's own setting is what enforces the owner's OK. An unattended daily run
whose command allows only Tidysum's tools can list its servers but not call them, so it reports
them without saying whether they work.

## Update (2026-12-11)

The section moved to the Agent page: it is about the agent, and most of its rows (browsers, notes
and mail tools) have nothing to do with a linked account. Accounts keeps only the line on a linked
broker ("Your agent can trade here"). Browsers show as one row, "Can use websites", saying which
ones each agent has; a tool the settings name by host and a report by name shows once; an agent's
word carries a date only when something went wrong or it is older than two weeks and the settings
here don't show the tool. Tools that don't touch money (notes, mail, code tools) aren't shown at all.
