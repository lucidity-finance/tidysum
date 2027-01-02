import { lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  addBrokers,
  addBrokersNow,
  agentRules,
  codexServer,
  dailyCommand,
  installedRules,
  listAgents,
  mergeAllow,
  pickBrokers,
  type Run,
  repoRoot,
  setupAgent,
  withCodexRemote,
  withCodexServer,
  withDailyCommand,
  withMcpServer,
} from "../src/agentSetup.js";

const REPO = "/opt/tidysum";
const homes: string[] = [];
const newHome = async () => {
  const h = await mkdtemp(join(tmpdir(), "tidysum-home-"));
  homes.push(h);
  return h;
};
afterEach(async () => {
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true });
});

/**
 * A fake computer with these commands on PATH (`claude` by default): records calls; `claude mcp
 * get` fails until `mcp add` ran.
 */
function fakeClaude(installed: boolean | string[] = true) {
  const calls: string[] = [];
  let added = false;
  const bins = installed === true ? ["claude"] : installed === false ? [] : installed;
  const run: Run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "sh") {
      const bin = args[1]?.replace("command -v ", "") ?? "";
      return bins.includes(bin) ? { ok: true, out: `/usr/local/bin/${bin}\n` } : { ok: false };
    }
    if (!bins.includes(cmd)) return { ok: false };
    if (args[0] === "mcp" && args[1] === "get") return { ok: added };
    if (args[0] === "mcp" && args[1] === "add") added = true;
    return { ok: true };
  };
  return { run, calls };
}

describe("agent setup", () => {
  it("allows only Tidysum's MCP tools and its command line in this repo", () => {
    expect(agentRules(REPO)).toEqual(["Bash(pnpm -C /opt/tidysum -s tidysum:*)", "mcp__tidysum"]);
    expect(repoRoot()).not.toMatch(/\/$/);
  });

  it("adds the rules and keeps every other setting", () => {
    const { settings, added } = mergeAllow(
      { model: "x", permissions: { allow: ["Bash(ls)", "mcp__tidysum"], deny: ["Bash(rm:*)"] } },
      agentRules(REPO),
    );
    expect(added).toEqual(["Bash(pnpm -C /opt/tidysum -s tidysum:*)"]);
    expect(settings).toEqual({
      model: "x",
      permissions: {
        allow: ["Bash(ls)", "mcp__tidysum", "Bash(pnpm -C /opt/tidysum -s tidysum:*)"],
        deny: ["Bash(rm:*)"],
      },
    });
    expect(() => mergeAllow({ permissions: { allow: "all" } }, [])).toThrow(/list of rules/);
    expect(() => mergeAllow([], [])).toThrow(/JSON object/);
  });

  it("sets up permissions, the skill and the MCP server once, and again changes nothing", async () => {
    const home = await newHome();
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", "settings.json"), '{"theme":"dark"}');
    const claude = fakeClaude();

    const first = await setupAgent({ repo: REPO, home, run: claude.run });
    expect(first[0]).toBe("Claude Code:");
    expect(first[1]).toMatch(/^ {2}Permissions: allowed /);
    expect(first[2]).toBe("  MCP server: added tidysum for your user");
    expect(first[3]).toMatch(/^ {2}Skill: linked /);
    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
    expect(settings).toEqual({ theme: "dark", permissions: { allow: agentRules(REPO) } });
    const link = join(home, ".claude", "skills", "tidysum-actions");
    expect(await readlink(link)).toBe("/opt/tidysum/skills/tidysum-actions");
    expect(claude.calls).toContain(
      "claude mcp add --scope user tidysum -- pnpm -s --dir /opt/tidysum tidysum mcp",
    );

    const again = await setupAgent({ repo: REPO, home, run: claude.run });
    expect(again).toEqual([
      "Claude Code:",
      `  Permissions: already allowed in ${join(home, ".claude", "settings.json")}`,
      "  MCP server: tidysum is already added",
      `  Skill: already linked at ${link}`,
      "Brokers: once you link Robinhood, Schwab, Interactive Brokers or Webull, Tidysum adds that broker's own MCP server to these agents, and you sign in to it once there. Tidysum never sees that login (--no-brokers turns this off)",
      "Daily run: no /opt/tidysum/.env yet; once there is one, run this again (or set TIDYSUM_AGENT_COMMAND in it).",
    ]);
  });

  it("points an installed Tidysum's agent at the tidysum command and the current version's skill", async () => {
    const home = await newHome();
    const installed = { home: "/u/.tidysum", launcher: "/u/.tidysum/bin/tidysum" };
    const claude = fakeClaude();
    await setupAgent({ installed, home, run: claude.run });
    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
    expect(settings.permissions.allow).toEqual([
      "Bash(tidysum:*)",
      "Bash(/u/.tidysum/bin/tidysum:*)",
      "mcp__tidysum",
    ]);
    expect(installedRules(installed)).toEqual(settings.permissions.allow);
    expect(await readlink(join(home, ".claude", "skills", "tidysum-actions"))).toBe(
      "/u/.tidysum/app/current/skills/tidysum-actions",
    );
    expect(claude.calls).toContain(
      "claude mcp add --scope user tidysum -- /u/.tidysum/bin/tidysum mcp",
    );
  });

  it("changes nothing on a dry run and says how to add the server without claude", async () => {
    const home = await newHome();
    const out = await setupAgent({
      agents: ["claude-code"],
      repo: REPO,
      home,
      run: fakeClaude(false).run,
      dryRun: true,
    });
    expect(out[0]).toBe("Dry run, nothing changed:");
    expect(out[3]).toMatch(/claude mcp add --scope user tidysum -- pnpm -s --dir \/opt\/tidysum/);
    expect(await lstat(join(home, ".claude")).catch(() => null)).toBeNull();
  });

  it("connects the Claude app's Code tab without the claude command, through the app's own settings", async () => {
    const home = await newHome();
    const app = join(home, "Library", "Application Support", "Claude");
    await mkdir(app, { recursive: true });
    const out = await setupAgent({
      agents: ["claude-code", "claude-desktop"],
      installed: { home: "/u/.tidysum", launcher: "/u/.tidysum/bin/tidysum" },
      home,
      platform: "darwin",
      run: fakeClaude(false).run,
      browser: false,
    });
    expect(out.join("\n")).toContain("the Claude app's Code tab doesn't need it");
    expect(out.join("\n")).not.toContain("claude mcp add");
    const config = JSON.parse(await readFile(join(app, "claude_desktop_config.json"), "utf8"));
    expect(config.mcpServers).toEqual({
      tidysum: { command: "/u/.tidysum/bin/tidysum", args: ["mcp"] },
    });
    expect(await readlink(join(home, ".claude", "skills", "tidysum-actions"))).toBe(
      "/u/.tidysum/app/current/skills/tidysum-actions",
    );
    // `tidysum agent list` is how docs/install-for-agents.md checks the result.
    const list = (bins: boolean) =>
      listAgents({ repo: REPO, home, platform: "darwin", run: fakeClaude(bins).run });
    expect((await list(false)).find((l) => l.includes("claude-code"))).toMatch(/ connected/);
    // With the command installed, it has servers of its own, and Tidysum isn't among them yet.
    expect((await list(true)).find((l) => l.includes("claude-code"))).toMatch(/not connected/);
  });

  it("makes Claude Code the daily run's agent when none is set, and leaves one that is", async () => {
    const home = await newHome();
    const repo = await newHome();
    const env = join(repo, ".env");
    await writeFile(env, "PORT=8080\nTIDYSUM_AGENT_COMMAND=\nTIDYSUM_AGENT_HOURS=\n");
    const dry = await setupAgent({ repo, home, run: fakeClaude().run, dryRun: true });
    expect(dry.at(-1)).toMatch(/^Daily run: Tidysum starts Claude Code once a day/);
    expect(await readFile(env, "utf8")).toBe(
      "PORT=8080\nTIDYSUM_AGENT_COMMAND=\nTIDYSUM_AGENT_HOURS=\n",
    );

    await setupAgent({ repo, home, run: fakeClaude().run });
    const command = dailyCommand("/usr/local/bin/claude");
    expect(command).toBe(
      '"/usr/local/bin/claude" -p "$TIDYSUM_AGENT_PROMPT" --chrome --allowedTools "mcp__tidysum,mcp__claude-in-chrome"',
    );
    const text = await readFile(env, "utf8");
    expect(text).toBe(`PORT=8080\nTIDYSUM_AGENT_COMMAND='${command}'\nTIDYSUM_AGENT_HOURS=\n`);
    // What the service reads back is the command as written.
    expect(parseEnv(text).TIDYSUM_AGENT_COMMAND).toBe(command);

    const again = await setupAgent({ repo, home, run: fakeClaude().run });
    expect(again.at(-1)).toBe(`Daily run: already set (TIDYSUM_AGENT_COMMAND in ${env})`);

    // Off: the owner's agent checks in on its own schedule, and setup leaves it off.
    await writeFile(env, "PORT=8080\nTIDYSUM_AGENT_COMMAND=off\n");
    const off = await setupAgent({ repo, home, run: fakeClaude().run });
    expect(off.at(-1)).toBe(
      `Daily run: off, your agent checks in on its own schedule (TIDYSUM_AGENT_COMMAND=off in ${env})`,
    );
    expect(await readFile(env, "utf8")).toBe("PORT=8080\nTIDYSUM_AGENT_COMMAND=off\n");
    const skipped = await setupAgent({ repo: REPO, home, run: fakeClaude().run, daily: false });
    expect(skipped.some((l) => l.startsWith("Daily run"))).toBe(false);
  });

  it("adds the daily run's command to a .env file without one, and keeps the owner's own", () => {
    expect(withDailyCommand("PORT=1", "agent")).toBe(
      "PORT=1\n# Your agent, which Tidysum starts once a day on what you approved (tidysum agent setup).\nTIDYSUM_AGENT_COMMAND='agent'\n",
    );
    expect(withDailyCommand("TIDYSUM_AGENT_COMMAND=mine\n", "agent")).toBeNull();
    expect(withDailyCommand("TIDYSUM_AGENT_COMMAND=\nX=1\nTIDYSUM_AGENT_COMMAND=\n", "a")).toBe(
      "TIDYSUM_AGENT_COMMAND='a'\nX=1\nTIDYSUM_AGENT_COMMAND='a'\n",
    );
  });

  it("refuses a settings file it can't read rather than overwrite it", async () => {
    const home = await newHome();
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", "settings.json"), "{ not json");
    await expect(setupAgent({ repo: REPO, home, run: fakeClaude().run })).rejects.toThrow(
      /Can't read/,
    );
    expect(await readFile(join(home, ".claude", "settings.json"), "utf8")).toBe("{ not json");
  });

  it("connects every agent it finds, each in its own settings, and links the skill once per folder", async () => {
    const home = await newHome();
    await mkdir(join(home, ".cursor"), { recursive: true });
    await writeFile(join(home, ".cursor", "mcp.json"), '{"mcpServers":{"other":{"command":"x"}}}');
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), 'model = "gpt"\n');
    const pc = fakeClaude(["gemini", "agy", "pnpm"]);
    const out = await setupAgent({ repo: REPO, home, run: pc.run, platform: "linux" });
    // Claude Code and Claude Desktop aren't here; the rest are, by command or by settings folder.
    expect(out.filter((l) => !l.startsWith(" "))).toEqual([
      "Codex:",
      "Gemini CLI:",
      "Antigravity:",
      "Cursor:",
      expect.stringMatching(/^Brokers: once you link/),
      expect.stringMatching(/^Daily run: no \/opt\/tidysum\/.env yet/),
    ]);
    const toml = await readFile(join(home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain('model = "gpt"\n\n# Tidysum');
    expect(toml).toContain('[mcp_servers.tidysum]\ncommand = "/usr/local/bin/pnpm"\n');
    expect(toml).toContain('args = ["-s", "--dir", "/opt/tidysum", "tidysum", "mcp"]');
    expect(toml).toContain('default_tools_approval_mode = "approve"');
    expect(toml).toMatch(/\[mcp_servers\.tidysum\.env\]\nPATH = ".+"/);
    const gemini = JSON.parse(await readFile(join(home, ".gemini", "settings.json"), "utf8"));
    expect(gemini.mcpServers.tidysum).toMatchObject({
      command: "/usr/local/bin/pnpm",
      trust: true,
    });
    const agy = JSON.parse(
      await readFile(join(home, ".gemini", "config", "mcp_config.json"), "utf8"),
    );
    expect(agy.mcpServers.tidysum.trust).toBeUndefined();
    const cursor = JSON.parse(await readFile(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(Object.keys(cursor.mcpServers)).toEqual(["other", "tidysum"]);
    // Codex reads ~/.agents/skills, Gemini CLI ~/.gemini/skills, Antigravity ~/.gemini/config/skills.
    for (const dir of [[".agents"], [".gemini"], [".gemini", "config"]]) {
      expect(await readlink(join(home, ...dir, "skills", "tidysum-actions"))).toBe(
        "/opt/tidysum/skills/tidysum-actions",
      );
    }

    // Run again: nothing changes, and the owner's own edits stay.
    const again = await setupAgent({ repo: REPO, home, run: pc.run, platform: "linux" });
    expect(again.filter((l) => l.includes("  MCP server"))).toEqual([
      `  MCP server: already in ${join(home, ".codex", "config.toml")}`,
      `  MCP server: already in ${join(home, ".gemini", "settings.json")}`,
      `  MCP server: already in ${join(home, ".gemini", "config", "mcp_config.json")}`,
      `  MCP server: already in ${join(home, ".cursor", "mcp.json")}`,
    ]);
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(toml);
  });

  it("finds the Antigravity app by its folder and fills in the empty config it ships", async () => {
    const home = await newHome();
    await mkdir(join(home, ".gemini", "antigravity"), { recursive: true });
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(join(home, ".gemini", "antigravity"), { recursive: true });
    await writeFile(join(home, ".gemini", "config", "mcp_config.json"), "");
    const pc = fakeClaude(["pnpm"]);
    const out = await setupAgent({ repo: REPO, home, run: pc.run, platform: "darwin" });
    expect(out.filter((l) => !l.startsWith(" "))).toEqual([
      "Antigravity:",
      expect.stringMatching(/^Brokers: /),
      expect.stringMatching(/^Daily run/),
    ]);
    const agy = JSON.parse(
      await readFile(join(home, ".gemini", "config", "mcp_config.json"), "utf8"),
    );
    expect(Object.keys(agy.mcpServers)).toEqual(["tidysum", "playwright"]);
    expect(await readlink(join(home, ".gemini", "config", "skills", "tidysum-actions"))).toBe(
      "/opt/tidysum/skills/tidysum-actions",
    );
  });

  it("gives the Claude app and Antigravity Playwright's browser, once, unless they have one", async () => {
    const home = await newHome();
    const file = join(
      home,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    );
    const run = fakeClaude(["pnpm", "npx"]).run;
    const opts = { agents: ["claude-desktop"], repo: REPO, home, run, platform: "darwin" as const };
    const out = await setupAgent({ ...opts, daily: false });
    expect(out[2]).toMatch(/^ {2}Browser: added Playwright to .+claude_desktop_config\.json/);
    expect(out[2]).toContain("chromewebstore.google.com");
    const config = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(config.mcpServers)).toEqual(["tidysum", "playwright"]);
    // The npx beside the Node running setup, else the shell's.
    expect(config.mcpServers.playwright.command).toMatch(/\/npx$/);
    expect(config.mcpServers.playwright.args).toEqual([
      "-y",
      "@playwright/mcp@latest",
      "--extension",
    ]);
    expect(config.mcpServers.playwright.env.PATH).toContain("/usr/bin");
    // Again: nothing changes.
    const text = await readFile(file, "utf8");
    const again = await setupAgent({ ...opts, daily: false });
    expect(again.slice(1, -1)).toEqual([
      `  MCP server: already in ${file}`,
      `  Browser: playwright already in ${file}`,
    ]);
    expect(await readFile(file, "utf8")).toBe(text);

    // A browser the owner gave it stays its browser, and --no-browser adds none.
    const own = await newHome();
    const agyFile = join(own, ".gemini", "config", "mcp_config.json");
    await mkdir(dirname(agyFile), { recursive: true });
    await writeFile(
      agyFile,
      '{"mcpServers":{"chrome-devtools":{"command":"npx","args":["chrome-devtools-mcp@latest"]}}}',
    );
    const kept = await setupAgent({
      agents: ["antigravity"],
      repo: REPO,
      home: own,
      run,
      daily: false,
    });
    expect(kept).toContain(`  Browser: chrome-devtools already in ${agyFile}`);
    expect(Object.keys(JSON.parse(await readFile(agyFile, "utf8")).mcpServers)).toEqual([
      "chrome-devtools",
      "tidysum",
    ]);
    const bare = await newHome();
    const off = await setupAgent({ ...opts, home: bare, daily: false, browser: false });
    expect(off.some((l) => l.includes("Browser"))).toBe(false);
    const bareFile = file.replace(home, bare);
    expect(Object.keys(JSON.parse(await readFile(bareFile, "utf8")).mcpServers)).toEqual([
      "tidysum",
    ]);
  });

  it("adds Playwright to an app connected before, finds a browser by its package, and a dry run writes nothing", async () => {
    const run = fakeClaude([]).run;
    const opts = { agents: ["claude-desktop"], repo: REPO, run, platform: "linux" as const };
    const at = (home: string) => join(home, ".config", "Claude", "claude_desktop_config.json");
    const before = await newHome();
    await mkdir(dirname(at(before)), { recursive: true });
    await writeFile(at(before), '{"mcpServers":{"tidysum":{"command":"t"}}}');
    const out = await setupAgent({ ...opts, home: before, daily: false });
    expect(out[2]).toMatch(/Browser: added Playwright/);
    expect(out[2]).toMatch(/quit and reopen Claude Desktop/);
    expect(Object.keys(JSON.parse(await readFile(at(before), "utf8")).mcpServers)).toEqual([
      "tidysum",
      "playwright",
    ]);

    const scoped = await newHome();
    await mkdir(dirname(at(scoped)), { recursive: true });
    const pw =
      '{"mcpServers":{"pw":{"command":"npx","args":["@playwright/mcp@latest","--extension"]}}}';
    await writeFile(at(scoped), pw);
    expect(await setupAgent({ ...opts, home: scoped, daily: false })).toContain(
      `  Browser: pw already in ${at(scoped)}`,
    );

    const dry = await newHome();
    await mkdir(dirname(at(dry)), { recursive: true });
    await writeFile(at(dry), '{"mcpServers":{"tidysum":{"command":"t"}}}');
    await setupAgent({ ...opts, home: dry, daily: false, dryRun: true });
    expect(await readFile(at(dry), "utf8")).toBe('{"mcpServers":{"tidysum":{"command":"t"}}}');
  });

  it("starts an installed Tidysum's Playwright with its own Node", async () => {
    const home = await newHome();
    const tidysumHome = join(home, ".tidysum");
    await setupAgent({
      agents: ["claude-desktop"],
      installed: { home: tidysumHome, launcher: join(home, ".local", "bin", "tidysum") },
      home,
      run: fakeClaude([]).run,
      platform: "linux",
      daily: false,
    });
    const config = JSON.parse(
      await readFile(join(home, ".config", "Claude", "claude_desktop_config.json"), "utf8"),
    );
    const bin = join(tidysumHome, "node", "current", "bin");
    expect(config.mcpServers.playwright).toEqual({
      command: join(bin, "npx"),
      args: ["-y", "@playwright/mcp@latest", "--extension"],
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
  });

  it("sets up a named agent even when it isn't found, and refuses one it doesn't know", async () => {
    const home = await newHome();
    const out = await setupAgent({
      agents: ["claude-desktop"],
      repo: REPO,
      home,
      run: fakeClaude([]).run,
      platform: "darwin",
      daily: false,
    });
    const file = join(
      home,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    );
    expect(out[1]).toMatch(
      new RegExp(`^ {2}MCP server: added tidysum to ${file.replace(/[.]/g, "\\.")}`),
    );
    expect(JSON.parse(await readFile(file, "utf8")).mcpServers.tidysum.args).toEqual([
      "-s",
      "--dir",
      "/opt/tidysum",
      "tidysum",
      "mcp",
    ]);
    await expect(setupAgent({ agents: ["chatgpt"], repo: REPO, home })).rejects.toThrow(
      /doesn't know chatgpt/,
    );
    expect(
      (await setupAgent({ repo: REPO, home: await newHome(), run: fakeClaude([]).run }))[0],
    ).toMatch(/^No agent found/);
  });

  it("gives the daily run to the first connected agent that runs without a window, or the one picked", async () => {
    const home = await newHome();
    const repo = await newHome();
    const env = join(repo, ".env");
    await writeFile(env, "TIDYSUM_AGENT_COMMAND=\n");
    const run = fakeClaude(["codex", "gemini"]).run;
    const out = await setupAgent({ agents: ["cursor", "gemini", "codex"], repo, home, run });
    expect(out.at(-1)).toMatch(/^Daily run: Tidysum starts Gemini CLI once a day/);
    expect(parseEnv(await readFile(env, "utf8")).TIDYSUM_AGENT_COMMAND).toBe(
      '"/usr/local/bin/gemini" -p "$TIDYSUM_AGENT_PROMPT"',
    );

    await writeFile(env, "TIDYSUM_AGENT_COMMAND=\n");
    await setupAgent({ agents: ["gemini"], repo, home, run, daily: "codex" });
    expect(parseEnv(await readFile(env, "utf8")).TIDYSUM_AGENT_COMMAND).toBe(
      '"/usr/local/bin/codex" exec --skip-git-repo-check "$TIDYSUM_AGENT_PROMPT"',
    );

    await writeFile(env, "TIDYSUM_AGENT_COMMAND=\n");
    const none = await setupAgent({ agents: ["cursor"], repo, home, run });
    expect(none.at(-1)).toMatch(/^Daily run: none of these can run without a window/);
  });

  it("adds Tidysum to MCP settings without touching the rest", () => {
    expect(withMcpServer({ x: 1 }, { command: "t" })).toEqual({
      x: 1,
      mcpServers: { tidysum: { command: "t" } },
    });
    expect(withMcpServer({ mcpServers: { tidysum: { command: "mine" } } }, {})).toBeNull();
    expect(() => withMcpServer({ mcpServers: [] }, {})).toThrow(/isn't an object/);
    const spec = { command: "/u/.tidysum/bin/tidysum", args: ["mcp"] };
    expect(codexServer(spec)).toBe(
      '[mcp_servers.tidysum]\ncommand = "/u/.tidysum/bin/tidysum"\nargs = ["mcp"]\ndefault_tools_approval_mode = "approve"\n',
    );
    expect(withCodexServer("", spec)).toMatch(/^# Tidysum's MCP server/);
    expect(withCodexServer('[mcp_servers.tidysum]\ncommand = "x"\n', spec)).toBeNull();
    expect(withCodexServer("[mcp_servers.tidysum-old]\n", spec)).not.toBeNull();
  });

  it("lists the agents it knows and the settings for any other client", async () => {
    const home = await newHome();
    const out = await listAgents({ repo: REPO, home, run: fakeClaude(["codex", "pnpm"]).run });
    expect(out.find((l) => l.includes("codex"))).toMatch(/Codex\s+found, not connected/);
    expect(out.find((l) => l.includes("claude-code"))).toMatch(/not found/);
    const json = out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1).join("\n");
    expect(JSON.parse(json).mcpServers.tidysum.command).toBe("/usr/local/bin/pnpm");
  });
});

describe("brokers' own MCP servers", () => {
  const RH = "https://agent.robinhood.com/mcp/trading";

  it("names brokers by word, id or all, and refuses one it doesn't know", () => {
    expect(pickBrokers(["robinhood", "ibkr", "robinhood-trading"]).map((b) => b.id)).toEqual([
      "robinhood-trading",
      "ibkr",
    ]);
    expect(pickBrokers(["all"])).toHaveLength(5);
    expect(() => pickBrokers(["vanguard"])).toThrow(/knows no broker called vanguard/);
  });

  it("adds a broker's server to each connected agent in its own format, once", async () => {
    const home = await newHome();
    const json = (o: unknown) => `${JSON.stringify(o)}\n`;
    const tidysum = { command: "tidysum", args: ["mcp"] };
    await mkdir(join(home, ".cursor"), { recursive: true });
    await writeFile(join(home, ".cursor", "mcp.json"), json({ mcpServers: { tidysum } }));
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(join(home, ".gemini", "antigravity"), { recursive: true });
    await writeFile(join(home, ".gemini", "settings.json"), json({ mcpServers: { tidysum } }));
    await writeFile(
      join(home, ".gemini", "config", "mcp_config.json"),
      json({ mcpServers: { tidysum } }),
    );
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), '[mcp_servers.tidysum]\ncommand = "t"\n');
    // Claude Code has Tidysum: `mcp add` is what writes there.
    await writeFile(join(home, ".claude.json"), json({ mcpServers: { tidysum } }));
    const claude = fakeClaude();
    const tools = pickBrokers(["robinhood"]);

    const done = await addBrokers({ home, run: claude.run, repo: REPO, tools });
    expect(done.map((r) => [r.agent, r.result])).toEqual([
      ["claude-code", "added"],
      ["codex", "added"],
      ["gemini", "added"],
      ["antigravity", "added"],
      ["cursor", "added"],
    ]);
    expect(done[0]?.sign_in).toBe("in Claude Code, type /mcp and pick robinhood-trading");
    expect(claude.calls).toContain(
      `claude mcp add --transport http --scope user robinhood-trading ${RH}`,
    );
    const read = async (...p: string[]) => JSON.parse(await readFile(join(home, ...p), "utf8"));
    expect((await read(".cursor", "mcp.json")).mcpServers["robinhood-trading"]).toEqual({
      url: RH,
    });
    expect((await read(".gemini", "settings.json")).mcpServers["robinhood-trading"]).toEqual({
      httpUrl: RH,
    });
    expect(
      (await read(".gemini", "config", "mcp_config.json")).mcpServers["robinhood-trading"],
    ).toEqual({ serverUrl: RH });
    const toml = await readFile(join(home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain(`[mcp_servers.robinhood-trading]\nurl = "${RH}"\n`);
    expect(toml.startsWith('[mcp_servers.tidysum]\ncommand = "t"\n')).toBe(true);

    // Again: each has it now (Claude Code's file is the fake's to write, so it says so itself).
    await writeFile(
      join(home, ".claude.json"),
      json({ mcpServers: { tidysum, "robinhood-trading": { type: "http", url: RH } } }),
    );
    const again = await addBrokers({ home, run: claude.run, repo: REPO, tools });
    expect(again.every((r) => r.result === "has")).toBe(true);
  });

  it("never changes the owner's own entry, skips agents without Tidysum, and leaves the Claude app to its own screen", async () => {
    const home = await newHome();
    await mkdir(join(home, ".cursor"), { recursive: true });
    // The owner's own server under the same name, pointing elsewhere.
    const mine = { mcpServers: { tidysum: { command: "t" }, ibkr: { command: "my-ibkr" } } };
    await writeFile(join(home, ".cursor", "mcp.json"), JSON.stringify(mine));
    // Codex is here but not connected to Tidysum: left alone.
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), 'model = "x"\n');
    const desktop = join(home, "Library", "Application Support", "Claude");
    await mkdir(desktop, { recursive: true });
    await writeFile(
      join(desktop, "claude_desktop_config.json"),
      JSON.stringify({ mcpServers: { tidysum: { command: "t" } } }),
    );
    const done = await addBrokers({
      home,
      platform: "darwin",
      run: fakeClaude(false).run,
      repo: REPO,
      tools: pickBrokers(["ibkr", "schwab"]),
    });
    expect(done.map((r) => [r.agent, r.tool, r.result])).toEqual([
      ["claude-desktop", "ibkr", "manual"],
      ["claude-desktop", "schwab", "manual"],
      ["cursor", "ibkr", "taken"],
      ["cursor", "schwab", "unsupported"],
    ]);
    expect(done[0]?.line).toContain("Settings, Connectors, Add custom connector");
    expect(JSON.parse(await readFile(join(home, ".cursor", "mcp.json"), "utf8"))).toEqual(mine);
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe('model = "x"\n');
    // A skip leaves out what was handled before.
    const skipped = await addBrokers({
      home,
      platform: "darwin",
      run: fakeClaude(false).run,
      repo: REPO,
      tools: pickBrokers(["ibkr"]),
      skip: (agent) => agent === "cursor",
    });
    expect(skipped.map((r) => r.agent)).toEqual(["claude-desktop"]);
  });

  it("adds named brokers during setup, and --no-brokers turns later adds off in .env", async () => {
    const home = await newHome();
    const repo = await newHome();
    await writeFile(join(repo, ".env"), "PORT=8080\n");
    await mkdir(join(home, ".cursor"), { recursive: true });
    const out = await setupAgent({
      agents: ["cursor"],
      repo,
      home,
      run: fakeClaude(false).run,
      brokers: ["webull"],
      addBrokers: false,
      daily: false,
    });
    expect(out).toContain(
      "  Webull: added its MCP server (webull); sign in to it once: in Cursor Settings, Tools & MCP, click Connect beside webull",
    );
    expect(out.at(-1)).toMatch(/^Brokers: off, Tidysum won't add/);
    const env = await readFile(join(repo, ".env"), "utf8");
    expect(parseEnv(env).TIDYSUM_ADD_BROKERS).toBe("off");
    // Setup again without the flag leaves it off and says so.
    const again = await setupAgent({
      agents: ["cursor"],
      repo,
      home,
      run: fakeClaude(false).run,
      daily: false,
    });
    expect(again.at(-1)).toMatch(/^Brokers: off \(TIDYSUM_ADD_BROKERS=off/);
  });

  it("says when no agent is connected to add one to", async () => {
    const home = await newHome();
    expect(
      await addBrokersNow(["robinhood"], { home, run: fakeClaude(false).run, repo: REPO }),
    ).toEqual(["No agent connected to Tidysum here. Run tidysum agent setup first."]);
    await expect(addBrokersNow([], { home, repo: REPO })).rejects.toThrow(/Name a broker/);
  });

  it("adds to Codex's config.toml only when no table has the name", () => {
    const s = { name: "webull", url: "https://api.webull.com/mcp", word: "webull" };
    expect(withCodexRemote("", s)).toBe(
      '# A broker\'s own MCP server: sign in with codex mcp login webull (tidysum).\n[mcp_servers.webull]\nurl = "https://api.webull.com/mcp"\n',
    );
    expect(withCodexRemote('[mcp_servers."webull"]\nurl = "x"\n', s)).toBeNull();
    expect(withCodexRemote("[mcp_servers.webull.env]\nA = 1\n", s)).toBeNull();
    // Other ways TOML defines it, or one [mcp_servers] table: left alone, never a second one.
    expect(withCodexRemote("[mcp_servers.'webull']\nurl = \"x\"\n", s)).toBeNull();
    expect(withCodexRemote('mcp_servers.webull.command = "x"\n', s)).toBeNull();
    expect(withCodexRemote('[mcp_servers]\nother = { command = "x" }\n', s)).toBeNull();
    // Another server whose name starts the same is no clash.
    expect(withCodexRemote('[mcp_servers.webull2]\nurl = "x"\n', s)).toContain(
      "[mcp_servers.webull]",
    );
  });
});
