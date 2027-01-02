import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, promisify } from "node:util";
import { agentPath } from "./actions/schedule.js";
import { withEnvValues } from "./agentWake.js";
import { isAgentCommandOff } from "./config.js";
import {
  type AgentServers,
  BROKER_TOOLS,
  type BrokerServer,
  type KnownTool,
  PLAYWRIGHT_EXTENSION,
  SETUP_ADDS_BROWSER,
  serversFromClaudeJson,
  serversFromCodexToml,
  serversFromJson,
  signInHow,
  type ToolServer,
} from "./tools/agentTools.js";

// One command that connects the owner's own agent to Tidysum (decision 0005: bring your own
// agent), whichever it is, so it works out of the box. Tidysum's interface is its MCP server
// (`tidysum mcp`); everything here only tells an agent where that server is, where the skill that
// carries out approved actions lives, and that it may use Tidysum's tools without being stopped at
// every step. Agents won't grant themselves that, so the owner runs this once, in their terminal.
//
// Each agent keeps its settings in its own place and format, so each has an entry in AGENTS below.
// With no agent named, setup connects every one it finds on this computer. Any other MCP client
// gets the same server by hand: `tidysum agent list` prints the settings to paste in.
//
// The Claude app and Antigravity also get Playwright's browser, in the owner's own Chrome, when
// they have none (SETUP_ADDS_BROWSER; --no-browser leaves it out). None of Tidysum's tools can
// move money: approving an action stays on the Actions page, and trades wait for the owner to
// press Submit. A browser does what the agent asks on sites the owner is signed in to, and
// Tidysum's rules tell it to work only on approved actions.
//
// Brokers' own MCP servers (decision 0039): setup adds the ones named with --broker, and the
// running Tidysum adds a broker's to every connected agent once its accounts are linked
// (addBrokers, brokerAdds.ts), unless TIDYSUM_ADD_BROKERS=off. The owner signs in to each from
// the agent; Tidysum never sees that login. An entry the agent has already is never changed.
//
// It also picks the agent Tidysum starts once a day on what the owner approved (decision 0006),
// among the ones it connected that can run without a window, unless the owner already set one in
// TIDYSUM_AGENT_COMMAND. Any agent can be set there by hand.

export const SKILL = "tidysum-actions";

/** The repo this file lives in. */
export const repoRoot = () => fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

/** Claude Code's permission rules for an agent working with the Tidysum repo at `repo`. */
export function agentRules(repo: string): string[] {
  return [`Bash(pnpm -C ${repo} -s tidysum:*)`, "mcp__tidysum"];
}

/**
 * Tidysum installed with install.sh (decision 0012): the `tidysum` command, by name and by its
 * full path for a shell that doesn't have ~/.local/bin on PATH.
 */
export interface Installed {
  /** TIDYSUM_HOME, e.g. ~/.tidysum. */
  home: string;
  /** The `tidysum` command install.sh wrote. */
  launcher: string;
}

/** Claude Code's permission rules for an agent working with an installed Tidysum. */
export function installedRules(i: Installed): string[] {
  return ["Bash(tidysum:*)", `Bash(${i.launcher}:*)`, "mcp__tidysum"];
}

/** The installed Tidysum this command runs from, if it does (the launcher sets both). */
export function installedFromEnv(env = process.env): Installed | undefined {
  return env.TIDYSUM_HOME && env.TIDYSUM_LAUNCHER
    ? { home: env.TIDYSUM_HOME, launcher: env.TIDYSUM_LAUNCHER }
    : undefined;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Adds `rules` to a Claude Code settings object's permissions.allow, keeping everything else as
 * it is. Throws when the settings aren't shaped the way Claude Code reads them.
 */
export function mergeAllow(
  settings: unknown,
  rules: string[],
): { settings: Json; added: string[] } {
  if (!isObject(settings)) throw new Error("the settings file isn't a JSON object");
  const permissions = settings.permissions ?? {};
  if (!isObject(permissions)) throw new Error("permissions in the settings file isn't an object");
  const allow = permissions.allow ?? [];
  if (!Array.isArray(allow) || !allow.every((r) => typeof r === "string")) {
    throw new Error("permissions.allow in the settings file isn't a list of rules");
  }
  const added = rules.filter((r) => !allow.includes(r));
  return {
    settings: { ...settings, permissions: { ...permissions, allow: [...allow, ...added] } },
    added,
  };
}

/** How an MCP client starts Tidysum's server over stdio. */
export interface ServerSpec {
  command: string;
  args: string[];
  /** For apps that don't start with the login shell's PATH (a desktop app, a service). */
  env?: Record<string, string>;
}

/**
 * Adds Tidysum's server to an `mcpServers` config (Claude Desktop, Cursor, Gemini CLI,
 * Antigravity and most other MCP clients), keeping everything else. One that is there already is
 * left as it is, so the owner's own edits stay. Null when nothing changes.
 */
export function withMcpServer(config: unknown, entry: Json): Json | null {
  if (!isObject(config)) throw new Error("the settings file isn't a JSON object");
  const servers = config.mcpServers ?? {};
  if (!isObject(servers)) throw new Error("mcpServers in the settings file isn't an object");
  if ("tidysum" in servers) return null;
  return { ...config, mcpServers: { ...servers, tidysum: entry } };
}

/** The server as Codex's config.toml has it. JSON strings are valid TOML basic strings. */
export function codexServer(spec: ServerSpec): string {
  const lines = [
    "[mcp_servers.tidysum]",
    `command = ${JSON.stringify(spec.command)}`,
    `args = [${spec.args.map((a) => JSON.stringify(a)).join(", ")}]`,
    // Tidysum's tools run without a question each time, like the other agents' allow rules.
    'default_tools_approval_mode = "approve"',
  ];
  if (spec.env && Object.keys(spec.env).length) {
    lines.push("", "[mcp_servers.tidysum.env]");
    for (const [k, v] of Object.entries(spec.env)) lines.push(`${k} = ${JSON.stringify(v)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Adds the server to Codex's config.toml text, unless it has one. Null when it does. */
export function withCodexServer(text: string, spec: ServerSpec): string | null {
  if (/^\s*\[mcp_servers\.(tidysum|"tidysum")[.\]]/m.test(text)) return null;
  const sep = text === "" ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${sep}# Tidysum's MCP server (tidysum agent setup).\n${codexServer(spec)}`;
}

/** Adds a broker's remote server to Codex's config.toml text, unless a table has its name. */
export function withCodexRemote(text: string, s: BrokerServer): string | null {
  const name = s.name.replace(/[^\w-]/g, "");
  // Any way TOML can already define it (a table, quoted names, dotted keys), or servers kept as
  // one [mcp_servers] table this can't safely add to: leave the file alone. A second definition
  // would stop Codex from loading its config at all.
  const defined = new RegExp(`mcp_servers\\s*\\.\\s*(${name}|"${name}"|'${name}')\\s*[.\\]=]`);
  if (defined.test(text) || /^\s*\[\s*mcp_servers\s*\]/m.test(text)) return null;
  const sep = text === "" ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${sep}# A broker's own MCP server: sign in with codex mcp login ${name} (tidysum).\n[mcp_servers.${name}]\nurl = ${JSON.stringify(s.url)}\n`;
}

/**
 * Adds a broker's remote server to an `mcpServers` config under `key` (Cursor's url, Gemini CLI's
 * httpUrl, Antigravity's serverUrl), keeping everything else. Null when its name is taken.
 */
export function withRemoteServer(config: unknown, s: BrokerServer, key: string): Json | null {
  if (!isObject(config)) throw new Error("the settings file isn't a JSON object");
  const servers = config.mcpServers ?? {};
  if (!isObject(servers)) throw new Error("mcpServers in the settings file isn't an object");
  if (s.name in servers) return null;
  return { ...config, mcpServers: { ...servers, [s.name]: { [key]: s.url } } };
}

export type Run = (cmd: string, args: string[]) => Promise<{ ok: boolean; out?: string }>;

const runCommand: Run = async (cmd, args) => {
  try {
    const { stdout } = await promisify(execFile)(cmd, args);
    return { ok: true, out: stdout.trim() };
  } catch {
    return { ok: false };
  }
};

/**
 * Like runCommand, for the service: it doesn't start with the login shell's PATH, so the agents'
 * usual folders (~/.local/bin, Homebrew's) come along.
 */
export const runOnAgentPath: Run = async (cmd, args) => {
  try {
    const run = promisify(execFile)(cmd, args, {
      env: { ...process.env, PATH: agentPath(process.env.PATH) },
      // Nobody is there to answer a question: never wait on one.
      timeout: 60_000,
    });
    run.child.stdin?.end();
    const { stdout } = await run;
    return { ok: true, out: stdout.trim() };
  } catch {
    return { ok: false };
  }
};

/** A command's full path, when it is on PATH and safe to quote in a .env line. */
async function which(run: Run, cmd: string): Promise<string | undefined> {
  const found = await run("sh", ["-c", `command -v ${cmd}`]);
  const path = found.ok ? found.out?.split("\n")[0]?.trim() : undefined;
  return path?.startsWith("/") && !/["'`$\\\n]/.test(path) ? path : undefined;
}

const exists = async (path: string) => (await lstat(path).catch(() => null)) !== null;

/** What every agent's setup needs: where Tidysum is and how to start its server. */
interface Context {
  home: string;
  platform: NodeJS.Platform;
  installed: Installed | undefined;
  repo: string;
  /** The server as a terminal agent starts it (its PATH has pnpm in a checkout). */
  server: ServerSpec;
  /** The server with full paths, for apps started outside a terminal. */
  appServer: () => Promise<ServerSpec>;
  /** Playwright's MCP server in extension mode, with full paths, for apps outside a terminal. */
  browserServer: () => Promise<ServerSpec>;
  /** Whether setup gives an agent that has no browser Playwright's (SetupOptions.browser). */
  browser: boolean;
  run: Run;
  dry: boolean;
}

/** One agent Tidysum knows how to connect. */
export interface AgentKind {
  id: string;
  name: string;
  /** Whether it is on this computer: its command, or its settings folder. */
  found(c: Context): Promise<boolean>;
  /** Adds Tidysum's MCP server, and lets the agent use its tools without asking. Lines of what it did. */
  connect(c: Context): Promise<string[]>;
  /** Whether its settings have Tidysum's server already. */
  connected(c: Context): Promise<boolean>;
  /** The folder it reads Agent Skills (SKILL.md) from, if it reads them. */
  skills?(c: Context): string;
  /**
   * Its MCP servers as its settings file lists them (decision 0023): the other tools it has, and
   * whether Tidysum's is there. Read from the file only, so it starts nothing.
   */
  servers(c: Context): Promise<{ servers: ToolServer[]; tidysum: boolean }>;
  /**
   * Adds a broker's remote MCP server (decision 0039), whose name `servers` doesn't show. Absent
   * for an agent whose settings file can't hold one (the Claude app keeps them in the account).
   */
  addRemote?(c: Context, s: BrokerServer): Promise<"added" | "taken" | "failed">;
  /**
   * The command Tidysum starts it with for the daily run, given its full path: the request comes
   * in $TIDYSUM_AGENT_PROMPT, and only Tidysum's tools (and a browser's) may run without asking,
   * since nobody is there to answer.
   */
  daily?: { bin: string; command(path: string): string };
}

/** Claude Code as the owner's agent for the daily run (decision 0006). */
export const dailyCommand = (claude: string) =>
  `"${claude}" -p "$TIDYSUM_AGENT_PROMPT" --chrome --allowedTools "mcp__tidysum,mcp__claude-in-chrome"`;

async function readJson(file: string): Promise<unknown> {
  try {
    const text = await readFile(file, "utf8");
    // An empty file is an empty config: Antigravity installs its mcp_config.json that way.
    return text.trim() === "" ? {} : JSON.parse(text);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Can't read ${file}: ${(e as Error).message}. Fix it, then run this again.`);
  }
}

async function writeText(c: Context, file: string, text: string) {
  if (c.dry) return;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

/** An agent whose MCP servers live in a JSON file under `mcpServers`. */
function jsonAgent(
  a: Omit<AgentKind, "connect" | "connected" | "servers"> & {
    file(c: Context): string;
    /** Extra fields for its entry, e.g. Gemini CLI's trust. */
    extra?: Json;
    /** What to say about asking before each tool, when the file can't say it. */
    note?: string;
    /** The field its entries name a remote server's address in; none: the file holds none. */
    remoteKey?: string;
  },
): AgentKind {
  const remoteKey = a.remoteKey;
  return {
    ...a,
    ...(remoteKey
      ? {
          async addRemote(c: Context, s: BrokerServer) {
            const file = a.file(c);
            const next = withRemoteServer(await readJson(file), s, remoteKey);
            if (!next) return "taken" as const;
            await writeText(c, file, `${JSON.stringify(next, null, 2)}\n`);
            return "added" as const;
          },
        }
      : {}),
    async connected(c) {
      const config = await readJson(a.file(c)).catch(() => ({}));
      return isObject(config) && isObject(config.mcpServers) && "tidysum" in config.mcpServers;
    },
    async servers(c) {
      const config = await readJson(a.file(c));
      return {
        servers: serversFromJson(config),
        tidysum: isObject(config) && isObject(config.mcpServers) && "tidysum" in config.mcpServers,
      };
    },
    async connect(c) {
      const file = a.file(c);
      let config = await readJson(file);
      const withTidysum = withMcpServer(config, { ...(await c.appServer()), ...a.extra });
      const out = [
        withTidysum
          ? `MCP server: added tidysum to ${file}${a.note ? `. ${a.note}` : ""}`
          : `MCP server: already in ${file}`,
      ];
      let changed = withTidysum !== null;
      if (withTidysum) config = withTidysum;
      // An app whose free plan has no browser in the owner's own Chrome gets Playwright's.
      if (SETUP_ADDS_BROWSER.has(a.id) && c.browser) {
        // Any browser the owner gave it already stays its browser.
        const has = serversFromJson(config).find((s) => s.known === "browser");
        const withIt = has ? null : withBrowserServer(config, await c.browserServer());
        if (withIt) {
          config = withIt;
          changed = true;
          out.push(
            `Browser: added Playwright to ${file}, for your own Chrome. Add its extension to Chrome once (${PLAYWRIGHT_EXTENSION.extension}), then quit and reopen ${a.name}. Use another browser already, like Claude in Chrome? Remove playwright there, or set up with --no-browser`,
          );
        } else out.push(`Browser: ${has?.name ?? PLAYWRIGHT_EXTENSION.name} already in ${file}`);
      }
      if (changed) await writeText(c, file, `${JSON.stringify(config, null, 2)}\n`);
      return out;
    },
  };
}

/**
 * Adds Playwright's MCP server in extension mode to an `mcpServers` config, as `playwright`,
 * keeping everything else. Null when a server by that name is there already (the owner's own).
 */
export function withBrowserServer(config: unknown, entry: ServerSpec): Json | null {
  if (!isObject(config)) throw new Error("the settings file isn't a JSON object");
  const servers = config.mcpServers ?? {};
  if (!isObject(servers)) throw new Error("mcpServers in the settings file isn't an object");
  if (PLAYWRIGHT_EXTENSION.name in servers) return null;
  return { ...config, mcpServers: { ...servers, [PLAYWRIGHT_EXTENSION.name]: entry } };
}

const claudeDesktopConfig = (c: Context) =>
  c.platform === "darwin"
    ? join(c.home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    : c.platform === "win32"
      ? join(c.home, "AppData", "Roaming", "Claude", "claude_desktop_config.json")
      : join(c.home, ".config", "Claude", "claude_desktop_config.json");

const onPath = (c: Context, cmd: string) => which(c.run, cmd).then(Boolean);

/** The agents setup knows, in the order it prefers one for the daily run. */
export const AGENTS: AgentKind[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    found: async (c) => (await onPath(c, "claude")) || exists(join(c.home, ".claude")),
    skills: (c) => join(c.home, ".claude", "skills"),
    daily: { bin: "claude", command: dailyCommand },
    async connected(c) {
      if ((await c.run("claude", ["mcp", "get", "tidysum"])).ok) return true;
      // Only the Claude app here: its Code tab reads the app's own servers (connect, below).
      if (await onPath(c, "claude")) return false;
      const app = await readJson(claudeDesktopConfig(c)).catch(() => ({}));
      return isObject(app) && isObject(app.mcpServers) && "tidysum" in app.mcpServers;
    },
    async servers(c) {
      // Claude Code keeps the user's and each folder's servers in ~/.claude.json.
      const config = await readJson(join(c.home, ".claude.json"));
      const has = (o: unknown) =>
        isObject(o) && isObject(o.mcpServers) && "tidysum" in o.mcpServers;
      return {
        servers: serversFromClaudeJson(config),
        tidysum:
          has(config) ||
          (isObject(config) &&
            isObject(config.projects) &&
            Object.values(config.projects).some(has)),
      };
    },
    async addRemote(c, s) {
      if (c.dry) return "added";
      // Its own command refuses a name it has already, so nothing of the owner's is replaced.
      if ((await c.run("claude", ["mcp", "get", s.name])).ok) return "taken";
      const args = ["mcp", "add", "--transport", "http", "--scope", "user", s.name, s.url];
      return (await c.run("claude", args)).ok ? "added" : "failed";
    },
    async connect(c) {
      const out: string[] = [];
      // Permissions, in the user's settings so they hold in any folder the agent starts in.
      const file = join(c.home, ".claude", "settings.json");
      const { settings, added } = mergeAllow(
        await readJson(file),
        c.installed ? installedRules(c.installed) : agentRules(c.repo),
      );
      if (added.length === 0) out.push(`Permissions: already allowed in ${file}`);
      else {
        await writeText(c, file, `${JSON.stringify(settings, null, 2)}\n`);
        out.push(`Permissions: allowed ${added.join(", ")} in ${file}`);
      }
      // The MCP server, for the user so every folder has it. Claude Code keeps it in a file of
      // its own making, so its own command adds it.
      const command = [c.server.command, ...c.server.args];
      if (!(await c.run("claude", ["--version"])).ok) {
        // The Claude app's Code tab runs without the `claude` command, and reads the app's own servers.
        out.push(
          (await exists(dirname(claudeDesktopConfig(c))))
            ? "MCP server: the `claude` command isn't installed here, and the Claude app's Code tab doesn't need it: it uses the server added for Claude Desktop (claude-desktop)"
            : `MCP server: Claude Code's \`claude\` command isn't on PATH; add it later with: claude mcp add --scope user tidysum -- ${command.join(" ")}`,
        );
      } else if ((await c.run("claude", ["mcp", "get", "tidysum"])).ok) {
        out.push("MCP server: tidysum is already added");
      } else {
        const args = ["mcp", "add", "--scope", "user", "tidysum", "--", ...command];
        const ok = c.dry || (await c.run("claude", args)).ok;
        out.push(
          ok
            ? "MCP server: added tidysum for your user"
            : `MCP server: adding it failed; try: claude ${args.join(" ")}`,
        );
      }
      return out;
    },
  },
  {
    id: "codex",
    name: "Codex",
    found: async (c) => (await onPath(c, "codex")) || exists(join(c.home, ".codex")),
    // Codex reads the user's skills from ~/.agents/skills, the folder the Agent Skills standard
    // shares between agents.
    skills: (c) => join(c.home, ".agents", "skills"),
    daily: {
      bin: "codex",
      command: (p) => `"${p}" exec --skip-git-repo-check "$TIDYSUM_AGENT_PROMPT"`,
    },
    async connected(c) {
      const text = await readFile(join(c.home, ".codex", "config.toml"), "utf8").catch(() => "");
      return withCodexServer(text, c.server) === null;
    },
    async servers(c) {
      const text = await readFile(join(c.home, ".codex", "config.toml"), "utf8").catch(() => "");
      return {
        servers: serversFromCodexToml(text),
        tidysum: withCodexServer(text, c.server) === null,
      };
    },
    async addRemote(c, s) {
      const file = join(c.home, ".codex", "config.toml");
      const next = withCodexRemote(await readFile(file, "utf8").catch(() => ""), s);
      if (next === null) return "taken";
      await writeText(c, file, next);
      return "added";
    },
    async connect(c) {
      const file = join(c.home, ".codex", "config.toml");
      const text = await readFile(file, "utf8").catch(() => "");
      const next = withCodexServer(text, await c.appServer());
      if (next === null) return [`MCP server: already in ${file}`];
      await writeText(c, file, next);
      return [`MCP server: added tidysum to ${file}, its tools allowed without asking`];
    },
  },
  jsonAgent({
    id: "gemini",
    name: "Gemini CLI",
    found: async (c) =>
      (await onPath(c, "gemini")) || exists(join(c.home, ".gemini", "settings.json")),
    file: (c) => join(c.home, ".gemini", "settings.json"),
    // Trusted: Tidysum's tools run without a question each time.
    extra: { trust: true },
    remoteKey: "httpUrl",
    skills: (c) => join(c.home, ".gemini", "skills"),
    daily: { bin: "gemini", command: (p) => `"${p}" -p "$TIDYSUM_AGENT_PROMPT"` },
  }),
  jsonAgent({
    id: "antigravity",
    name: "Antigravity",
    // Its command line, or the app's folder (the desktop app installs no command).
    found: async (c) =>
      (await onPath(c, "agy")) ||
      (await exists(join(c.home, ".gemini", "antigravity-cli"))) ||
      exists(join(c.home, ".gemini", "antigravity")),
    file: (c) => join(c.home, ".gemini", "config", "mcp_config.json"),
    remoteKey: "serverUrl",
    // Its own skills folder, not Gemini CLI's ~/.gemini/skills.
    skills: (c) => join(c.home, ".gemini", "config", "skills"),
    note: "Antigravity asks before each tool until you allow Tidysum's",
  }),
  jsonAgent({
    id: "claude-desktop",
    name: "Claude Desktop",
    found: async (c) => exists(dirname(claudeDesktopConfig(c))),
    file: claudeDesktopConfig,
    note: "Restart Claude Desktop, and choose Always allow the first time it asks to use one of Tidysum's tools",
  }),
  jsonAgent({
    id: "cursor",
    name: "Cursor",
    found: async (c) => (await onPath(c, "cursor")) || exists(join(c.home, ".cursor")),
    file: (c) => join(c.home, ".cursor", "mcp.json"),
    remoteKey: "url",
    note: "Turn it on under Cursor Settings → MCP if it shows there switched off",
  }),
];

const ENV_KEY = "TIDYSUM_AGENT_COMMAND";

/**
 * Sets the daily run's command in a .env file's text, unless one is set already: fills in an
 * empty `TIDYSUM_AGENT_COMMAND=` line, or adds one at the end. Null when it is already set.
 */
export function withDailyCommand(text: string, command: string): string | null {
  const current = parseEnv(text)[ENV_KEY];
  if (current?.trim()) return null;
  const line = `${ENV_KEY}='${command}'`;
  // Every such line: with the key there twice, the last one counts.
  const lines = new RegExp(`^${ENV_KEY}=.*$`, "gm");
  if (text.match(lines)) return text.replace(lines, () => line);
  const sep = text === "" || text.endsWith("\n") ? "" : "\n";
  return `${text}${sep}# Your agent, which Tidysum starts once a day on what you approved (tidysum agent setup).\n${line}\n`;
}

export interface SetupOptions {
  /** Which agents to connect, by id (AGENTS); none: every one found on this computer. */
  agents?: string[];
  /** A git checkout; the default when this isn't an installed Tidysum. */
  repo?: string;
  /** An installed Tidysum; the default when the `tidysum` command started this. */
  installed?: Installed;
  home?: string;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  /**
   * The daily run (default true): the first connected agent that can run without a window
   * becomes the one Tidysum starts once a day, unless one is set. An id picks that agent.
   */
  daily?: boolean | string;
  /**
   * Playwright's browser (default true) for the apps that have none in the owner's own Chrome on
   * a free plan (the Claude app, Antigravity), unless one of their servers is a browser already.
   */
  browser?: boolean;
  /** Brokers whose own MCP server to add now, by `tidysum agent add`'s word, or "all". */
  brokers?: string[];
  /**
   * Whether the running Tidysum adds a broker's server to these agents once its accounts are
   * linked (default true). False writes TIDYSUM_ADD_BROKERS=off in .env.
   */
  addBrokers?: boolean;
  run?: Run;
}

function context(opts: SetupOptions): Context {
  const installed = opts.repo ? undefined : (opts.installed ?? installedFromEnv());
  const repo = opts.repo ?? repoRoot();
  const run = opts.run ?? runCommand;
  // An install's `app/current` moves to the new version on upgrade, so links follow it.
  const server: ServerSpec = installed
    ? { command: installed.launcher, args: ["mcp"] }
    : { command: "pnpm", args: ["-s", "--dir", repo, "tidysum", "mcp"] };
  return {
    home: opts.home ?? homedir(),
    platform: opts.platform ?? process.platform,
    installed,
    repo,
    server,
    run,
    dry: opts.dryRun ?? false,
    browser: opts.browser ?? true,
    // npx is a Node script: it runs with the Node beside it, on a PATH of its own. An install's
    // `node/current` moves to the new Node on upgrade.
    browserServer: async () => {
      const args = ["-y", ...PLAYWRIGHT_EXTENSION.args];
      if (installed) {
        const bin = join(installed.home, "node", "current", "bin");
        return { command: join(bin, "npx"), args, env: { PATH: `${bin}:/usr/bin:/bin` } };
      }
      // The npx beside the Node running this, which comes first on that PATH too; a shell's npx
      // can be a version manager's temporary link.
      const beside = join(dirname(process.execPath), "npx");
      return {
        command: (await exists(beside)) ? beside : ((await which(run, "npx")) ?? "npx"),
        args,
        env: { PATH: agentPath(undefined) },
      };
    },
    // The launcher is a full path and brings its own Node. A checkout needs pnpm's full path, and
    // Node on a PATH of its own (not this shell's, which may hold temporary folders).
    appServer: async () =>
      installed
        ? server
        : {
            command: (await which(run, "pnpm")) ?? "pnpm",
            args: server.args,
            env: { PATH: agentPath(undefined) },
          },
  };
}

/** Unknown ids, as an error the owner can act on. */
function pick(ids: string[]): AgentKind[] {
  const unknown = ids.filter((id) => !AGENTS.some((a) => a.id === id));
  if (unknown.length) {
    throw new Error(
      `Tidysum doesn't know ${unknown.join(", ")}. It can set up: ${AGENTS.map((a) => a.id).join(", ")}. ` +
        "Any other MCP client: `tidysum agent list` prints the settings to add.",
    );
  }
  return ids.map((id) => AGENTS.find((a) => a.id === id) as AgentKind);
}

/** What setup did (or, on a dry run, would do), one line per step. */
export async function setupAgent(opts: SetupOptions = {}): Promise<string[]> {
  const c = context(opts);
  const out: string[] = [];
  let agents: AgentKind[];
  if (opts.agents?.length) agents = pick(opts.agents);
  else {
    agents = [];
    for (const a of AGENTS) if (await a.found(c)) agents.push(a);
  }
  if (!agents.length) {
    return [
      `No agent found on this computer. Name one to set it up anyway (tidysum agent setup ${AGENTS.map((a) => a.id).join("|")}),`,
      "or add Tidysum's MCP server to any other MCP client:",
      ...(await mcpSettings(c)),
    ];
  }
  const brokers = pickBrokers(opts.brokers ?? []);
  const skills = new Set<string>();
  for (const a of agents) {
    out.push(`${a.name}:`);
    for (const line of await a.connect(c)) out.push(`  ${line}`);
    for (const r of await addBrokersTo(c, a, brokers)) out.push(`  ${r.line}`);
    const dir = a.skills?.(c);
    if (dir) {
      out.push(
        `  ${skills.has(dir) ? `Skill: linked at ${join(dir, SKILL)}` : await linkSkill(c, dir)}`,
      );
      skills.add(dir);
    }
  }
  out.push(await setupBrokers(c, opts.addBrokers ?? true));
  // The daily run: Tidysum starts this agent once a day on what the owner approved. A running
  // Tidysum reads the setting afresh each hour, so it needs no restart.
  if (opts.daily ?? true) {
    const choice =
      typeof opts.daily === "string" ? pick([opts.daily]) : agents.filter((a) => a.daily);
    out.push(await setupDaily(c, choice));
  }
  if (c.dry) out.unshift("Dry run, nothing changed:");
  return out;
}

// Brokers' own MCP servers (decision 0039) ---------------------------------------------------

const ADD_BROKERS = "TIDYSUM_ADD_BROKERS";

/** Whether the running Tidysum adds linked brokers' servers to the agents (on unless off). */
export const addsBrokers = (env: NodeJS.ProcessEnv = process.env) =>
  !/^(off|false|no|0)$/i.test(env[ADD_BROKERS]?.trim() ?? "");

/** The brokers named, by word, id or server name; "all" is every one. Unknown ones throw. */
export function pickBrokers(words: string[]): (KnownTool & { add: BrokerServer })[] {
  if (words.some((w) => w.trim().toLowerCase() === "all")) return [...BROKER_TOOLS];
  const out: (KnownTool & { add: BrokerServer })[] = [];
  for (const w of words) {
    const k = BROKER_TOOLS.find((b) =>
      [b.add.word, b.id, b.add.name].includes(w.trim().toLowerCase()),
    );
    if (!k) {
      throw new Error(
        `Tidysum knows no broker called ${w}. It knows: ${BROKER_TOOLS.map((b) => b.add.word).join(", ")} (or all).`,
      );
    }
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

/** What adding one broker's server to one agent came to. */
export interface BrokerAdd {
  /** The agent's AGENTS id, and its name. */
  agent: string;
  agentName: string;
  /** The KNOWN_TOOLS id, its name, and the server's name in the agent's settings. */
  tool: string;
  toolName: string;
  server: string;
  /**
   * added: written now; has: the agent has it already; taken: another server of the owner's has
   * its name; manual: the agent keeps remote servers where Tidysum can't write (the Claude app);
   * unsupported: the broker says it doesn't work with this agent; failed: writing it failed.
   */
  result: "added" | "has" | "taken" | "manual" | "unsupported" | "failed";
  line: string;
  /** For one added now: how the owner signs in to it there. */
  sign_in?: string;
}

async function addBrokersTo(
  c: Context,
  a: AgentKind,
  tools: (KnownTool & { add: BrokerServer })[],
  skip?: (agent: string, tool: string) => boolean,
): Promise<BrokerAdd[]> {
  const todo = tools.filter((k) => !skip?.(a.id, k.id));
  if (!todo.length) return [];
  let servers: ToolServer[];
  try {
    servers = (await a.servers(c)).servers;
  } catch {
    servers = [];
  }
  const out: BrokerAdd[] = [];
  for (const k of todo) {
    const s = k.add;
    const name = k.name ?? k.id;
    const base = { agent: a.id, agentName: a.name, tool: k.id, toolName: name, server: s.name };
    if (s.agents && !s.agents.includes(a.id)) {
      const where = s.agents.map((id) => AGENTS.find((x) => x.id === id)?.name ?? id);
      out.push({
        ...base,
        result: "unsupported",
        line: `${name}: its MCP server works only in ${where.join(" and ")} for now, so it isn't added here`,
      });
    } else if (servers.some((x) => x.known === k.id)) {
      out.push({ ...base, result: "has", line: `${name}: already has its MCP server` });
    } else if (servers.some((x) => x.name === s.name)) {
      out.push({
        ...base,
        result: "taken",
        line: `${name}: left your own server called ${s.name} as it is`,
      });
    } else if (!a.addRemote) {
      out.push({
        ...base,
        result: "manual",
        line: `${name}: add its MCP server in ${a.name} yourself (Settings, Connectors, Add custom connector): ${s.url}`,
      });
    } else {
      const done = await a.addRemote(c, s).catch(() => "failed" as const);
      const signIn = signInHow(a.id, s.name);
      out.push(
        done === "taken"
          ? {
              ...base,
              result: "taken",
              line: `${name}: left your own server called ${s.name} as it is`,
            }
          : done === "added"
            ? {
                ...base,
                result: "added",
                line: `${name}: added its MCP server (${s.name}); sign in to it once: ${signIn}`,
                sign_in: signIn,
              }
            : {
                ...base,
                result: "failed",
                line: `${name}: adding its MCP server failed; add ${s.url} as ${s.name} in ${a.name}'s MCP settings`,
              },
      );
    }
  }
  return out;
}

/**
 * Adds brokers' own MCP servers to the agents connected to Tidysum on this computer (or the ones
 * named), never changing an entry an agent has already. `skip` leaves out pairs done before.
 */
export async function addBrokers(
  opts: SetupOptions & {
    tools: (KnownTool & { add: BrokerServer })[];
    skip?: (agent: string, tool: string) => boolean;
  },
): Promise<BrokerAdd[]> {
  const c = context(opts);
  const named = opts.agents?.length ? pick(opts.agents) : null;
  const out: BrokerAdd[] = [];
  for (const a of named ?? AGENTS) {
    if (!(await a.found(c).catch(() => false))) continue;
    // With none named, only agents that have Tidysum: the owner chose those.
    if (!named && !(await a.servers(c).catch(() => ({ tidysum: false }))).tidysum) continue;
    out.push(...(await addBrokersTo(c, a, opts.tools, opts.skip)));
  }
  return out;
}

export type AddBrokersFn = typeof addBrokers;

/** `tidysum agent add <broker ...>`: one line per agent and broker. */
export async function addBrokersNow(words: string[], opts: SetupOptions = {}): Promise<string[]> {
  const tools = pickBrokers(words);
  if (!tools.length) {
    throw new Error(
      `Name a broker: tidysum agent add ${BROKER_TOOLS.map((b) => b.add.word).join("|")}|all`,
    );
  }
  const done = await addBrokers({ ...opts, tools });
  if (!done.length) {
    return ["No agent connected to Tidysum here. Run tidysum agent setup first."];
  }
  const out = done.map((r) => `${r.agentName}: ${r.line}`);
  if (opts.dryRun) out.unshift("Dry run, nothing changed:");
  return out;
}

/** The setting for adding linked brokers' servers later; --no-brokers turns it off. */
async function setupBrokers(c: Context, on: boolean): Promise<string> {
  const file = join(c.installed ? c.installed.home : c.repo, ".env");
  const text = await readFile(file, "utf8").catch(() => null);
  const current = text === null ? {} : parseEnv(text);
  // Only the ones linking an account adds by itself: an askFirst one waits for `tidysum agent add`.
  const words = BROKER_TOOLS.filter((b) => !b.add.askFirst).map((b) =>
    (b.name ?? b.id).replace(/ trading$/, ""),
  );
  if (!on) {
    if (text !== null && addsBrokers(current) && !c.dry) {
      await writeFile(
        file,
        withEnvValues(
          text,
          { [ADD_BROKERS]: "off" },
          "Don't add brokers' own MCP servers to your agents (tidysum agent setup --no-brokers).",
        ),
      );
    }
    return text === null
      ? `Brokers: no ${file} yet, so nothing turns off adding brokers' servers; set ${ADD_BROKERS}=off in it later`
      : `Brokers: off, Tidysum won't add brokers' own MCP servers (${ADD_BROKERS}=off in ${file})`;
  }
  if (!addsBrokers(current)) {
    return `Brokers: off (${ADD_BROKERS}=off in ${file}); tidysum agent add <broker> adds one anyway`;
  }
  return `Brokers: once you link ${words.slice(0, -1).join(", ")} or ${words.at(-1)}, Tidysum adds that broker's own MCP server to these agents, and you sign in to it once there. Tidysum never sees that login (--no-brokers turns this off)`;
}

/** The skill, linked rather than copied so an update brings it along. */
async function linkSkill(c: Context, dir: string): Promise<string> {
  const skillsDir = c.installed
    ? join(c.installed.home, "app", "current", "skills")
    : join(c.repo, "skills");
  const link = join(dir, SKILL);
  const target = join(skillsDir, SKILL);
  const existing = await lstat(link).catch(() => null);
  if (!existing) {
    if (!c.dry) {
      await mkdir(dirname(link), { recursive: true });
      await symlink(target, link);
    }
    return `Skill: linked ${link} to ${target}`;
  }
  if (existing.isSymbolicLink() && (await readlink(link)) === target) {
    return `Skill: already linked at ${link}`;
  }
  return `Skill: left ${link} as it is (it isn't a link to ${target}; remove it to relink)`;
}

/** Sets TIDYSUM_AGENT_COMMAND to the first of `agents` on PATH, unless it's set already. */
async function setupDaily(c: Context, agents: AgentKind[]): Promise<string> {
  const dir = c.installed ? c.installed.home : c.repo;
  const file = join(dir, ".env");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return `Daily run: no ${file} yet; once there is one, run this again (or set ${ENV_KEY} in it).`;
  }
  const set = parseEnv(text)[ENV_KEY];
  if (isAgentCommandOff(set)) {
    return `Daily run: off, your agent checks in on its own schedule (${ENV_KEY}=off in ${file})`;
  }
  if (set?.trim()) {
    return `Daily run: already set (${ENV_KEY} in ${file})`;
  }
  for (const a of agents) {
    if (!a.daily) continue;
    // A full path: the service doesn't run with the login shell's PATH.
    const path = await which(c.run, a.daily.bin);
    if (!path) continue;
    const next = withDailyCommand(text, a.daily.command(path));
    if (next !== null && !c.dry) await writeFile(file, next);
    return `Daily run: Tidysum starts ${a.name} once a day on the actions you approved (${ENV_KEY} in ${file}; \`tidysum work\` shows what it gets)`;
  }
  return `Daily run: none of these can run without a window here; set ${ENV_KEY} in ${file} to your agent's command (.env.example has examples).`;
}

/** Tidysum's server as most MCP clients' settings take it, for one Tidysum doesn't set up itself. */
async function mcpSettings(c: Context): Promise<string[]> {
  const spec = await c.appServer();
  return JSON.stringify({ mcpServers: { tidysum: spec } }, null, 2).split("\n");
}

/** `tidysum agent list`: the agents setup knows, which are here and connected, and the settings for any other. */
export async function listAgents(opts: SetupOptions = {}): Promise<string[]> {
  const c = context(opts);
  const out = ["Agents `tidysum agent setup` connects:"];
  for (const a of AGENTS) {
    const found = await a.found(c);
    const state = !found
      ? "not found"
      : (await a.connected(c))
        ? "connected"
        : "found, not connected";
    out.push(
      `  ${a.id.padEnd(15)}${a.name.padEnd(16)}${state}${a.daily ? "" : "  (no daily run: it needs a window)"}`,
    );
  }
  out.push(
    "",
    "Any other MCP client (Windsurf, VS Code, Zed, Goose, LM Studio, ...): add this stdio server.",
    `Give it ${join(c.installed ? join(c.installed.home, "app", "current") : c.repo, "skills", SKILL, "SKILL.md")} as instructions,`,
    "or use the server's carry_out_action prompt.",
    ...(await mcpSettings(c)),
    "",
    "Over the network: set TIDYSUM_MCP_TOKEN, and point the client at http://127.0.0.1:<PORT>/mcp",
    "(Streamable HTTP) with the header Authorization: Bearer <TIDYSUM_MCP_TOKEN>.",
  );
  return out;
}

/**
 * Every agent Tidysum knows, whether it is on this computer, and the MCP servers its settings list
 * (decision 0023). Reads settings files only: it starts no agent and no server, so the page can
 * ask for it often. A file that can't be read leaves that agent with no servers and the reason.
 */
export async function readAgentServers(opts: SetupOptions = {}): Promise<AgentServers[]> {
  const c = context(opts);
  return Promise.all(
    AGENTS.map(async (a): Promise<AgentServers> => {
      const base = { agent: a.id, name: a.name };
      if (!(await a.found(c).catch(() => false))) {
        return { ...base, found: false, connected: false, servers: [] };
      }
      try {
        const { servers, tidysum } = await a.servers(c);
        return { ...base, found: true, connected: tidysum, servers };
      } catch (e) {
        const why = (e as Error).message.replace(/\. Fix it, then run this again\.$/, "");
        return { ...base, found: true, connected: false, servers: [], error: why };
      }
    }),
  );
}
