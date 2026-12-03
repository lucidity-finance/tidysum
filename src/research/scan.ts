import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Product, RunListing } from "./miner.js";

// Starting a fresh investment-miner scan from Tidysum. The miner's own API runs scans (and its
// weekday schedule) in one process that allows one scan per product at a time, so Tidysum asks
// it rather than starting a second copy of the pipeline. Its scoring is untouched; Tidysum only
// says "scan now" and imports the result when the scan finishes.

/** One scan job, as the miner's GET /api/jobs returns it. */
export interface MinerJob {
  job_id: string;
  job_type: string;
  status: string;
  run_id?: string | null;
  run_ids?: string[];
  started_at: string;
  completed_at?: string | null;
  error?: string | null;
  progress?: string;
  progress_pct?: number;
}

export interface MinerApi {
  /** Scans every watchlist of a product. Resolves to the job, or the one already running. */
  startScan(product: Product): Promise<MinerJob>;
  /** Recent jobs, newest first. Jobs live in the miner process, so a restart forgets them. */
  jobs(): Promise<MinerJob[]>;
}

/**
 * AUTH_PASSWORD from the miner's .env, read the way the miner reads it (first `KEY=value` wins,
 * value trimmed, nothing else unquoted); undefined when unset.
 */
export function readMinerPassword(dir: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, ".env"), "utf8");
  } catch {
    return undefined;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    if (line.slice(0, at).trim() === "AUTH_PASSWORD") return line.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

const isActive = (j: MinerJob) => j.status === "pending" || j.status === "running";

/** The miner's HTTP API on loopback, signing in with its password when it has one. */
export function httpMinerApi(
  baseUrl: string,
  password: () => string | undefined,
  fetchImpl: typeof fetch = fetch,
): MinerApi {
  let token: string | undefined;
  const call = async (path: string, init: RequestInit = {}, retry = true): Promise<Response> => {
    const pw = password();
    if (pw && !token) {
      const res = await fetchImpl(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pw }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`investment-miner refused the sign-in (${res.status})`);
      token = ((await res.json()) as { token?: string }).token || undefined;
    }
    const res = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 401 && retry) {
      token = undefined;
      return call(path, init, false);
    }
    return res;
  };
  const jobs = async () => {
    const res = await call("/api/jobs");
    if (!res.ok) throw new Error(`investment-miner jobs: ${res.status}`);
    return (await res.json()) as MinerJob[];
  };
  return {
    jobs,
    startScan: async (product) => {
      const res = await call("/api/scan-all", {
        method: "POST",
        body: JSON.stringify({ product }),
      });
      if (res.status === 409) {
        const running = (await jobs()).find((j) => j.job_type === product && isActive(j));
        if (running) return running;
      }
      if (!res.ok) {
        const detail = ((await res.json().catch(() => null)) as { detail?: string } | null)?.detail;
        throw new Error(`investment-miner wouldn't start a scan: ${detail ?? res.status}`);
      }
      const { job_id } = (await res.json()) as { job_id: string };
      const started = (await jobs()).find((j) => j.job_id === job_id);
      return (
        started ?? {
          job_id,
          job_type: product,
          status: "pending",
          started_at: new Date().toISOString(),
        }
      );
    },
  };
}

export type ScanStatus =
  | {
      state: "running";
      product: string;
      started_at: string;
      /** The miner's own progress line, such as "Scanning watchlist-ai-scaling.yaml (2/2)". */
      progress: string | null;
      pct: number | null;
    }
  | {
      state: "idle";
      /** The last scan the miner remembers, if any. */
      last: {
        product: string;
        status: string;
        completed_at: string | null;
        error: string | null;
      } | null;
    }
  | { state: "unavailable"; reason: string };

function summarize(jobs: MinerJob[]): ScanStatus {
  const running = jobs.find(isActive);
  if (running) {
    return {
      state: "running",
      product: running.job_type,
      started_at: running.started_at,
      progress: running.progress || null,
      pct: typeof running.progress_pct === "number" ? running.progress_pct : null,
    };
  }
  const last = jobs[0];
  return {
    state: "idle",
    last: last
      ? {
          product: last.job_type,
          status: last.status,
          completed_at: last.completed_at ?? null,
          error: last.error ?? null,
        }
      : null,
  };
}

/**
 * Starts scans and watches them: when the miner has no scan left running, Tidysum imports what
 * it produced. Scheduled scans are picked up the same way whenever someone looks at the status,
 * and by `tidysum serve`'s regular import otherwise.
 */
export class ResearchScanner {
  private watching = false;

  constructor(
    private readonly api: MinerApi,
    private readonly importNow: () => Promise<unknown>,
    private readonly pollMs = 15_000,
  ) {}

  /** Scans the institutional watchlists, the lists that rank what big funds hold. */
  async start(product: Product = "institutional"): Promise<ScanStatus> {
    await this.api.startScan(product);
    this.watch();
    return this.status();
  }

  async status(): Promise<ScanStatus> {
    let jobs: MinerJob[];
    try {
      jobs = await this.api.jobs();
    } catch (err) {
      return { state: "unavailable", reason: (err as Error).message };
    }
    const s = summarize(jobs);
    if (s.state === "running") this.watch();
    return s;
  }

  /** Resolves when no scan is running and the import after it is done. */
  async settled(): Promise<void> {
    while (this.watching) await new Promise((r) => setTimeout(r, Math.min(this.pollMs, 1_000)));
  }

  private watch() {
    if (this.watching) return;
    this.watching = true;
    const poll = async () => {
      let busy = true;
      try {
        busy = (await this.api.jobs()).some(isActive);
      } catch {
        // The miner restarting forgets its jobs; try again, then import whatever is there.
        busy = false;
      }
      if (busy) {
        setTimeout(poll, this.pollMs).unref?.();
        return;
      }
      try {
        await this.importNow();
      } catch (err) {
        console.error("research import after a scan failed:", err);
      } finally {
        this.watching = false;
      }
    };
    setTimeout(poll, this.pollMs).unref?.();
  }
}

// Catching up a missed evening scan. The miner's scheduler fires at fixed times (weekdays after
// the US close, UTC) and drops a fire it missed by more than an hour, so a computer that is asleep
// or restarting then goes days without a scan. Tidysum checks every hour and when the computer
// wakes: if the latest weekday slot has passed with no scan started since, it asks the miner for
// the same scans its scheduler would have run. The miner still decides how a scan works.

/** The miner's weekday scan times, from its config.yaml `scheduler:` block. */
export interface MinerSchedule {
  /** Minutes after midnight UTC of each weekday scan (assets, institutional), earliest first. */
  times: number[];
}

/** The miner's defaults: assets at 22:00 and institutional at 22:15 UTC, Monday to Friday. */
export const DEFAULT_MINER_TIMES = [22 * 60, 22 * 60 + 15];

/** How long after a slot the miner's own scheduler may still fire it (its misfire grace), plus a margin. */
export const CATCH_UP_AFTER_MINUTES = 70;

/**
 * The scan times in the miner's config.yaml. Null when its scheduler is off (the owner runs scans
 * by hand) or uses a schedule this doesn't read (another time zone, other days): Tidysum then
 * leaves the timing to the miner. A config with no `scheduler:` block uses the miner's defaults.
 */
export function readMinerSchedule(dir: string): MinerSchedule | null {
  let text: string;
  try {
    text = readFileSync(join(dir, "config.yaml"), "utf8");
  } catch {
    return { times: DEFAULT_MINER_TIMES };
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^scheduler:\s*(#.*)?$/.test(l));
  if (start < 0) return { times: DEFAULT_MINER_TIMES };
  const block: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l)) break;
    block.push(l.replace(/\s+#.*$/, "").trim());
  }
  const value = (key: string) => {
    const line = block.find((l) => l.startsWith(`${key}:`));
    return line
      ?.slice(key.length + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  };
  if (value("enabled") === "false") return null;
  const tz = value("timezone");
  if (tz && tz !== "UTC") return null;
  const times: number[] = [];
  for (const key of ["assets_cron", "institutional_cron"]) {
    const cron = value(key);
    if (cron === undefined) continue;
    const m = /^(\d{1,2}) (\d{1,2}) \* \* mon-fri$/.exec(cron);
    if (!m) return null;
    const minute = Number(m[1]);
    const hour = Number(m[2]);
    if (minute > 59 || hour > 23) return null;
    times.push(hour * 60 + minute);
  }
  return { times: times.length ? times.sort((a, b) => a - b) : DEFAULT_MINER_TIMES };
}

/**
 * The latest weekday slot (the earliest scan time of that day) that ended its grace period by
 * `now`, looking back up to a week.
 */
export function lastSlot(schedule: MinerSchedule, now: Date): Date | null {
  const first = schedule.times[0];
  if (first === undefined) return null;
  for (let back = 0; back <= 7; back++) {
    const day = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back, 0, first),
    );
    const weekday = day.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    if (day.getTime() + CATCH_UP_AFTER_MINUTES * 60_000 <= now.getTime()) return day;
  }
  return null;
}

/** When a run started, from its id ("20261126_222229_shard-solar" is 2026-11-26 22:22:29 UTC). */
export function runStarted(runId: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_/.exec(runId);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return Number.isNaN(t.getTime()) ? null : t;
}

/** Statuses that mean a scan happened (or is happening). A failed or interrupted one is retried. */
const RAN = new Set(["completed", "partial", "running"]);

/** Watchlists that ran in the two weeks before a slot are the ones expected to run again. */
const EXPECTED_DAYS = 14;

/**
 * The slot a catch-up scan should cover, or null when every watchlist that ran in the two weeks
 * before it has a scan since (one that completed, ran partly or is still running, started at or
 * after the slot). With no recent runs at all, the latest slot counts as missed.
 */
export function missedSlot(runs: RunListing[], schedule: MinerSchedule, now: Date): Date | null {
  const slot = lastSlot(schedule, now);
  if (!slot) return null;
  const since = slot.getTime() - EXPECTED_DAYS * 86_400_000;
  const expected = new Set<string>();
  const covered = new Set<string>();
  for (const r of runs) {
    const started = runStarted(r.run_id)?.getTime();
    if (started === undefined || started < since) continue;
    expected.add(r.watchlist);
    if (RAN.has(r.status) && started >= slot.getTime()) covered.add(r.watchlist);
  }
  if (expected.size === 0) return slot;
  return [...expected].every((w) => covered.has(w)) ? null : slot;
}

/**
 * Runs `check` every hour and on waking: starts the scans the miner's schedule missed, at most once
 * per slot (a failed start is tried again on the next check). Resolves to the products started.
 */
export function scanCatchUp(deps: {
  dir: string;
  listRuns: () => Promise<RunListing[]>;
  start: (product: Product) => Promise<unknown>;
  now?: () => Date;
  log?: (line: string) => void;
}) {
  let done: number | undefined;
  let busy = false;
  const log = deps.log ?? ((line: string) => console.log(line));
  return async (): Promise<Product[]> => {
    if (busy) return [];
    busy = true;
    try {
      const schedule = readMinerSchedule(deps.dir);
      if (!schedule) return [];
      const slot = missedSlot(await deps.listRuns(), schedule, deps.now?.() ?? new Date());
      if (!slot || slot.getTime() === done) return [];
      log(`research: no miner scan since ${slot.toISOString()}; starting the missed scans`);
      const started: Product[] = [];
      // The same scans the miner's scheduler runs that evening: the asset list, then the funds.
      for (const product of ["assets", "institutional"] as const) {
        await deps.start(product);
        started.push(product);
      }
      done = slot.getTime();
      return started;
    } catch (err) {
      console.error("research: catching up a missed scan failed:", (err as Error).message);
      return [];
    } finally {
      busy = false;
    }
  };
}
