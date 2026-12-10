import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { finishCheckIn, startCheckIn } from "../src/actions/checkIn.js";
import { localDay } from "../src/actions/schedule.js";
import { connect } from "../src/db/client.js";
import { appUser } from "../src/db/schema.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import {
  agentAtWork,
  decide,
  heldWhileUpdating,
  latestRelease,
  readLastUpdate,
  Updater,
  updateEnv,
} from "../src/update.js";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

describe("whether an install updates", () => {
  const base = { off: false, installed: OLD, latest: NEW, failed: new Set<string>() };

  it("updates to a new release by default", () => {
    expect(decide(base)).toBe("update");
  });

  it("does nothing when it's off, current, offline or a local copy", () => {
    expect(decide({ ...base, off: true })).toBe("off");
    expect(decide({ ...base, latest: OLD })).toBe("current");
    expect(decide({ ...base, latest: null })).toBe("current");
    expect(decide({ ...base, installed: null })).toBe("not_installed");
    expect(decide({ ...base, installed: "local-20261210120000" })).toBe("local_copy");
  });

  it("skips a release that went back here before, but not the one after it", () => {
    expect(decide({ ...base, failed: new Set([NEW]) })).toBe("went_back");
    expect(decide({ ...base, latest: "c".repeat(40), failed: new Set([NEW]) })).toBe("update");
  });

  it("reads the newest release from GitHub, and nothing from an error or odd answer", async () => {
    const answer = (status: number, body: string) => async () => new Response(body, { status });
    expect(await latestRelease(answer(200, `${NEW}\n`) as typeof fetch)).toBe(NEW);
    expect(await latestRelease(answer(403, "rate limited") as typeof fetch)).toBeNull();
    expect(await latestRelease(answer(200, "<html>") as typeof fetch)).toBeNull();
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    expect(await latestRelease(offline)).toBeNull();
  });
});

/** A finished child process, as spawn would give one. */
function exited(code: number): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  setImmediate(() => child.emit("exit", code));
  return child;
}

async function install(commit: string) {
  const home = await mkdtemp(join(tmpdir(), "tidysum-update-"));
  await mkdir(join(home, "app", "current"), { recursive: true });
  await writeFile(join(home, "app", "current", ".commit"), `${commit}\n`);
  return home;
}

describe("serve's updater", () => {
  const homes: string[] = [];
  afterAll(async () => {
    for (const h of homes) await rm(h, { recursive: true, force: true });
  });

  async function updater(opts: {
    commit?: string;
    env?: NodeJS.ProcessEnv;
    atWork?: boolean[];
    prepare?: number;
  }) {
    const home = await install(opts.commit ?? OLD);
    homes.push(home);
    const calls: string[][] = [];
    const busy = [...(opts.atWork ?? [false])];
    let clock = 0;
    const u: Updater = new Updater({
      home,
      env: () => opts.env ?? {},
      latest: async () => NEW,
      atWork: async () => busy.shift() ?? false,
      spawn: (args, _log, env) => {
        expect(env).toEqual({ TIDYSUM_REF: NEW });
        calls.push(args);
        // While it switches, Tidysum's own agent runs wait.
        if (!args.includes("--prepare")) expect(u.holding()).toBe(true);
        return exited(args.includes("--prepare") ? (opts.prepare ?? 0) : 1);
      },
      log: () => {},
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    return { u, home, calls };
  }

  it("gets a new release ready, then switches to it", async () => {
    const { u, calls } = await updater({});
    expect(await u.check()).toBe("switching");
    expect(calls).toEqual([
      ["upgrade", "--auto", "--prepare"],
      ["upgrade", "--auto"],
    ]);
    // The switch ended without restarting Tidysum: runs aren't held any longer.
    expect(u.holding()).toBe(false);
  });

  it("waits for the owner's agent to finish before switching", async () => {
    const { u, calls } = await updater({ atWork: [true, true, false, false] });
    expect(await u.check()).toBe("switching");
    expect(calls).toHaveLength(2);
  });

  it("checks again under the hold, so a run that just started isn't cut off", async () => {
    // Idle, then busy once runs are held (one started in between), then idle twice.
    const { u, calls } = await updater({ atWork: [false, true, false, false] });
    expect(await u.check()).toBe("switching");
    expect(calls).toHaveLength(2);
  });

  it("leaves it for the next check when the agent works for hours", async () => {
    const { u, calls } = await updater({ atWork: Array(500).fill(true) });
    expect(await u.check()).toBe("busy");
    expect(calls).toEqual([["upgrade", "--auto", "--prepare"]]);
    expect(u.holding()).toBe(false);
  });

  it("doesn't switch when getting it ready failed", async () => {
    const { u, calls } = await updater({ prepare: 1 });
    expect(await u.check()).toBe("preparing_failed");
    expect(calls).toHaveLength(1);
  });

  it("does nothing when turned off, or for a local copy", async () => {
    const off = await updater({ env: { TIDYSUM_AUTO_UPDATE: "Off" } });
    expect(await off.u.check()).toBe("off");
    const local = await updater({ commit: "local-20261210120000" });
    expect(await local.u.check()).toBe("local_copy");
    expect([...off.calls, ...local.calls]).toEqual([]);
  });

  it("skips a release that went back, and says what the last update did", async () => {
    const { u, home, calls } = await updater({});
    await mkdir(join(home, "update"), { recursive: true });
    await writeFile(join(home, "update", "failed"), `${NEW}\n`);
    await writeFile(
      join(home, "update", "status"),
      `result=went_back\ncommit=${NEW}\nfrom=${OLD}\nat=2026-12-10T12:00:00Z\ndetail=the new version didn't start\n`,
    );
    expect(await u.check()).toBe("went_back");
    expect(calls).toEqual([]);
    expect(await readLastUpdate(home)).toEqual({
      result: "went_back",
      commit: NEW,
      from: OLD,
      at: "2026-12-10T12:00:00Z",
      detail: "the new version didn't start",
    });
  });

  it("gives the update a fresh environment: .env as it is now, not as serve read it", async () => {
    const home = await install(OLD);
    homes.push(home);
    await writeFile(join(home, ".env"), "PORT=8081\nHOST=127.0.0.1\nDATABASE_URL=\n");
    const env = updateEnv(
      { PATH: "/usr/bin", PORT: "8080", HOST: "127.0.0.1", DATABASE_URL: "postgres://x" },
      home,
    );
    expect(env).toEqual({ PATH: "/usr/bin", TIDYSUM_HOME: home });
  });

  it("holds the agent runner's busy while it holds", () => {
    let hold = false;
    let woke = 0;
    const runner = heldWhileUpdating(
      { busy: () => false, wake: () => async () => void woke++ },
      () => hold,
    );
    expect(runner.busy()).toBe(false);
    hold = true;
    expect(runner.busy()).toBe(true);
    void runner.wake("true")([]);
    expect(woke).toBe(1);
  });
});

describe("whether the owner's agent is at work", () => {
  const owner = connect(inject("databaseUrl"));
  let db: ReturnType<typeof connectAgent>;
  let prop: ReturnType<typeof connectProposer>;

  beforeAll(async () => {
    const [u] = await owner.db
      .insert(appUser)
      .values({ displayName: "Update test" })
      .returning({ id: appUser.id });
    if (!u) throw new Error("no user");
    db = connectAgent(inject("databaseUrl"), u.id);
    prop = connectProposer(inject("databaseUrl"), u.id);
  });
  afterAll(async () => {
    await db.end();
    await prop.end();
    await owner.close();
  });

  it("counts an open check-in and recent tool calls, not a finished one hours ago", async () => {
    const at = new Date("2026-12-10T15:00:00Z");
    const hours = (h: number) => new Date(at.getTime() + h * 3_600_000);
    expect(await agentAtWork(db, at)).toBe(false);
    await startCheckIn(db, prop, "mcp:test-agent", localDay(at), at);
    // Open, and its own call just now.
    expect(await agentAtWork(db, hours(0.1))).toBe(true);
    // Still open an hour on, with no calls since.
    expect(await agentAtWork(db, hours(1))).toBe(true);
    await finishCheckIn(db, prop, { summary: "Done." }, "mcp:test-agent", hours(1));
    // Just finished: its last call was a moment ago.
    expect(await agentAtWork(db, hours(1.05))).toBe(true);
    expect(await agentAtWork(db, hours(1.5))).toBe(false);
  });
});
