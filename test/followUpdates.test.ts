import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { connect } from "../src/db/client.js";
import { checkoutCommit, followUpdates } from "../src/mcp/followUpdates.js";
import { ownerUserId } from "./users.js";

const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), 3000);

/** A server as one version of Tidysum runs it: `which` says its version and who's asking. */
function version(name: string, slow: Promise<void> = Promise.resolve()) {
  const server = new McpServer({ name: "tidysum", version: name });
  const closed = vi.fn();
  server.server.onclose = closed;
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  server.registerTool("which", {}, async () =>
    text(`${name} for ${server.server.getClientVersion()?.name}`),
  );
  server.registerTool("slow", {}, async () => {
    await slow;
    return text(name);
  });
  if (name !== "one") server.registerTool("newer", {}, async () => text("yes"));
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  return { server, closed, mine, theirs };
}

async function setup(opts: { slow?: Promise<void>; next?: () => Transport; settleMs?: number }) {
  const disk = { version: "one" as string | null };
  const one = version("one", opts.slow);
  await one.server.connect(one.theirs);
  const started: ReturnType<typeof version>[] = [];
  const next = vi.fn(
    opts.next ??
      (() => {
        const v = version(disk.version ?? "?");
        started.push(v);
        void v.server.connect(v.theirs);
        return v.mine;
      }),
  );
  const [agentSide, ours] = InMemoryTransport.createLinkedPair();
  const end = await followUpdates({
    client: ours,
    server: one.mine,
    next,
    version: async () => disk.version,
    checkMs: 5,
    settleMs: opts.settleMs ?? 20,
    startMs: 200,
    retryMs: 50,
  });
  const client = new Client({ name: "an-agent", version: "1" });
  const changed = vi.fn();
  client.setNotificationHandler(ToolListChangedNotificationSchema, changed);
  await client.connect(agentSide);
  const call = async (name: string) => {
    const r = await client.callTool({ name, arguments: {} });
    return (r.content as { text: string }[])[0]?.text;
  };
  return { disk, one, started, next, end, client, changed, call };
}

const errors = vi.spyOn(console, "error").mockImplementation(() => {});
afterEach(() => errors.mockClear());

describe("tidysum mcp after an update", () => {
  it("moves the open conversation to the new version, and says the tools changed", async () => {
    const s = await setup({});
    expect(await s.call("which")).toBe("one for an-agent");
    s.disk.version = "two";
    await until(() => s.changed.mock.calls.length === 1);
    // The new one knows who's asking, though the agent never opened it.
    expect(await s.call("which")).toBe("two for an-agent");
    expect((await s.client.listTools()).tools.map((t) => t.name)).toContain("newer");
    expect(s.one.closed).toHaveBeenCalled();
    // And again at the next update.
    s.disk.version = "three";
    await until(() => s.changed.mock.calls.length === 2);
    expect(await s.call("which")).toBe("three for an-agent");
    expect(s.next).toHaveBeenCalledTimes(2);
    await s.client.close();
  });

  it("lets a call under way finish on the version that took it", async () => {
    let finish = () => {};
    const slow = new Promise<void>((r) => {
      finish = r;
    });
    const s = await setup({ slow });
    const answer = s.call("slow");
    s.disk.version = "two";
    await until(() => s.started.length === 1);
    await new Promise((r) => setTimeout(r, 40));
    expect(s.changed).not.toHaveBeenCalled();
    finish();
    expect(await answer).toBe("one");
    await until(() => s.changed.mock.calls.length === 1);
    expect(await s.call("slow")).toBe("two");
    await s.client.close();
  });

  it("stays put for a version that went back before it settled, or can't be told", async () => {
    const s = await setup({ settleMs: 60 });
    s.disk.version = "two";
    await new Promise((r) => setTimeout(r, 20));
    s.disk.version = "one";
    await new Promise((r) => setTimeout(r, 80));
    s.disk.version = null;
    await new Promise((r) => setTimeout(r, 80));
    expect(s.next).not.toHaveBeenCalled();
    expect(await s.call("which")).toBe("one for an-agent");
    await s.client.close();
  });

  it("carries on with the old version while the new one won't start, and tries again", async () => {
    let broken = true;
    const s = await setup({
      next: () => {
        if (!broken) {
          const v = version("two");
          void v.server.connect(v.theirs);
          return v.mine;
        }
        const t: Transport = {
          start: async () => t.onclose?.(),
          send: async () => {},
          close: async () => {},
        };
        return t;
      },
    });
    s.disk.version = "two";
    await until(() => s.next.mock.calls.length >= 1 && errors.mock.calls.length >= 1);
    expect(await s.call("which")).toBe("one for an-agent");
    broken = false;
    await until(() => s.changed.mock.calls.length === 1);
    expect(await s.call("which")).toBe("two for an-agent");
    await s.client.close();
  });

  it("answers what's under way before it ends with the agent's app", async () => {
    let finish = () => {};
    const slow = new Promise<void>((r) => {
      finish = r;
    });
    const s = await setup({ slow });
    const answer = s.call("slow");
    await new Promise((r) => setTimeout(r, 10));
    s.end();
    expect(s.one.closed).not.toHaveBeenCalled();
    finish();
    expect(await answer).toBe("one");
    await until(() => s.one.closed.mock.calls.length === 1);
  });
});

describe("the version of a git checkout", () => {
  it("is the commit its branch is on, loose or packed", async () => {
    const repo = await mkdtemp(join(tmpdir(), "tidysum-checkout-"));
    try {
      expect(await checkoutCommit(repo)).toBeNull();
      await mkdir(join(repo, ".git/refs/heads"), { recursive: true });
      await writeFile(join(repo, ".git/HEAD"), "ref: refs/heads/dev\n");
      expect(await checkoutCommit(repo)).toBeNull();
      await writeFile(
        join(repo, ".git/packed-refs"),
        "# pack-refs with: peeled\naaa refs/heads/main\nbbb refs/heads/dev\n",
      );
      expect(await checkoutCommit(repo)).toBe("bbb");
      await writeFile(join(repo, ".git/refs/heads/dev"), "ccc\n");
      expect(await checkoutCommit(repo)).toBe("ccc");
      await writeFile(join(repo, ".git/HEAD"), "ddd\n");
      expect(await checkoutCommit(repo)).toBe("ddd");
    } finally {
      await rm(repo, { recursive: true });
    }
  });
});

it("stays open while an update restarts Postgres under it", async () => {
  const owner = connect(inject("databaseUrl"));
  const client = new Client({ name: "an-agent", version: "1" });
  const closed = vi.fn();
  client.onclose = closed;
  try {
    const name = "test-open-agent";
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", "src/cli.ts", "mcp"],
        env: {
          PATH: process.env.PATH ?? "",
          DATABASE_URL: inject("databaseUrl"),
          TIDYSUM_USER_ID: await ownerUserId(owner.db),
          PGAPPNAME: name,
        },
        stderr: "ignore",
      }),
    );
    const ask = () => client.callTool({ name: "list_accounts", arguments: {} });
    expect((await ask()).isError).toBeFalsy();
    // What its connections are told when Postgres stops.
    const lost = await owner.db.execute(
      sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name = ${name}`,
    );
    expect(lost.rowCount).toBeGreaterThan(0);
    await vi.waitFor(async () => expect((await ask()).isError).toBeFalsy(), 5000);
    expect(closed).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await owner.close();
  }
}, 30_000);
