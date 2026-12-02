import { lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentRules,
  dailyCommand,
  installedRules,
  mergeAllow,
  type Run,
  repoRoot,
  setupAgent,
  withDailyCommand,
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

/** A fake `claude` CLI: records calls; `mcp get` fails until `mcp add` ran. */
function fakeClaude(installed = true) {
  const calls: string[] = [];
  let added = false;
  const run: Run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (!installed) return { ok: false };
    if (cmd === "sh") return { ok: true, out: "/usr/local/bin/claude\n" };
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
    expect(first[0]).toMatch(/^Permissions: allowed /);
    expect(first[1]).toMatch(/^Skill: linked /);
    expect(first[2]).toBe("MCP server: added tidysum for your user");
    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
    expect(settings).toEqual({ theme: "dark", permissions: { allow: agentRules(REPO) } });
    const link = join(home, ".claude", "skills", "tidysum-actions");
    expect(await readlink(link)).toBe("/opt/tidysum/skills/tidysum-actions");
    expect(claude.calls).toContain(
      "claude mcp add --scope user tidysum -- pnpm -s --dir /opt/tidysum tidysum mcp",
    );

    const again = await setupAgent({ repo: REPO, home, run: claude.run });
    expect(again).toEqual([
      `Permissions: already allowed in ${join(home, ".claude", "settings.json")}`,
      `Skill: already linked at ${link}`,
      "MCP server: tidysum is already added",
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
    const out = await setupAgent({ repo: REPO, home, run: fakeClaude(false).run, dryRun: true });
    expect(out[0]).toBe("Dry run, nothing changed:");
    expect(out[3]).toMatch(/claude mcp add --scope user tidysum -- pnpm -s --dir \/opt\/tidysum/);
    expect(await lstat(join(home, ".claude")).catch(() => null)).toBeNull();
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
});
