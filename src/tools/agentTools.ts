import { basename } from "node:path";
import { z } from "zod";

// The owner's agents' other tools (decision 0023): the MCP servers each agent has besides
// Tidysum's, as the agent's own settings list them and as the agent itself reports them. Tidysum
// never connects to these servers and never holds their logins: it only shows what the agent can
// reach, what each can do, and whether the service's own safety setting (Robinhood's Trade
// approvals) keeps the owner in the loop.
//
// Settings files can hold keys, so only a server's name, its host and the program it runs are
// read from them: never its headers, environment, query string or other arguments.

/** One MCP server as an agent's settings have it, without anything secret. */
export interface ToolServer {
  /** Its name in the agent's settings, e.g. "robinhood-trading". */
  name: string;
  transport: "http" | "stdio";
  /** A remote server's host, e.g. "agent.robinhood.com". */
  host?: string;
  /** A local server's program: the package a runner starts (npx @playwright/mcp) or the command's name. */
  program?: string;
  /** Claude Code can keep a server for one folder only: that folder's name. */
  folder?: string;
  /** The KNOWN_TOOLS id it matches, if any. */
  known?: string;
}

/** What a tool lets an agent do. */
export type Power = "read" | "trade" | "spend" | "browse";

/** A tool Tidysum knows: what it does, and the service's own setting that keeps the owner in the loop. */
export interface KnownTool {
  id: string;
  /** Its name on the page; a tool known only by its kind (a browser) keeps the server's own name. */
  name?: string;
  matches(s: { name: string; url?: URL; program?: string }): boolean;
  /** Linked institutions whose name contains this (lowercase) are the accounts it works on. */
  institution?: string;
  powers: Power[];
  /** What it does, in one line. */
  does: string;
  /**
   * For a tool that can move money: the service's own setting that makes the owner confirm each
   * order or purchase, and where to turn it on.
   */
  approvals?: Approvals;
  /**
   * A broker's own remote MCP server (decision 0039): Tidysum adds it to the owner's agents when
   * the broker is linked, and offers it when no agent has it. The owner signs in to it from the
   * agent; Tidysum never holds that login.
   */
  add?: BrokerServer;
}

/** The service's own way of making the owner confirm each order or purchase. */
export interface Approvals {
  setting: string;
  where: string;
  on: string;
  /** Built into the service, nothing to turn on: every order waits for the owner there. */
  always?: boolean;
}

/** A broker's remote MCP server as an agent's settings take it. */
export interface BrokerServer {
  /** Its name in the agent's settings, e.g. "robinhood-trading". */
  name: string;
  /** Streamable HTTP; the agent signs in with the broker's own OAuth. */
  url: string;
  /** The word `tidysum agent add <word>` takes, e.g. "robinhood". */
  word: string;
  /** Only these agents (AGENTS ids) can sign in to it, where the broker says so. */
  agents?: string[];
  /**
   * Only on the owner's own `tidysum agent add`, never by itself on linking: a server that places
   * orders with no confirmation step at the broker (Public's).
   */
  askFirst?: boolean;
}

const ROBINHOOD_TRADING = "https://agent.robinhood.com/mcp/trading";

// A package's name or scope: @playwright/mcp, @browsermcp/mcp, server-puppeteer, mcp-playwright.
const BROWSER_PROGRAMS =
  /(^|[/@-])(playwright|chrome-devtools-mcp|puppeteer|browsermcp|browser-use)/i;
const BROWSER_NAMES = /playwright|chrome|browser|puppeteer|computer[-_ ]?use/i;

export const KNOWN_TOOLS: KnownTool[] = [
  {
    // Robinhood's Agentic Trading MCP (2026): trades in a separate account the owner funds, reads
    // every Robinhood account. https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/
    id: "robinhood-trading",
    name: "Robinhood trading",
    matches: (s) =>
      s.url?.hostname === "agent.robinhood.com" && s.url.pathname.startsWith("/mcp/trading"),
    institution: "robinhood",
    powers: ["read", "trade"],
    does: "Trades in the Robinhood account you set aside for your agent, and reads all your Robinhood accounts.",
    approvals: {
      setting: "Trade approvals",
      where: "In the Robinhood app: your MCP account, Agent Settings, Safety Controls.",
      on: "Every order waits for you to place it in the Robinhood app",
    },
    add: { name: "robinhood-trading", url: ROBINHOOD_TRADING, word: "robinhood" },
  },
  {
    // Schwab's MCP server (2026): prepares orders and changes, the owner submits each one; signs
    // in again every 7 days. Works in the Claude app and ChatGPT, not Claude Code (Schwab's FAQ).
    // https://www.schwab.com/trading/ai-integrations
    id: "schwab",
    name: "Schwab",
    matches: (s) => s.url?.hostname === "agent.schwab.com",
    institution: "schwab",
    powers: ["read", "trade"],
    does: "Prepares orders in your Schwab accounts for you to submit, and reads them.",
    approvals: {
      setting: "Orders wait for you",
      where: "Built into Schwab's connector.",
      on: "Every order waits for you to submit it at Schwab",
      always: true,
    },
    add: {
      name: "schwab",
      url: "https://agent.schwab.com/mcp",
      word: "schwab",
      agents: ["claude-desktop"],
    },
  },
  {
    // Interactive Brokers' MCP server: drafts orders the owner approves in IBKR, never submits.
    // https://claude.com/connectors/interactive-brokers
    id: "ibkr",
    name: "Interactive Brokers",
    matches: (s) => s.url?.hostname === "api.ibkr.com" && s.url.pathname.includes("/mcp"),
    institution: "interactive brokers",
    powers: ["read", "trade"],
    does: "Drafts orders in your Interactive Brokers account for you to approve, and reads it.",
    approvals: {
      setting: "Orders wait for you",
      where: "Built into Interactive Brokers' connector.",
      on: "Every order waits for your approval in your IBKR account",
      always: true,
    },
    add: { name: "ibkr", url: "https://api.ibkr.com/v1/api/mcp", word: "ibkr" },
  },
  {
    // Webull's Cloud MCP server (US): order instructions the owner confirms in the Webull app.
    // https://developer.webull.com/apis/docs/AI-friendly-Resources/mcp/
    id: "webull",
    name: "Webull",
    matches: (s) => s.url?.hostname === "api.webull.com" && s.url.pathname.startsWith("/mcp"),
    institution: "webull",
    powers: ["read", "trade"],
    does: "Prepares orders in your Webull account for you to confirm in the Webull app, and reads it.",
    approvals: {
      setting: "Orders wait for you",
      where: "Built into Webull's connector.",
      on: "Every order waits for you to confirm it in the Webull app",
      always: true,
    },
    add: { name: "webull", url: "https://api.webull.com/mcp", word: "webull" },
  },
  {
    // Public's MCP server: places orders without a confirmation step at Public, so Tidysum's rules
    // keep the agent to reading with it. https://public.com/mcp-trading
    id: "public",
    name: "Public",
    matches: (s) => s.url?.hostname === "mcp.public.com",
    // Not "public": that would match any bank with the word in its name.
    institution: "public.com",
    powers: ["read", "trade"],
    does: "Reads your Public account. It can place orders without asking you, so your agent prepares orders on Public's website instead.",
    add: { name: "public", url: "https://mcp.public.com/mcp", word: "public", askFirst: true },
  },
  {
    // Robinhood's agentic credit card: a virtual Gold Card the agent pays with.
    id: "robinhood-banking",
    name: "Robinhood card",
    matches: (s) => s.url?.hostname === "banking-agent.robinhood.com",
    institution: "robinhood",
    powers: ["read", "spend"],
    does: "Pays with a virtual Robinhood Gold Card, and reads your Robinhood card and banking.",
    approvals: {
      setting: "Approve each purchase",
      where: "In the Robinhood Banking app: your agent's card settings.",
      on: "Every purchase waits for your approval in the Robinhood app",
    },
  },
  {
    id: "browser",
    matches: (s) =>
      (s.program !== undefined && BROWSER_PROGRAMS.test(s.program)) || BROWSER_NAMES.test(s.name),
    powers: ["browse"],
    does: "Uses websites for your agent, signed in where you are.",
  },
];

export const knownTool = (id: string | undefined) => KNOWN_TOOLS.find((k) => k.id === id);

/** The brokers whose own MCP server Tidysum adds to the owner's agents (decision 0039). */
export const BROKER_TOOLS = KNOWN_TOOLS.filter(
  (k): k is KnownTool & { add: BrokerServer } => k.add !== undefined,
);

/** A broker by the word `tidysum agent add` takes, its id or its server's name. */
export const brokerTool = (word: string) => {
  const w = word.trim().toLowerCase();
  return BROKER_TOOLS.find((k) => k.add.word === w || k.id === w || k.add.name === w);
};

/**
 * The brokers whose accounts are linked, by institution name (whole words, any case), whose server
 * Tidysum adds by itself (not one that asks first).
 */
export function brokersLinked(institutions: (string | null | undefined)[]) {
  const names = institutions.map((n) => ` ${String(n ?? "").toLowerCase()} `);
  return BROKER_TOOLS.filter((k) => !k.add.askFirst).filter((k) =>
    names.some((n) =>
      new RegExp(`[^a-z0-9.]${(k.institution ?? k.add.word).replace(/[.]/g, "\\.")}[^a-z0-9]`).test(
        n,
      ),
    ),
  );
}

/** How the owner signs in to a broker's server from one agent, once Tidysum added it there. */
export function signInHow(agent: string, server: string): string {
  switch (agent) {
    case "claude-code":
      return `in Claude Code, type /mcp and pick ${server}`;
    case "codex":
      return `in a terminal, run codex mcp login ${server}`;
    case "gemini":
      return `in Gemini CLI, type /mcp auth ${server}`;
    case "cursor":
      return `in Cursor Settings, Tools & MCP, click Connect beside ${server}`;
    case "claude-desktop":
      return `in the Claude app, Settings, Connectors, click Connect beside ${server}`;
    default:
      return `in your agent's MCP settings, sign in to ${server}`;
  }
}

/** Whether a stored server is a browser, by what it matched then or by its name now. */
export const isBrowser = (s: { name: string; known?: string }) =>
  s.known === "browser" || (knownTool("browser")?.matches({ name: s.name }) ?? false);

/** Tidysum's own server, which every connected agent has: the Agent page shows that one. */
const isTidysum = (name: string) => name.toLowerCase() === "tidysum";

/** Runners whose first plain argument is the package they start. */
const RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx", "pipx", "dlx"]);

function url(v: unknown): URL | undefined {
  if (typeof v !== "string") return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? u : undefined;
  } catch {
    return undefined;
  }
}

/** The package a runner starts, without its version, or the command's own name. */
function program(command: unknown, args: unknown): string | undefined {
  if (typeof command !== "string" || !command.trim()) return undefined;
  const cmd = basename(command.trim());
  if (RUNNERS.has(cmd) && Array.isArray(args)) {
    const pkg = args.find((a) => typeof a === "string" && a !== "" && !a.startsWith("-"));
    if (typeof pkg === "string" && /^@?[\w.-]+(\/[\w.-]+)?(@[\w.^~-]+)?$/.test(pkg)) {
      return pkg.replace(/(.)@[\w.^~-]+$/, "$1");
    }
  }
  return cmd;
}

/** One server from a settings entry, or null when the entry isn't one. */
export function toolServer(name: string, entry: unknown, folder?: string): ToolServer | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const e = entry as Record<string, unknown>;
  // Claude Code and Cursor say url, Gemini CLI httpUrl, Antigravity serverUrl.
  const u = url(e.url) ?? url(e.httpUrl) ?? url(e.serverUrl);
  const prog = u ? undefined : program(e.command, e.args);
  if (!u && !prog) return null;
  const s: ToolServer = {
    name: name.slice(0, 80),
    transport: u ? "http" : "stdio",
    ...(u ? { host: u.hostname } : {}),
    ...(prog ? { program: prog } : {}),
    ...(folder ? { folder } : {}),
  };
  const known = KNOWN_TOOLS.find((k) => k.matches({ name, url: u, program: prog }));
  return known ? { ...s, known: known.id } : s;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The servers in an `mcpServers` object (Claude Desktop, Cursor, Gemini CLI, Antigravity). */
export function serversFromJson(config: unknown, folder?: string): ToolServer[] {
  if (!isObject(config) || !isObject(config.mcpServers)) return [];
  return Object.entries(config.mcpServers)
    .filter(([name]) => !isTidysum(name))
    .map(([name, e]) => toolServer(name, e, folder))
    .filter((s): s is ToolServer => s !== null);
}

/**
 * Claude Code's ~/.claude.json: the user's servers, and each folder's own (`claude mcp add`
 * without --scope keeps a server for the folder it ran in).
 */
export function serversFromClaudeJson(config: unknown): ToolServer[] {
  const out = serversFromJson(config);
  if (isObject(config) && isObject(config.projects)) {
    for (const [path, project] of Object.entries(config.projects)) {
      out.push(...serversFromJson(project, basename(path) || path));
    }
  }
  return out;
}

/** The servers in Codex's config.toml: `[mcp_servers.<name>]` tables with url or command and args. */
export function serversFromCodexToml(text: string): ToolServer[] {
  const out: ToolServer[] = [];
  let current: { name: string; entry: Record<string, unknown> } | null = null;
  const flush = () => {
    if (current && !isTidysum(current.name)) {
      const s = toolServer(current.name, current.entry);
      if (s) out.push(s);
    }
    current = null;
  };
  for (const line of text.split("\n")) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(#.*)?$/);
    if (header) {
      flush();
      const m = header[1]?.trim().match(/^mcp_servers\.(?:"([^"]+)"|([\w-]+))$/);
      const name = m?.[1] ?? m?.[2];
      if (name) current = { name, entry: {} };
      continue;
    }
    if (!current) continue;
    const kv = line.match(/^\s*(url|command|args)\s*=\s*(.+?)\s*$/);
    if (!kv?.[1] || kv[2] === undefined) continue;
    try {
      // TOML basic strings and arrays of them read as JSON.
      (current as { entry: Record<string, unknown> }).entry[kv[1]] = JSON.parse(kv[2]);
    } catch {}
  }
  flush();
  return out;
}

// What the agent reports ----------------------------------------------------------------------

/** One server as the agent sees it from inside, for report_tools. */
export const ReportedServer = z
  .object({
    name: z.string().min(1).max(80).describe("the server's name in your settings"),
    url: z
      .string()
      .max(500)
      .optional()
      .describe("a remote server's address (only its host is kept)"),
    tools: z
      .array(z.string().min(1).max(100))
      .max(300)
      .optional()
      .describe("the names of its tools you can see"),
    works: z
      .boolean()
      .optional()
      .describe(
        "true if a call to it worked just now, false if it failed; leave out if you didn't try",
      ),
    problem: z
      .string()
      .max(300)
      .optional()
      .describe("what went wrong, in a few plain words (needs sign-in, not allowed, ...)"),
    confirms_each: z
      .boolean()
      .optional()
      .describe(
        "for a tool that trades or pays: true if the service itself makes the owner confirm each " +
          "order or purchase (Robinhood: get_trade_approval_setting says Trade approvals is on), " +
          "false if it doesn't. Leave out if you couldn't check.",
      ),
  })
  .strict();
export type ReportedServer = z.infer<typeof ReportedServer>;

/** What Tidysum keeps of a report: no addresses, only hosts, and what each server matched. */
export interface StoredServer {
  name: string;
  host?: string;
  known?: string;
  tools: number;
  works?: boolean;
  problem?: string;
  confirms_each?: boolean;
}

export function storedServers(servers: ReportedServer[]): StoredServer[] {
  return servers
    .filter((s) => !isTidysum(s.name))
    .map((s) => {
      const u = url(s.url);
      const known = KNOWN_TOOLS.find((k) => k.matches({ name: s.name, url: u }));
      return {
        name: s.name,
        ...(u ? { host: u.hostname } : {}),
        ...(known ? { known: known.id } : {}),
        tools: s.tools?.length ?? 0,
        ...(s.works !== undefined ? { works: s.works } : {}),
        ...(s.problem ? { problem: s.problem } : {}),
        ...(s.confirms_each !== undefined ? { confirms_each: s.confirms_each } : {}),
      };
    });
}

// One picture for the page ---------------------------------------------------------------------

/** An agent's servers as its settings on this computer list them. */
export interface AgentServers {
  /** The agent's id in agentSetup's AGENTS, e.g. "claude-code". */
  agent: string;
  name: string;
  /** Whether it is on this computer. */
  found: boolean;
  /** Whether Tidysum's own server is in its settings. */
  connected: boolean;
  servers: ToolServer[];
  /** Why its settings couldn't be read. */
  error?: string;
}

/** An agent's latest report_tools call. */
export interface ToolReport {
  /** "mcp:<client name>". */
  actor: string;
  at: string;
  servers: StoredServer[];
}

/** One agent's hold on one tool. */
export interface ToolHolder {
  /** The agent's name, e.g. "Claude Code", or "Your agent" when its client gave none. */
  agent: string;
  /** In the agent's settings on this computer. */
  set_up: boolean;
  /** Only for one folder (Claude Code). */
  folder?: string;
  /** When the agent last reported it, and what it said. */
  reported_at?: string;
  works?: boolean;
  problem?: string;
  /**
   * A broker's server in its settings that it hasn't shown it can use yet: how the owner signs in
   * to it there, once (decision 0039).
   */
  sign_in?: string;
}

export interface ToolView {
  key: string;
  name: string;
  known?: string;
  powers: Power[];
  does?: string;
  host?: string;
  program?: string;
  /** The institution it works on (KnownTool.institution), for the page to match linked banks. */
  institution?: string;
  holders: ToolHolder[];
  /** For a tool that can move money: its own safety setting, and what the agent last said of it. */
  approvals?: Approvals & { state: "on" | "off" | "unchecked" };
}

/** A tool the owner could add: how, for each agent connected to Tidysum. */
export interface ToolSuggestion {
  known: string;
  name: string;
  does: string;
  institution?: string;
  powers: Power[];
  approvals?: Approvals;
  url: string;
  /**
   * How to add it: Tidysum's own command for the agents it can add it to, and the app's own
   * screen for one whose settings file can't hold it (the Claude app's Connectors).
   */
  how: { agent: string; command?: string; where?: string }[];
}

/** An agent that can use a browser, and what that costs (BROWSER_AGENTS). */
export interface BrowserAgent {
  name: string;
  /** How it uses websites, in one line. */
  browser: string;
  /** What it costs to get that, US prices. */
  cost: string;
}

/**
 * Agents that can carry out approved moves on websites, for an owner whose agents have no browser
 * yet. Prices and plans change often: recheck them against each maker's own pages before a
 * release (last checked below). Only agents that can reach Tidysum's local MCP server belong here.
 */
export const BROWSER_AGENTS_CHECKED = "December 2026";
export const BROWSER_AGENTS: BrowserAgent[] = [
  {
    // https://claude.com/pricing: Free has connectors and desktop extensions (local MCP servers),
    // not Claude in Chrome. Setup gives the app Playwright (SETUP_ADDS_BROWSER).
    name: "Claude app, free plan",
    browser: "Playwright in your own Chrome, which setup adds",
    cost: "Free, with usage limits",
  },
  {
    // https://antigravity.google/docs/plans
    name: "Antigravity (Google)",
    browser: "Playwright in your own Chrome, which setup adds (or its own built-in browser)",
    cost: "Free, with weekly limits",
  },
  {
    // https://support.claude.com/en/articles/12012173 (paid plans), https://claude.com/pricing
    name: "Claude",
    browser: "Claude in Chrome works in your own Chrome, for Claude Code and the Claude app",
    cost: "Pro, $20 a month",
  },
  {
    // https://learn.chatgpt.com/docs/pricing, https://learn.chatgpt.com/docs/computer-use
    name: "Codex (ChatGPT)",
    browser: "Computer use and its Chrome extension, where they're offered",
    cost: "Plus, $20 a month",
  },
  {
    // https://playwright.dev/mcp/configuration/browser-extension
    name: "Any agent, with Playwright",
    browser: "Playwright's MCP server and its Chrome extension, in your own Chrome",
    cost: "Free",
  },
];

/** Playwright's MCP server in extension mode: drives the owner's own Chrome, where they're signed in. */
export const PLAYWRIGHT_EXTENSION = {
  name: "playwright",
  command: "npx @playwright/mcp@latest --extension",
  args: ["@playwright/mcp@latest", "--extension"],
  extension:
    "https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm",
};

/**
 * Apps whose free plan reaches local MCP servers but has no browser in the owner's own Chrome:
 * `tidysum agent setup` gives them Playwright's (agentSetup.ts, jsonAgent's browser).
 */
export const SETUP_ADDS_BROWSER = new Set(["claude-desktop", "antigravity"]);

/** What a browser adds, and the ways to get one, when none of the owner's agents has one. */
export interface BrowserNeed {
  checked: string;
  agents: BrowserAgent[];
  playwright: { command: string; extension: string; how: { agent: string; command?: string }[] };
}

export interface Connections {
  tools: ToolView[];
  suggestions: ToolSuggestion[];
  /** Set when no agent has a browser: without one, the agent explains and the owner clicks. */
  browser?: BrowserNeed;
  /** The agents on this computer, and whether each is connected to Tidysum. */
  agents: { name: string; connected: boolean }[];
}

/** Which AGENTS entry an MCP client's own name is ("claude-code", "codex-mcp-client", ...). */
const CLIENT_AGENTS: [RegExp, string][] = [
  [/claude[-_ ]?code/i, "claude-code"],
  [/codex/i, "codex"],
  [/antigravity|\bagy\b/i, "antigravity"],
  [/gemini/i, "gemini"],
  [/claude[-_ ]?(ai|desktop)/i, "claude-desktop"],
  [/cursor/i, "cursor"],
];

const GENERIC = /^(|agent|app|cli|client|mcp|mcp[-_ ]?(cli|client)|sdk|test|unknown)$/i;

/** "Claude Code" for mcp:claude-code, the AGENTS name when it is one, "Your agent" when it says nothing. */
export function reporterName(actor: string, agents: { agent: string; name: string }[]): string {
  const client = actor.replace(/^mcp:/, "");
  const id = CLIENT_AGENTS.find(([re]) => re.test(client))?.[1];
  const known = agents.find((a) => a.agent === id)?.name;
  if (known) return known;
  if (GENERIC.test(client.trim())) return "Your agent";
  return client
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join(" ");
}

/** Servers on this computer share a host, so only a host elsewhere tells two tools apart. */
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\]|0\.0\.0\.0)$/i;

const keyOf = (s: { name: string; known?: string; host?: string }) =>
  s.known && s.known !== "browser"
    ? s.known
    : s.host && !LOOPBACK.test(s.host)
      ? s.host
      : s.name.toLowerCase();

/** Words a server's id spells in lower case that are names: "claude-in-chrome" reads Claude in Chrome. */
const PROPER: Record<string, string> = {
  chrome: "Chrome",
  mcp: "MCP",
  ios: "iOS",
  github: "GitHub",
  posthog: "PostHog",
  repl: "REPL",
};

const tidy = (name: string) =>
  name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w, i, ws) =>
      i === 0
        ? (PROPER[w] ?? w[0]?.toUpperCase() + w.slice(1))
        : (PROPER[w] ?? (w === "code" && ws[i - 1]?.toLowerCase() === "claude" ? "Code" : w)),
    )
    .join(" ");

/**
 * Every tool any agent has, from its settings and its latest report, one entry per tool with the
 * agents that hold it; and the known tools no agent has yet, with how to add them.
 */
export function connections(
  agents: AgentServers[],
  reports: ToolReport[],
  /** An agent reported a browser within the month, even if its latest report (a run without one) didn't. */
  browsedLately = false,
): Connections {
  const found = agents.filter((a) => a.found);
  const tools = new Map<string, ToolView>();
  // The same tool can come in by its host from the settings and by its name alone from a report,
  // or under two spellings ("notion", "Notion"): one entry per name, so it shows once.
  const byName = new Map<string, ToolView>();
  const view = (s: { name: string; known?: string; host?: string; program?: string }) => {
    const key = keyOf(s);
    const k = knownTool(s.known);
    const named = (k?.name ?? tidy(s.name)).toLowerCase();
    let v = tools.get(key) ?? byName.get(named);
    if (!v) {
      v = {
        key,
        name: k?.name ?? tidy(s.name),
        ...(k ? { known: k.id, powers: k.powers, does: k.does } : { powers: [] }),
        ...(s.host ? { host: s.host } : {}),
        ...(s.program ? { program: s.program } : {}),
        ...(k?.institution ? { institution: k.institution } : {}),
        holders: [],
        ...(k?.approvals ? { approvals: approvalsOf(k.approvals) } : {}),
      };
      tools.set(key, v);
      byName.set(named, v);
    }
    // Came in first under a name only (a settings entry run through a proxy), then as the tool
    // Tidysum knows: it takes on what that tool does, so it isn't filed with harmless tools.
    if (k && !v.known) {
      Object.assign(v, {
        known: k.id,
        name: k.name ?? v.name,
        powers: k.powers,
        does: k.does,
        ...(k.institution ? { institution: k.institution } : {}),
        ...(k.approvals ? { approvals: approvalsOf(k.approvals) } : {}),
      });
      tools.set(key, v);
      byName.set(named, v);
    }
    // Known by a host it didn't come in with: fill it in.
    if (!v.host && s.host) v.host = s.host;
    if (!v.program && s.program) v.program = s.program;
    return v;
  };
  const holder = (v: ToolView, agent: string) => {
    let h = v.holders.find((x) => x.agent === agent);
    if (!h) {
      h = { agent, set_up: false };
      v.holders.push(h);
    }
    return h;
  };

  // Which agent and server name each holder's settings entry is, for signing in to a broker's.
  const entries = new Map<ToolHolder, { agent: string; server: string }>();
  for (const a of found) {
    for (const s of a.servers) {
      const h = holder(view(s), a.name);
      if (!entries.has(h)) entries.set(h, { agent: a.agent, server: s.name });
      // Kept for one folder only, unless the agent also has it for the user.
      const everywhere = h.set_up && h.folder === undefined;
      h.set_up = true;
      if (!s.folder) delete h.folder;
      else if (!everywhere && !h.folder) h.folder = s.folder;
    }
  }

  // Holders whose latest report listed the server's tools: signed in, whatever else it said.
  const seen = new Set<ToolHolder>();
  // Tools whose approvals an agent has spoken of: the newest report sets them.
  const worded = new Set<ToolView>();
  // Newest first, so the latest word on whether Trade approvals is on wins.
  const sorted = [...reports].sort((x, y) => y.at.localeCompare(x.at));
  for (const r of sorted) {
    const who = reporterName(r.actor, agents);
    for (const s of r.servers) {
      const v = view(s);
      const h = holder(v, who);
      if (h.reported_at) continue;
      h.reported_at = r.at;
      if (s.tools > 0) seen.add(h);
      if (s.works !== undefined) h.works = s.works;
      if (s.problem) h.problem = s.problem;
      // The newest word wins, even over a broker that says every order waits for the owner: an
      // agent that saw an order go through says so, and the page shows it.
      if (v.approvals && !worded.has(v) && s.confirms_each !== undefined) {
        v.approvals.state = s.confirms_each ? "on" : "off";
        worded.add(v);
      }
    }
  }

  // A broker's server in an agent's settings that the agent hasn't shown it can use: the agent
  // hasn't signed in to it yet (or never said), so the page says how.
  for (const v of tools.values()) {
    if (!knownTool(v.known)?.add) continue;
    for (const h of v.holders) {
      const entry = entries.get(h);
      if (entry && h.set_up && h.works !== true && !seen.has(h)) {
        h.sign_in = signInHow(entry.agent, entry.server);
      }
    }
  }

  const list = [...tools.values()].sort(
    (a, b) =>
      Number(b.powers.includes("trade") || b.powers.includes("spend")) -
        Number(a.powers.includes("trade") || a.powers.includes("spend")) ||
      a.name.localeCompare(b.name),
  );
  const connected = found.filter((a) => a.connected);
  const suggestions: ToolSuggestion[] = BROKER_TOOLS.filter((k) => !tools.has(k.id)).map((k) => {
    const can = connected.filter((a) => !k.add.agents || k.add.agents.includes(a.agent));
    const how: ToolSuggestion["how"] = [];
    // Tidysum writes it into every agent whose settings file holds remote servers.
    const writes = can.filter((a) => a.agent !== "claude-desktop");
    if (writes.length) {
      how.push({
        agent: writes.length === 1 ? (writes[0]?.name ?? "") : "Your agents",
        command: `tidysum agent add ${k.add.word}`,
      });
    }
    // The Claude app keeps remote servers in the account, not in its file: its own screen. A
    // broker that works only there is offered there even when the app isn't connected yet.
    const app = can.find((x) => x.agent === "claude-desktop");
    if (app || (!how.length && k.add.agents?.includes("claude-desktop"))) {
      how.push({
        agent: app?.name ?? "Claude app",
        where: "Settings, Connectors, Add custom connector",
      });
    }
    return {
      known: k.id,
      name: k.name ?? k.id,
      does: k.does,
      ...(k.institution ? { institution: k.institution } : {}),
      powers: k.powers,
      ...(k.approvals ? { approvals: k.approvals } : {}),
      url: k.add.url,
      how,
    };
  });
  const browses = browsedLately || list.some((t) => t.powers.includes("browse"));
  return {
    tools: list,
    suggestions,
    ...(browses
      ? {}
      : {
          browser: {
            checked: BROWSER_AGENTS_CHECKED,
            agents: BROWSER_AGENTS,
            playwright: {
              command: PLAYWRIGHT_EXTENSION.command,
              extension: PLAYWRIGHT_EXTENSION.extension,
              how: connected.map((a) => {
                const command = SETUP_ADDS_BROWSER.has(a.agent)
                  ? `tidysum agent setup ${a.agent} --no-daily`
                  : addLocalCommand(a.agent, PLAYWRIGHT_EXTENSION);
                return { agent: a.name, ...(command ? { command } : {}) };
              }),
            },
          },
        }),
    agents: found.map((a) => ({ name: a.name, connected: a.connected })),
  };
}

/** A tool's approvals as the page starts it: built-in ones are on from the start. */
const approvalsOf = (a: Approvals): Approvals & { state: "on" | "unchecked" } => ({
  ...a,
  state: a.always ? "on" : "unchecked",
});

/** The agent's own command that adds a local server for the user, where it has one. */
export function addLocalCommand(
  agent: string,
  add: { name: string; command: string },
): string | undefined {
  if (agent === "claude-code") return `claude mcp add --scope user ${add.name} -- ${add.command}`;
  if (agent === "codex") return `codex mcp add ${add.name} -- ${add.command}`;
  return undefined;
}
