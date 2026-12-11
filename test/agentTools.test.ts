import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { readAgentServers } from "../src/agentSetup.js";
import { connect } from "../src/db/client.js";
import { appUser } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import { createTidysumMcpServer } from "../src/mcp/server.js";
import { parsePolicy } from "../src/policy/policy.js";
import { activatePolicy } from "../src/policy/store.js";
import {
  type AgentServers,
  brokersLinked,
  connections,
  reporterName,
  serversFromClaudeJson,
  serversFromCodexToml,
  serversFromJson,
  storedServers,
  toolServer,
} from "../src/tools/agentTools.js";
import { browserReportedLately, readToolReports } from "../src/tools/reports.js";

const ROBINHOOD = "https://agent.robinhood.com/mcp/trading";

describe("reading an agent's MCP settings", () => {
  it("keeps a remote server's host and nothing secret", () => {
    const s = toolServer("robinhood-trading", {
      type: "http",
      url: `${ROBINHOOD}?key=secret`,
      headers: { Authorization: "Bearer secret" },
    });
    expect(s).toEqual({
      name: "robinhood-trading",
      transport: "http",
      host: "agent.robinhood.com",
      known: "robinhood-trading",
    });
    expect(JSON.stringify(s)).not.toContain("secret");
  });

  it("names a local server by the package it runs, never its other arguments or env", () => {
    expect(
      toolServer("playwright", {
        command: "npx",
        args: ["-y", "@playwright/mcp@latest", "--token=abc"],
        env: { KEY: "abc" },
      }),
    ).toEqual({
      name: "playwright",
      transport: "stdio",
      program: "@playwright/mcp",
      known: "browser",
    });
    const own = toolServer("notes", { command: "/usr/local/bin/notes-mcp", args: ["sk-123"] });
    expect(own).toEqual({ name: "notes", transport: "stdio", program: "notes-mcp" });
    expect(toolServer("broken", { args: [] })).toBeNull();
  });

  it("reads Gemini's httpUrl and Antigravity's serverUrl, and leaves Tidysum's own server out", () => {
    const servers = serversFromJson({
      mcpServers: {
        tidysum: { command: "tidysum", args: ["mcp"] },
        a: { httpUrl: "https://a.example/mcp" },
        b: { serverUrl: "https://b.example/mcp" },
      },
    });
    expect(servers.map((s) => [s.name, s.host])).toEqual([
      ["a", "a.example"],
      ["b", "b.example"],
    ]);
  });

  it("reads Claude Code's user servers and each folder's own", () => {
    const servers = serversFromClaudeJson({
      mcpServers: { tidysum: { command: "tidysum" } },
      projects: {
        "/Users/someone/code/app": {
          mcpServers: { "robinhood-trading": { type: "http", url: ROBINHOOD } },
        },
      },
    });
    expect(servers).toEqual([
      {
        name: "robinhood-trading",
        transport: "http",
        host: "agent.robinhood.com",
        folder: "app",
        known: "robinhood-trading",
      },
    ]);
  });

  it("reads Codex's config.toml tables, not their sub-tables", () => {
    const servers = serversFromCodexToml(
      [
        'model = "x"',
        "[mcp_servers.tidysum]",
        'command = "tidysum"',
        "[mcp_servers.robinhood-trading]",
        `url = "${ROBINHOOD}"`,
        '[mcp_servers."docs"]',
        'command = "npx"',
        'args = ["-y", "docs-mcp"]',
        "[mcp_servers.docs.env]",
        'command = "not-a-server"',
        "[profiles.x]",
        'url = "https://ignored.example"',
      ].join("\n"),
    );
    expect(servers.map((s) => [s.name, s.host ?? s.program, s.known])).toEqual([
      ["robinhood-trading", "agent.robinhood.com", "robinhood-trading"],
      ["docs", "docs-mcp", undefined],
    ]);
  });
});

describe("one picture of the tools", () => {
  const claude: AgentServers = {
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
  };
  const codex: AgentServers = {
    agent: "codex",
    name: "Codex",
    found: true,
    connected: true,
    servers: [],
  };

  it("joins settings and reports per tool, money tools first, with the latest approvals state", () => {
    const c = connections(
      [claude, codex],
      [
        {
          actor: "mcp:claude-code",
          at: "2026-12-03T10:00:00.000Z",
          servers: storedServers([
            { name: "robinhood-trading", url: ROBINHOOD, works: true, confirms_each: true },
          ]),
        },
        {
          actor: "mcp:claude-code",
          at: "2026-12-01T10:00:00.000Z",
          servers: storedServers([
            { name: "robinhood-trading", url: ROBINHOOD, confirms_each: false },
          ]),
        },
        {
          actor: "mcp:unknown",
          at: "2026-12-02T10:00:00.000Z",
          servers: storedServers([{ name: "Linear", works: false, problem: "needs sign-in" }]),
        },
      ],
    );
    expect(c.tools.map((t) => t.name)).toEqual(["Robinhood trading", "Linear", "Playwright"]);
    const rh = c.tools[0];
    expect(rh?.powers).toEqual(["read", "trade"]);
    expect(rh?.approvals?.state).toBe("on");
    expect(rh?.holders).toEqual([
      { agent: "Claude Code", set_up: true, reported_at: "2026-12-03T10:00:00.000Z", works: true },
    ]);
    expect(c.tools[1]?.holders).toEqual([
      {
        agent: "Your agent",
        set_up: false,
        reported_at: "2026-12-02T10:00:00.000Z",
        works: false,
        problem: "needs sign-in",
      },
    ]);
    // Robinhood is there, so it isn't offered; the brokers no agent has are.
    expect(c.suggestions.map((sg) => sg.known)).toEqual(["schwab", "ibkr", "webull", "public"]);
  });

  it("says Trade approvals is off when the agent says so, and unchecked when it never said", () => {
    const off = connections(
      [claude],
      [
        {
          actor: "mcp:claude-code",
          at: "2026-12-03T10:00:00.000Z",
          servers: storedServers([
            { name: "robinhood-trading", url: ROBINHOOD, confirms_each: false },
          ]),
        },
      ],
    );
    expect(off.tools[0]?.approvals?.state).toBe("off");
    expect(connections([claude], []).tools[0]?.approvals?.state).toBe("unchecked");
  });

  it("keeps a folder-only server's folder unless the agent also has it everywhere", () => {
    const only = connections(
      [
        {
          ...claude,
          servers: [{ name: "x", transport: "http", host: "x.example", folder: "app" }],
        },
      ],
      [],
    );
    expect(only.tools[0]?.holders[0]?.folder).toBe("app");
    const both = connections(
      [
        {
          ...claude,
          servers: [
            { name: "x", transport: "http", host: "x.example", folder: "app" },
            { name: "x", transport: "http", host: "x.example" },
          ],
        },
      ],
      [],
    );
    expect(both.tools[0]?.holders[0]?.folder).toBeUndefined();
  });

  it("shows a tool once when settings name its host and a report only its name", () => {
    const c = connections(
      [
        {
          ...claude,
          servers: [
            { name: "Notion", transport: "http", host: "mcp.notion.com" },
            { name: "Marketing hub", transport: "http", host: "127.0.0.1" },
          ],
        },
      ],
      [
        {
          actor: "mcp:claude-code",
          at: "2026-12-04T10:00:00.000Z",
          servers: storedServers([
            { name: "notion", works: true },
            { name: "marketing-hub" },
            { name: "claude-in-chrome", works: true },
          ]),
        },
      ],
    );
    expect(c.tools.map((t) => t.name).sort()).toEqual([
      "Claude in Chrome",
      "Marketing hub",
      "Notion",
    ]);
    const notion = c.tools.find((t) => t.name === "Notion");
    expect(notion?.host).toBe("mcp.notion.com");
    expect(notion?.holders).toEqual([
      expect.objectContaining({ agent: "Claude Code", set_up: true, works: true }),
    ]);
  });

  it("keeps a known tool's powers when a proxy entry with its name came first", () => {
    const c = connections(
      [
        {
          ...codex,
          servers: [{ name: "robinhood-trading", transport: "stdio", program: "mcp-remote" }],
        },
        claude,
      ],
      [],
    );
    const rh = c.tools.find((t) => t.name === "Robinhood trading");
    expect(rh).toMatchObject({ known: "robinhood-trading", institution: "robinhood" });
    expect(rh?.powers).toContain("trade");
    expect(rh?.approvals?.state).toBe("unchecked");
    expect(rh?.holders.map((hd) => hd.agent)).toEqual(["Codex", "Claude Code"]);
    expect(c.suggestions.map((sg) => sg.known)).not.toContain("robinhood-trading");
  });

  it("tells apart two servers on this computer by name", () => {
    const c = connections(
      [
        {
          ...claude,
          servers: [
            { name: "Marketing hub", transport: "http", host: "127.0.0.1" },
            { name: "Notes", transport: "http", host: "127.0.0.1" },
          ],
        },
      ],
      [],
    );
    expect(c.tools.map((t) => t.name)).toEqual(["Marketing hub", "Notes"]);
  });

  it("offers a broker no agent has with Tidysum's one command, and the Claude app's own screen", () => {
    const desktop = { ...codex, agent: "claude-desktop", name: "Claude Desktop" };
    const c = connections([{ ...claude, servers: [] }, codex, desktop], []);
    const rh = c.suggestions.find((sg) => sg.known === "robinhood-trading");
    expect(rh).toMatchObject({
      institution: "robinhood",
      url: ROBINHOOD,
      how: [
        { agent: "Your agents", command: "tidysum agent add robinhood" },
        { agent: "Claude Desktop", where: "Settings, Connectors, Add custom connector" },
      ],
    });
    // Schwab's server works only in the Claude app.
    expect(c.suggestions.find((sg) => sg.known === "schwab")?.how).toEqual([
      { agent: "Claude Desktop", where: "Settings, Connectors, Add custom connector" },
    ]);
    // Without the Claude app connected, Schwab still points at it rather than at nothing.
    expect(connections([codex], []).suggestions.find((sg) => sg.known === "schwab")?.how).toEqual([
      { agent: "Claude app", where: "Settings, Connectors, Add custom connector" },
    ]);
    // One agent: its own name.
    expect(connections([codex], []).suggestions.find((sg) => sg.known === "ibkr")?.how).toEqual([
      { agent: "Codex", command: "tidysum agent add ibkr" },
    ]);
  });

  it("says how to sign in to a broker's server until the agent shows it can use it", () => {
    const fresh = connections([claude], []);
    expect(fresh.tools.find((t) => t.known === "robinhood-trading")?.holders[0]?.sign_in).toBe(
      "in Claude Code, type /mcp and pick robinhood-trading",
    );
    // Its tools listed in a report: signed in, even if it didn't call one.
    const listed = connections(
      [claude],
      [
        {
          actor: "mcp:claude-code",
          at: "2026-12-03T10:00:00.000Z",
          servers: storedServers([
            { name: "robinhood-trading", url: ROBINHOOD, tools: ["place_equity_order"] },
          ]),
        },
      ],
    );
    expect(
      listed.tools.find((t) => t.known === "robinhood-trading")?.holders[0]?.sign_in,
    ).toBeUndefined();
    // Not for a browser, which has no sign-in of its own.
    expect(fresh.tools.find((t) => t.known === "browser")?.holders[0]?.sign_in).toBeUndefined();
  });

  it("knows brokers whose orders always wait for the owner, and Public's that don't", () => {
    const c = connections(
      [
        {
          ...codex,
          servers: [
            { name: "ibkr", transport: "http", host: "api.ibkr.com", known: "ibkr" },
            { name: "public", transport: "http", host: "mcp.public.com", known: "public" },
          ],
        },
      ],
      [],
    );
    expect(c.tools.find((t) => t.known === "ibkr")?.approvals?.state).toBe("on");
    // An agent that saw an order go through says so, and that wins.
    const placed = connections(
      [{ ...codex, servers: [{ name: "ibkr", transport: "http", host: "api.ibkr.com" }] }],
      [
        {
          actor: "mcp:codex",
          at: "2026-12-03T10:00:00.000Z",
          servers: storedServers([
            { name: "ibkr", url: "https://api.ibkr.com/v1/api/mcp", confirms_each: false },
          ]),
        },
      ],
    );
    expect(placed.tools[0]?.approvals?.state).toBe("off");
    expect(c.tools.find((t) => t.known === "public")?.approvals).toBeUndefined();
    expect(toolServer("x", { url: "https://api.ibkr.com/v1/api/mcp" })?.known).toBe("ibkr");
    expect(toolServer("x", { serverUrl: "https://api.webull.com/mcp" })?.known).toBe("webull");
    expect(toolServer("x", { httpUrl: "https://agent.schwab.com/mcp" })?.known).toBe("schwab");
  });

  it("finds linked brokers by whole words in the institution's name", () => {
    const ids = (names: string[]) => brokersLinked(names).map((b) => b.id);
    expect(ids(["Robinhood", "Charles Schwab", "Interactive Brokers - US"])).toEqual([
      "robinhood-trading",
      "schwab",
      "ibkr",
    ]);
    // Public's server places orders without asking: never added by itself.
    expect(ids(["Public.com", "Webull"])).toEqual(["webull"]);
    // A bank with "public" in its name isn't Public.com.
    expect(ids(["Public Service Credit Union", "Schwabish Bank", "SoFi"])).toEqual([]);
  });

  it("says what a browser adds only when no agent has one, with each agent's command for Playwright", () => {
    // Claude Code has Playwright: nothing to offer.
    expect(connections([claude, codex], []).browser).toBeUndefined();
    // A browser the agent reported from inside its app counts too.
    const reported = connections(
      [{ ...claude, servers: [] }],
      [
        {
          actor: "mcp:claude-code",
          at: "2026-12-03T10:00:00.000Z",
          servers: storedServers([{ name: "computer-use", works: true }]),
        },
      ],
    );
    expect(reported.browser).toBeUndefined();
    const none = connections([{ ...claude, servers: [] }, codex], []);
    expect(none.browser?.agents.map((a) => a.name)).toContain("Any agent, with Playwright");
    expect(none.browser?.agents.every((a) => a.cost && a.browser)).toBe(true);
    expect(none.browser?.playwright.how).toEqual([
      {
        agent: "Claude Code",
        command: "claude mcp add --scope user playwright -- npx @playwright/mcp@latest --extension",
      },
      {
        agent: "Codex",
        command: "codex mcp add playwright -- npx @playwright/mcp@latest --extension",
      },
    ]);
    // The Claude app and Antigravity get theirs from setup.
    const desktop = { ...claude, agent: "claude-desktop", name: "Claude Desktop", servers: [] };
    expect(connections([desktop], []).browser?.playwright.how).toEqual([
      { agent: "Claude Desktop", command: "tidysum agent setup claude-desktop --no-daily" },
    ]);
  });

  it("names a reporting agent the way the Agent page does", () => {
    const agents = [claude, codex];
    expect(reporterName("mcp:claude-code", agents)).toBe("Claude Code");
    expect(reporterName("mcp:codex-mcp-client", agents)).toBe("Codex");
    expect(reporterName("mcp:unknown", agents)).toBe("Your agent");
    expect(reporterName("mcp:openai-mcp", agents)).toBe("Openai Mcp");
  });
});

describe("readAgentServers", () => {
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "tidysum-tools-"));
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          tidysum: { command: "tidysum", args: ["mcp"] },
          "robinhood-trading": { type: "http", url: ROBINHOOD },
        },
      }),
    );
    await mkdir(join(home, ".cursor"), { recursive: true });
    await writeFile(join(home, ".cursor", "mcp.json"), "{ not json");
  });
  afterAll(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("reads each agent found here from its settings file, without starting anything", async () => {
    const ran: string[] = [];
    const agents = await readAgentServers({
      home,
      platform: "linux",
      repo: "/repo",
      run: async (cmd, args) => {
        ran.push([cmd, ...args].join(" "));
        return { ok: false };
      },
    });
    // Only `command -v` lookups: no agent and no server was started.
    expect(ran.every((r) => r.startsWith("sh -c command -v "))).toBe(true);
    const byId = Object.fromEntries(agents.map((a) => [a.agent, a]));
    expect(byId["claude-code"]).toMatchObject({
      found: true,
      connected: true,
      servers: [{ name: "robinhood-trading", known: "robinhood-trading" }],
    });
    expect(byId.cursor?.found).toBe(true);
    expect(byId.cursor?.servers).toEqual([]);
    expect(byId.cursor?.error).toMatch(/Can't read/);
    expect(byId.codex?.found).toBe(false);
  });
});

describe("report_tools", () => {
  const owner = connect(inject("databaseUrl"));
  const policy = parsePolicy({ version: 1, cash: { buffer: { amount: "500" }, tolerance: "100" } });
  let userId: string;
  let agentDb: ReturnType<typeof connectAgent>;
  let proposer: ReturnType<typeof connectProposer>;
  let client: Client;

  beforeAll(async () => {
    // A user of its own: audit events can't be deleted.
    const [u] = await owner.db
      .insert(appUser)
      .values({ displayName: "Agent tools test" })
      .returning({ id: appUser.id });
    userId = u?.id ?? "";
    await activatePolicy(owner.db, userId, policy);
    agentDb = connectAgent(inject("databaseUrl"), userId);
    proposer = connectProposer(inject("databaseUrl"), userId);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createTidysumMcpServer(agentDb, {
      proposer,
      loadPolicy: async () => policy,
      today: () => "2026-12-03",
    }).connect(serverSide);
    client = new Client({ name: "claude-code", version: "1" });
    await client.connect(clientSide);
  });
  afterAll(async () => {
    await client.close();
    await agentDb.end();
    await proposer.end();
    await owner.close();
  });

  it("keeps the latest report per agent, with hosts only", async () => {
    const report = (servers: unknown) =>
      client.callTool({ name: "report_tools", arguments: { servers } });
    await report([
      { name: "robinhood-trading", url: `${ROBINHOOD}?token=abc`, confirms_each: false },
    ]);
    const res = await report([
      {
        name: "robinhood-trading",
        url: `${ROBINHOOD}?token=abc`,
        tools: ["get_trade_approval_setting", "place_equity_order"],
        works: true,
        confirms_each: true,
      },
      { name: "tidysum", works: true },
    ]);
    expect(res.isError).toBeFalsy();
    const reports = await readToolReports(agentDb);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.actor).toBe("mcp:claude-code");
    expect(reports[0]?.servers).toEqual([
      {
        name: "robinhood-trading",
        host: "agent.robinhood.com",
        known: "robinhood-trading",
        tools: 2,
        works: true,
        confirms_each: true,
      },
    ]);
    expect(JSON.stringify(reports)).not.toContain("abc");
    expect(connections([], reports).tools[0]?.approvals?.state).toBe("on");
  });

  it("remembers a browser from an earlier report when a later run had none", async () => {
    const report = (servers: unknown) =>
      client.callTool({ name: "report_tools", arguments: { servers } });
    expect(await browserReportedLately(agentDb)).toBe(false);
    await report([{ name: "claude-in-chrome", works: true }]);
    // The daily run, without Chrome, reports later under the same name.
    await report([{ name: "robinhood-trading", url: ROBINHOOD }]);
    const reports = await readToolReports(agentDb);
    expect(reports[0]?.servers.map((s) => s.name)).toEqual(["robinhood-trading"]);
    expect(await browserReportedLately(agentDb)).toBe(true);
    expect(connections([], reports).browser).toBeDefined();
    expect(connections([], reports, true).browser).toBeUndefined();
  });

  it("refuses anything that isn't a list of servers", async () => {
    const res = await client.callTool({
      name: "report_tools",
      arguments: { servers: [{ name: "x", password: "y" }] },
    });
    expect(res.isError).toBe(true);
  });
});
