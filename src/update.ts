import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { Runner } from "./actions/schedule.js";
import type { AgentDb } from "./mcp/agentDb.js";

// Automatic updates for an installed Tidysum (decision 0037). An install made with install.sh
// keeps itself on the newest release, the way an app from an app store does: `serve` looks for a
// new commit on `main` every hour, gets it ready next to the running version, waits until the
// owner's agent isn't at work, then switches to it with the newest install.sh (`tidysum upgrade
// --auto`). That run saves a copy of the database before any update that brings migrations,
// checks the new version answers, and goes back to the old version and the copy if it doesn't.
//
// On by default; TIDYSUM_AUTO_UPDATE=off in ~/.tidysum/.env (or `tidysum auto-update off`) stops
// it. Only an install updates itself: a git checkout (the owner's Mac runs one, with its own
// deploys) and an install made from a local copy (TIDYSUM_SOURCE) never do.

export const REPO = "lucidity-finance/tidysum";
/** The branch installs follow: releases. */
export const RELEASE_BRANCH = "main";
/** How often serve looks for a release, and how long it waits after starting before the first look. */
export const CHECK_EVERY_MS = 60 * 60_000;
export const FIRST_CHECK_MS = 10 * 60_000;
/** An agent that called a tool this recently may still be working: the switch waits for it. */
const RECENT_AGENT_MS = 10 * 60_000;
/** A check-in the agent opened itself counts as running for this long without finish_check_in. */
const OPEN_CHECK_IN_HOURS = 3;
/** How long a ready update waits for the agent to finish before trying again at the next check. */
const WAIT_FOR_AGENT_MS = 2 * 3_600_000;
const WAIT_STEP_MS = 60_000;

export const isAutoUpdateOff = (env: NodeJS.ProcessEnv) =>
  env.TIDYSUM_AUTO_UPDATE?.trim().toLowerCase() === "off";

/** What the last update did, from ~/.tidysum/update/status (written by install.sh). */
export interface LastUpdate {
  result: string;
  commit?: string;
  from?: string;
  at?: string;
  detail?: string;
}

export async function readLastUpdate(home: string): Promise<LastUpdate | null> {
  const text = await readFile(join(home, "update", "status"), "utf8").catch(() => "");
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out.result ? (out as unknown as LastUpdate) : null;
}

/** The commit this install runs (app/current/.commit), or null outside an install. */
export async function installedCommit(home: string): Promise<string | null> {
  const commit = (await readFile(join(home, "app", "current", ".commit"), "utf8").catch(() => ""))
    .trim()
    .toLowerCase();
  return commit || null;
}

/** Commits whose update went back (install.sh lists them); automatic updates skip them. */
export async function failedCommits(home: string): Promise<Set<string>> {
  const text = await readFile(join(home, "update", "failed"), "utf8").catch(() => "");
  return new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

/** Whether an update runs now: install.sh holds update/lock (one older than six hours is stale). */
export async function updateRunning(home: string, now = Date.now()): Promise<boolean> {
  const file = join(home, "update", "lock", "pid");
  const pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
  if (!pid) return false;
  const taken = (await stat(file).catch(() => null))?.mtimeMs ?? 0;
  if (now - taken > 6 * 3_600_000) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const SHA = /^[0-9a-f]{40}$/;

/** The newest commit on the release branch, or null when GitHub can't be reached. */
export async function latestRelease(
  fetchFn: typeof fetch = fetch,
  branch = RELEASE_BRANCH,
): Promise<string | null> {
  try {
    const res = await fetchFn(`https://api.github.com/repos/${REPO}/commits/${branch}`, {
      headers: { Accept: "application/vnd.github.sha", "User-Agent": "tidysum-update" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const sha = (await res.text()).trim().toLowerCase();
    return SHA.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export type Decision = "off" | "not_installed" | "local_copy" | "current" | "went_back" | "update";

/** Whether to update from `installed` to `latest`; pure, for the checks below and the tests. */
export function decide(input: {
  off: boolean;
  installed: string | null;
  latest: string | null;
  failed: Set<string>;
}): Decision {
  if (input.off) return "off";
  if (!input.installed) return "not_installed";
  // An install from a local copy (TIDYSUM_SOURCE: a checkout, CI) has no release to follow.
  if (!SHA.test(input.installed)) return "local_copy";
  if (!input.latest || input.latest === input.installed) return "current";
  if (input.failed.has(input.latest)) return "went_back";
  return "update";
}

/**
 * Whether the owner's agent may be in the middle of something: a check-in it opened itself and
 * hasn't finished, or any tool call in the last few minutes (an agent working from a chat). A run
 * Tidysum started itself is the runner's `busy`, which the caller adds.
 */
export async function agentAtWork(db: AgentDb, now = new Date()): Promise<boolean> {
  const { rows } = await db.query<{ at_work: boolean }>(
    `select exists (
        select 1 from audit_event
         where actor like 'mcp:%' and at > $1::timestamptz - make_interval(secs => $2))
     or exists (
        select 1 from audit_event s
         where s.event = 'agent.woken' and s.data->>'by' = 'agent'
           and s.at > $1::timestamptz - make_interval(hours => $3)
           and not exists (
             select 1 from audit_event e
              where e.event = 'agent.run_ended' and e.actor = s.actor and e.id > s.id)
     ) as at_work`,
    [now, RECENT_AGENT_MS / 1000, OPEN_CHECK_IN_HOURS],
  );
  return rows[0]?.at_work === true;
}

export type Spawn = (args: string[], logFile: string, env: Record<string, string>) => ChildProcess;

/** `tidysum <args>` in its own session, writing to the update log, so it outlives serve's restart. */
export const spawnLauncher =
  (launcher: string, home: string): Spawn =>
  (args, logFile, extra) => {
    mkdirSync(join(home, "logs"), { recursive: true });
    const out = openSync(logFile, "a");
    const child = spawn(launcher, args, {
      cwd: home,
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...updateEnv(process.env, home), ...extra },
    });
    closeSync(out);
    return child;
  };

/**
 * serve's environment without what it read from .env when it started (an old PORT, say), nor the
 * DATABASE_URL it set to its own Postgres, which the update stops: each of the update's commands
 * reads .env afresh, as a fresh start would.
 */
export function updateEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  let fromFile: string[] = [];
  try {
    fromFile = Object.keys(parseEnv(readFileSync(join(home, ".env"), "utf8")));
  } catch {}
  const out: NodeJS.ProcessEnv = { ...env, TIDYSUM_HOME: home };
  for (const key of [...fromFile, "DATABASE_URL"]) delete out[key];
  return out;
}

export interface UpdaterDeps {
  home: string;
  /** The .env settings as they are now (liveEnv), so `tidysum auto-update off` needs no restart. */
  env: () => NodeJS.ProcessEnv;
  /** Whether the owner's agent is at work: a run Tidysum started, a check-in, recent tool calls. */
  atWork: () => Promise<boolean>;
  latest?: () => Promise<string | null>;
  spawn: Spawn;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type CheckResult = Decision | "busy" | "preparing_failed" | "switching" | "updating";

/**
 * serve's updater: `check` once an hour. While it switches versions it holds the owner's agent
 * runs (`holding`), so Tidysum doesn't start one that the restart would cut off.
 */
export class Updater {
  private going = false;
  private hold = false;

  constructor(private readonly deps: UpdaterDeps) {}

  /** True while an update is about to restart Tidysum (or another update runs). */
  holding(): boolean {
    return this.hold;
  }

  private get log() {
    return this.deps.log ?? ((line: string) => console.log(line));
  }

  private logFile() {
    return join(this.deps.home, "logs", "update.log");
  }

  /** `tidysum <args>` for exactly `commit`, the release this check found. */
  private run(args: string[], commit: string): Promise<number | null> {
    return new Promise((resolve) => {
      const child = this.deps.spawn(args, this.logFile(), { TIDYSUM_REF: commit });
      child.once("error", () => resolve(null));
      child.once("exit", (code) => resolve(code));
    });
  }

  async check(): Promise<CheckResult> {
    if (this.going) return "updating";
    const { home } = this.deps;
    const installed = await installedCommit(home);
    const off = isAutoUpdateOff(this.deps.env());
    // Only ask GitHub when the answer can matter.
    const quick = decide({ off, installed, latest: null, failed: new Set() });
    if (quick !== "current") return quick;
    const latest = await (this.deps.latest ?? (() => latestRelease()))();
    const d = decide({ off, installed, latest, failed: await failedCommits(home) });
    if (d !== "update" || !latest) return d;
    if (await updateRunning(home)) return "updating";
    this.going = true;
    try {
      return await this.update(latest);
    } finally {
      this.going = false;
    }
  }

  private async update(latest: string): Promise<CheckResult> {
    const short = latest.slice(0, 12);
    const sleep = this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const now = this.deps.now ?? Date.now;
    this.log(`update: Tidysum ${short} is out; getting it ready (log: ${this.logFile()})`);
    // Downloads and installs it next to the running version; nothing changes for the owner yet.
    const prepared = await this.run(["upgrade", "--auto", "--prepare"], latest).catch(() => null);
    if (prepared !== 0) {
      this.log(`update: getting ${short} ready failed; trying again in an hour`);
      return "preparing_failed";
    }
    try {
      // Then a moment the agent isn't working: hold new runs, and check again under the hold.
      const deadline = now() + WAIT_FOR_AGENT_MS;
      for (;;) {
        if (!(await this.deps.atWork())) {
          this.hold = true;
          if (!(await this.deps.atWork())) break;
          this.hold = false;
        }
        if (now() >= deadline) {
          this.log("update: your agent is still at work; trying again in an hour");
          return "busy";
        }
        await sleep(WAIT_STEP_MS);
      }
      this.log(`update: switching to ${short}; Tidysum restarts in a moment`);
      // This run restarts serve: it keeps going in its own session, and saves, checks and goes
      // back without us. If it ends while serve still runs, the update didn't happen.
      const code = await this.run(["upgrade", "--auto"], latest).catch(() => null);
      this.log(
        code === 0
          ? "update: nothing to switch to after all"
          : `update: switching to ${short} didn't work (${this.logFile()})`,
      );
      return "switching";
    } finally {
      this.hold = false;
    }
  }
}

/**
 * The agent runner, with `busy` also true while an update is about to restart Tidysum: the hourly
 * check and "wake it now" then leave the run for after the update.
 */
export function heldWhileUpdating(runner: Runner, holding: () => boolean): Runner {
  return {
    busy: () => runner.busy() || holding(),
    wake: (command, note) => runner.wake(command, note),
  };
}
