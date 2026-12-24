import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Installed } from "../agentSetup.js";
import { installedCommit } from "../update.js";

// An agent's app keeps `tidysum mcp` running for as long as it's open, days at a time, while
// Tidysum updates itself underneath (decision 0037). The old code then reads a database the new
// version writes: a setting it doesn't know failed every tool, and until then its answers were the
// old version's (the owner, 2026-12-24). So the server watches the version on disk, and once a new
// one has settled it starts that version's server and hands the conversation over between two
// calls. The agent's app sees one server that never went away, told that its tools may have
// changed. When the new one won't start, the old one carries on and it's tried again later.

/** Set for the server started this way: the one that started it does the watching. */
export const FOLLOWED_ENV = "TIDYSUM_MCP_FOLLOWED";

const CHECK_MS = 15_000;
/** An update brings its migrations and restarts Tidysum right after its files change. */
const SETTLE_MS = 60_000;
const START_MS = 60_000;
const RETRY_MS = 10 * 60_000;

/** The commit a git checkout is on, or null when it can't be told. */
export async function checkoutCommit(repo: string): Promise<string | null> {
  const read = (path: string) =>
    readFile(join(repo, ".git", path), "utf8").then(
      (s) => s.trim(),
      () => "",
    );
  const head = await read("HEAD");
  const ref = /^ref: (.+)$/.exec(head)?.[1];
  if (!ref) return head || null;
  const loose = await read(ref);
  if (loose) return loose;
  const packed = (await read("packed-refs")).split("\n").find((l) => l.endsWith(` ${ref}`));
  return packed?.split(" ")[0] ?? null;
}

/** How to tell which version is on disk, and how to start its server. */
export function versionOnDisk(installed: Installed | undefined, repo: string) {
  const env = Object.fromEntries(
    Object.entries({ ...process.env, [FOLLOWED_ENV]: "1" }).filter(
      (e): e is [string, string] => e[1] !== undefined,
    ),
  );
  return installed
    ? {
        version: () => installedCommit(installed.home),
        // The launcher runs whatever version `app/current` is.
        next: () => new StdioClientTransport({ command: installed.launcher, args: ["mcp"], env }),
      }
    : {
        version: () => checkoutCommit(repo),
        next: () =>
          new StdioClientTransport({
            command: process.execPath,
            args: [
              "--env-file-if-exists=.env",
              "--import",
              pathToFileURL(join(repo, "node_modules/tsx/dist/loader.mjs")).href,
              "src/cli.ts",
              "mcp",
            ],
            cwd: repo,
            env,
          }),
      };
}

export interface FollowOptions {
  /** The agent's side. */
  client: Transport;
  /** The server running now, already connected at its own end. */
  server: Transport;
  /** The server of the version on disk, not started yet. */
  next: () => Transport;
  version: () => Promise<string | null>;
  checkMs?: number;
  settleMs?: number;
  startMs?: number;
  retryMs?: number;
}

type Id = string | number;
const requestId = (m: JSONRPCMessage): Id | null =>
  "method" in m && "id" in m && m.id !== undefined ? m.id : null;
const answerId = (m: JSONRPCMessage): Id | null =>
  !("method" in m) && "id" in m && m.id !== undefined ? m.id : null;

/**
 * Passes messages between the agent and the server, moving to the new version's server once it
 * has been on disk for a while and nothing is being answered. Returns how to end it: what is being
 * answered still is.
 */
export async function followUpdates(o: FollowOptions): Promise<() => void> {
  const complain = (err: unknown) =>
    console.error("tidysum mcp:", err instanceof Error ? err.message : err);
  let server = o.server;
  let running = await o.version();
  /** The agent's own opening message, said again to a new server. */
  let hello: JSONRPCMessage | null = null;
  const unanswered = new Set<Id>();
  let ready: { transport: Transport; version: string } | null = null;
  let seen: { version: string; at: number } | null = null;
  let notBefore = 0;
  let busy = false;
  let ending = false;
  let ended = false;
  let starts = 0;

  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    void ready?.transport.close().catch(complain);
    void server.close().catch(complain);
    void o.client.close().catch(complain);
  };
  const settle = () => {
    if (unanswered.size) return;
    if (ending) return end();
    if (ready) switchOver();
  };
  const listen = (t: Transport) => {
    t.onmessage = (m) => {
      const id = answerId(m);
      o.client
        .send(m)
        .catch(complain)
        .finally(() => {
          if (id !== null && unanswered.delete(id)) settle();
        });
    };
    t.onerror = complain;
    // Gone by itself: so is this one, and the agent's app starts it again as it always did.
    t.onclose = end;
  };
  const drop = (t: Transport) => {
    t.onmessage = () => {};
    t.onclose = () => {};
    void t.close().catch(complain);
  };
  const switchOver = () => {
    if (!ready) return;
    const old = server;
    server = ready.transport;
    running = ready.version;
    ready = null;
    listen(server);
    drop(old);
    void o.client
      .send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
      .catch(complain);
  };

  /** Starts the version on disk and introduces the agent to it. */
  const start = async (version: string, opening: JSONRPCMessage) => {
    const t = o.next();
    const id = `tidysum-update-${++starts}`;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("it didn't answer")), o.startMs ?? START_MS);
        t.onclose = () => reject(new Error("it stopped"));
        t.onerror = complain;
        t.onmessage = (m) => {
          if (answerId(m) !== id) return;
          if ("error" in m) reject(new Error(m.error.message));
          else resolve();
        };
        t.start()
          .then(() => t.send({ ...opening, id } as JSONRPCMessage))
          .catch(reject);
      });
      await t.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    } catch (err) {
      drop(t);
      throw err;
    } finally {
      clearTimeout(timeout);
    }
    if (ended) return drop(t);
    // Stopped again before it took over.
    t.onclose = () => {
      if (ready?.transport !== t) return;
      ready = null;
      notBefore = Date.now() + (o.retryMs ?? RETRY_MS);
    };
    ready = { transport: t, version };
    settle();
  };

  const look = async () => {
    if (busy || ready || ending || !hello) return;
    busy = true;
    try {
      const version = await o.version();
      if (version === null) return;
      if (version === running) {
        seen = null;
        return;
      }
      if (seen?.version !== version) seen = { version, at: Date.now() };
      if (Date.now() < Math.max(seen.at + (o.settleMs ?? SETTLE_MS), notBefore)) return;
      await start(version, hello);
    } catch (err) {
      notBefore = Date.now() + (o.retryMs ?? RETRY_MS);
      complain(`couldn't start the updated Tidysum yet, carrying on with this one: ${err}`);
    } finally {
      busy = false;
    }
  };
  // Nothing to follow when the version can't be told.
  const timer =
    running === null ? undefined : setInterval(() => void look(), o.checkMs ?? CHECK_MS);
  timer?.unref();

  listen(server);
  o.client.onerror = complain;
  o.client.onclose = end;
  o.client.onmessage = (m) => {
    const id = requestId(m);
    if (id !== null) unanswered.add(id);
    if ("method" in m && m.method === "initialize") hello = m;
    if ("method" in m && m.method === "notifications/cancelled") {
      // A cancelled call gets no answer.
      const gone = (m.params as { requestId?: Id } | undefined)?.requestId;
      if (gone !== undefined) unanswered.delete(gone);
    }
    server.send(m).then(settle, complain);
  };
  await server.start();
  await o.client.start();
  return () => {
    ending = true;
    settle();
  };
}
