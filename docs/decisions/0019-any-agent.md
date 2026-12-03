# 0019: Any agent, not one in particular

Date: 2026-12-03
Status: accepted (the owner: "it looks like we have coupled tidysum to claude code? not great..")

## Context

Tidysum is bring-your-own-agent (decision 0005), and its interface was always an MCP server. But
everything around that server assumed Claude Code: `tidysum agent setup` only connected Claude
Code (its MCP list, its skills folder, its permission rules) and made it the daily run's agent,
the installer offered setup only when it found `claude`, and the Agent page, README and guide
said "it connects Claude Code; any other MCP client can run tidysum mcp". For anyone with another
agent, the happy path stopped at a footnote.

The daily run itself was already neutral: `TIDYSUM_AGENT_COMMAND` is any shell command, and the
request in `TIDYSUM_AGENT_PROMPT` names only Tidysum's tools and skill.

## Decision

- **The MCP server is the product's interface; agents are entries in a table.** `src/agentSetup.ts`
  has one entry per agent it knows: how to find it (its command or settings folder), where its MCP
  servers live and in what format, where it reads Agent Skills (SKILL.md), how it lets a server's
  tools run without asking, and, if it can run without a window, the command for the daily run.
  Today: Claude Code, Codex, Gemini CLI, Antigravity, Claude Desktop and Cursor. Adding one is one
  entry and a test.
- **`tidysum agent setup` connects every agent it finds**, or the ones named
  (`tidysum agent setup codex cursor`). It writes each agent's own settings file where it has one
  (JSON `mcpServers`, Codex's TOML), and uses the agent's own command only where the settings
  aren't a file meant for people (Claude Code). An entry already there is left alone, so the
  owner's edits stay. Apps started outside a terminal get full paths and a PATH with Node on it.
- **The skill is the Agent Skills standard**, linked into each agent's skills folder (shared
  folders once). Agents without skills get the same workflow from the MCP prompt
  `carry_out_action`.
- **Asking before each tool**: only Tidysum's own tools are let through (Claude Code allow rules,
  Codex `default_tools_approval_mode`, Gemini CLI `trust`). Where an agent keeps that in a
  place a file can't set, setup says to allow them the first time. Never a blanket "skip all
  permissions" flag: the daily run is unattended.
- **The daily run** goes to the first connected agent with a windowless mode, in the table's
  order, unless `TIDYSUM_AGENT_COMMAND` is set already (`--daily <agent>` picks one). An owner's
  existing command is never changed.
- **`tidysum agent list`** shows which agents are here and connected, and prints the server's
  settings for any other MCP client. The Agent page points to both, and to `/mcp` over HTTP.
- **"Last heard from"** on the Agent page counts anything the agent wrote to Tidysum (ordering
  the queue, notes, account jobs, fact checks), not only the activity feed's events, which left a
  check-in that only ordered actions showing as days old.

## Not chosen

- A Tidysum-specific agent config format or plugin system: each agent already has one, and the
  owner should find Tidysum in their agent's own settings, where they look.
- Guessing settings for agents whose formats we couldn't confirm. They get `tidysum agent list`.
