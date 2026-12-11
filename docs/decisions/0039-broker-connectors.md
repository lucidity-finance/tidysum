# 0039: Brokers' own MCP servers, added to the owner's agents

Date: 2026-12-11
Status: accepted (the owner asked whether connecting an agent to Tidysum could bring every broker
integration along, picked "setup adds them" over a gateway, and then "your brokers, added
automatically")

## Context

Some brokers now run official remote MCP servers: an agent signs in with the broker's own login and
can read accounts and place or prepare orders. Until now Tidysum only noticed them (decision 0023):
the Agent page showed Robinhood's as "Not added" with a command to paste, for Claude Code and Codex.

Two ways to make them come along with Tidysum:

- **A gateway:** Tidysum connects to each broker's server and passes its tools through as its own.
  The agent connects once and gets everything, but Tidysum then holds broker logins that can trade.
  Decision 0023 already ruled that out.
- **Tidysum writes them into the agent's own settings,** the way `tidysum agent setup` adds Tidysum's
  server and Playwright's. The owner signs in to each broker inside the agent. Tidysum never touches
  the login, and still sees the tool in the agent's settings and guides its use.

## Decision

**Tidysum adds a linked broker's own MCP server to every agent connected to it.**

- Brokers with official servers, checked on each broker's own pages (December 2026), are in
  `KNOWN_TOOLS` with `add` (src/tools/agentTools.ts): Robinhood (orders in a separate account the
  owner funds; Trade approvals is a setting), Schwab, Interactive Brokers and Webull (orders always
  wait for the owner at the broker, by their own account), and Public (places orders without
  asking: added only on the owner's own `tidysum agent add public`, never by itself, and the rules
  keep the agent to reading with it). Schwab says its server works only in the Claude app and ChatGPT,
  so it isn't written anywhere else. Brokers without an official server (Vanguard, Fidelity, Chase)
  and community servers are left out.
- **When:** the running Tidysum checks after each sync (src/tools/brokerAdds.ts), one pass at a
  time. For each linked broker (a bank connection, not a CSV import or a disconnected one;
  whole-word match on the institution's name) and each agent whose settings have Tidysum's server,
  it adds the broker's server once. Every pair it writes or finds is remembered in the audit log
  (`agent.tool_added`, shown in the Agent page's history with how to sign in; `agent.tool_seen`
  when the agent had it already or a server of the owner's has its name), so a server the owner
  removes stays removed. A failed write is tried again next pass (logged once); one Tidysum can't
  write (the Claude app, or an agent the broker doesn't support) isn't remembered. Commands it runs
  get no input and time out after a minute.
- **How:** each agent in its own format: `claude mcp add --transport http --scope user` for Claude
  Code, a `url` table in Codex's config.toml, `httpUrl` for Gemini CLI, `serverUrl` for
  Antigravity, `url` for Cursor. The Claude app keeps remote servers in the account, not its file,
  so the owner adds them there (Settings, Connectors); the page says so. An entry the agent has
  already, by address or by name, is never changed. Codex's file is left alone when the name is
  defined in any TOML form, or servers sit in one `[mcp_servers]` table: a second definition would
  stop Codex from loading it.
- **Commands:** `tidysum agent add <broker|all>` adds one now; `tidysum agent setup --broker <b>`
  does it during setup; `--no-brokers` writes `TIDYSUM_ADD_BROKERS=off`, which serve reads afresh.
- **Agent page:** a broker's server in an agent's settings that the agent hasn't shown it can use
  (no report listing its tools, or calling one) reads "has it, once you sign in: <how, per agent>".
  A broker no agent has offers the one `tidysum agent add` command, and the Claude app's screen.
- The rules (MCP instructions, AGENT_RULES, the skill) name the brokers: trading tools only for an
  approved action's order, as a limit order, and only while the broker makes the owner place or
  confirm each order; never Public's. For the brokers that say orders always wait, the agent checks
  the tool's reply shows the order waiting, and reports `confirms_each: false` if one went through;
  the newest report sets the page's state for every broker. The Accounts page's "Your agent can
  trade here" counts only a broker with its own approvals that an agent has signed in to.

## Consequences

- Linking a broker is the owner's go-ahead for its server to appear in their agents; nothing new to
  approve. The sign-in stays with the owner, at the broker.
- Tidysum writes to agents' settings from the background service, not only from a terminal. It only
  adds, only to agents already connected to it, and only once per agent and broker.
- Broker servers and their client support change: recheck the list before a release.
