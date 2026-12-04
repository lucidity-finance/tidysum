import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { postWake, type WakeHook } from "../src/actions/schedule.js";
import { checkWakeUrl, runAgentWake, withEnvValues } from "../src/agentWake.js";
import { agentWake, liveEnv } from "../src/config.js";

describe("the wake address", () => {
  it("is read from the environment, token optional", () => {
    expect(agentWake({})).toBeUndefined();
    expect(agentWake({ TIDYSUM_AGENT_WAKE_URL: "  " })).toBeUndefined();
    expect(agentWake({ TIDYSUM_AGENT_WAKE_URL: "https://a.test/x" })).toEqual({
      url: "https://a.test/x",
    });
    expect(
      agentWake({ TIDYSUM_AGENT_WAKE_URL: "https://a.test/x", TIDYSUM_AGENT_WAKE_TOKEN: " t " }),
    ).toEqual({ url: "https://a.test/x", token: "t" });
  });

  it("takes https, and http only to this computer, with no secret in it", () => {
    expect(checkWakeUrl("https://api.example.test/v1/fire")).toBe(
      "https://api.example.test/v1/fire",
    );
    expect(checkWakeUrl("http://127.0.0.1:9000/wake")).toBe("http://127.0.0.1:9000/wake");
    expect(() => checkWakeUrl("http://example.test/wake")).toThrow(/https/);
    expect(() => checkWakeUrl("example.test")).toThrow(/isn't an address/);
    expect(() => checkWakeUrl("https://example.test/a'b")).toThrow(/quotes/);
    // One typed into .env by hand that Tidysum won't use counts as none.
    expect(agentWake({ TIDYSUM_AGENT_WAKE_URL: "http://example.test/x" })).toBeUndefined();
    expect(() => checkWakeUrl("https://user:pw@example.test/")).toThrow(/token/);
  });

  it("sets .env lines in place, or adds them, and keeps an empty one for off", () => {
    const text = "A=1\nTIDYSUM_AGENT_WAKE_URL='https://old.test'\n";
    expect(withEnvValues(text, { TIDYSUM_AGENT_WAKE_URL: "https://new.test", B: "2" }, "why")).toBe(
      "A=1\nTIDYSUM_AGENT_WAKE_URL='https://new.test'\n# why\nB='2'\n",
    );
    expect(withEnvValues("A=1", { TIDYSUM_AGENT_WAKE_URL: "" }, "off")).toBe(
      "A=1\n# off\nTIDYSUM_AGENT_WAKE_URL=\n",
    );
  });
});

describe("tidysum agent wake", () => {
  let dir: string;
  let file: string;
  const lines: string[] = [];
  const log = (l: string) => void lines.push(l);
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tidysum-wake-"));
    file = join(dir, ".env");
    lines.length = 0;
    await writeFile(file, "TIDYSUM_AGENT_COMMAND=off\n");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("saves the address and the token it asks for, which a running serve picks up", async () => {
    await runAgentWake(["https://api.example.test/fire/abc"], {
      file,
      askToken: async () => "tok-123\n",
      log,
    });
    expect(agentWake(liveEnv(file, {}))).toEqual({
      url: "https://api.example.test/fire/abc",
      token: "tok-123",
    });
    // What it prints shows where, never the token or the path.
    expect(lines.join("\n")).toMatch(/https:\/\/api\.example\.test /);
    expect(lines.join("\n")).not.toMatch(/tok-123|fire\/abc/);

    lines.length = 0;
    await runAgentWake([], { file, askToken: async () => "", log });
    expect(lines[0]).toMatch(/wakes your agent at https:\/\/api\.example\.test .*with a token/);

    const sent: unknown[] = [];
    const hook: WakeHook = async (wake, body) => {
      sent.push({ wake, body });
      return 201;
    };
    lines.length = 0;
    await runAgentWake(["test"], { file, askToken: async () => "", hook, log });
    expect(sent).toMatchObject([
      {
        wake: { url: "https://api.example.test/fire/abc", token: "tok-123" },
        body: { action_ids: [] },
      },
    ]);
    expect(lines[0]).toMatch(/answered 201: it works/);

    await runAgentWake(["off"], { file, askToken: async () => "", log });
    // Off overrides what serve read when it started.
    expect(
      agentWake(liveEnv(file, { TIDYSUM_AGENT_WAKE_URL: "https://api.example.test/fire/abc" })),
    ).toBeUndefined();
    expect(await readFile(file, "utf8")).toContain("TIDYSUM_AGENT_COMMAND=off\n");
  });

  it("refuses a token with spaces or quotes, and an address that isn't https", async () => {
    await expect(
      runAgentWake(["https://a.test/x"], { file, askToken: async () => "a b", log }),
    ).rejects.toThrow(/spaces, quotes/);
    await expect(
      runAgentWake(["https://a.test/x"], { file, askToken: async () => "abc\u001b[A", log }),
    ).rejects.toThrow(/stray characters/);
    await expect(
      runAgentWake(["http://a.test/x"], { file, askToken: async () => "", log }),
    ).rejects.toThrow(/https/);
    expect(await readFile(file, "utf8")).toBe("TIDYSUM_AGENT_COMMAND=off\n");
  });
});

describe("the wake request", () => {
  it("is what a Claude Code scheduled task's API trigger takes", async () => {
    const got: { method?: string; headers: IncomingHttpHeaders; body: string }[] = [];
    let answer = 200;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        got.push({ method: req.method, headers: req.headers, body });
        res.writeHead(answer).end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fire`;
    try {
      const body = { text: "hello", reason: "approved" as const, action_ids: ["a1"] };
      expect(await postWake({ url, token: "tok" }, body)).toBe(200);
      expect(got[0]?.method).toBe("POST");
      expect(got[0]?.headers).toMatchObject({
        authorization: "Bearer tok",
        "anthropic-version": "2026-10-21",
        "content-type": "application/json",
      });
      expect(JSON.parse(got[0]?.body ?? "")).toEqual(body);
      answer = 401;
      expect(await postWake({ url }, body)).toBe(401);
      expect(got[1]?.headers.authorization).toBeUndefined();
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
