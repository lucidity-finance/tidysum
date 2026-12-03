import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MINER_TIMES,
  httpMinerApi,
  lastSlot,
  type MinerApi,
  type MinerJob,
  missedSlot,
  ResearchScanner,
  readMinerPassword,
  readMinerSchedule,
  runStarted,
  scanCatchUp,
} from "../src/research/scan.js";

describe("investment-miner scans", () => {
  it("reads the miner's password the way the miner does", async () => {
    const dir = await mkdtemp(join(tmpdir(), "miner-"));
    expect(readMinerPassword(dir)).toBeUndefined();
    await writeFile(join(dir, ".env"), "# AUTH_PASSWORD=old\nOTHER=1\n AUTH_PASSWORD = s3cret \n");
    expect(readMinerPassword(dir)).toBe("s3cret");
    await writeFile(join(dir, ".env"), "AUTH_PASSWORD=\n");
    expect(readMinerPassword(dir)).toBeUndefined();
  });

  it("signs in, starts a scan of every watchlist, and signs in again when the token expires", async () => {
    const calls: { path: string; auth: string | null; body: string | null }[] = [];
    let logins = 0;
    let expireOnce = true;
    const jobs: MinerJob[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      calls.push({
        path: url.pathname,
        auth: headers.get("authorization"),
        body: (init?.body as string) ?? null,
      });
      const json = (v: unknown, status = 200) =>
        new Response(JSON.stringify(v), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (url.pathname === "/api/auth/login") {
        logins++;
        return JSON.parse(String(init?.body)).password === "pw"
          ? json({ token: `t${logins}` })
          : json({ detail: "Invalid password" }, 401);
      }
      if (headers.get("authorization") === "Bearer t1" && expireOnce) {
        expireOnce = false;
        return json({ detail: "Token expired" }, 401);
      }
      if (url.pathname === "/api/scan-all") {
        if (jobs.some((j) => j.status === "running")) {
          return json({ detail: "A institutional scan is already running" }, 409);
        }
        jobs.unshift({
          job_id: "j1",
          job_type: "institutional",
          status: "running",
          started_at: "2026-11-12T18:00:00Z",
          progress: "Scanning watchlist-institutional.yaml (1/2)",
          progress_pct: 10,
        });
        return json({ job_id: "j1", status: "pending" }, 202);
      }
      if (url.pathname === "/api/jobs") return json(jobs);
      return json({ detail: "not found" }, 404);
    }) as typeof fetch;

    const api = httpMinerApi("http://127.0.0.1:8000", () => "pw", fake);
    const job = await api.startScan("institutional");
    expect(job).toMatchObject({ job_id: "j1", status: "running" });
    expect(logins).toBe(2);
    expect(calls.find((c) => c.path === "/api/scan-all")?.body).toBe(
      JSON.stringify({ product: "institutional" }),
    );
    // A second press while it runs returns the running scan instead of an error.
    expect(await api.startScan("institutional")).toMatchObject({ job_id: "j1" });

    const refused = httpMinerApi("http://127.0.0.1:8000", () => "wrong", fake);
    await expect(refused.jobs()).rejects.toThrow(/refused the sign-in/);
  });

  it("reports progress and imports once the scan is done", async () => {
    const jobs: MinerJob[] = [];
    const api: MinerApi = {
      jobs: async () => jobs,
      startScan: async (product) => {
        const j: MinerJob = {
          job_id: "j1",
          job_type: product,
          status: "running",
          started_at: "2026-11-12T18:00:00Z",
          progress: "Scanning watchlist-ai-scaling.yaml (2/2)",
          progress_pct: 60,
        };
        jobs.unshift(j);
        return j;
      },
    };
    let imports = 0;
    const scanner = new ResearchScanner(
      api,
      async () => {
        imports++;
      },
      5,
    );
    expect(await scanner.status()).toEqual({ state: "idle", last: null });
    expect(await scanner.start()).toMatchObject({ state: "running", pct: 60 });
    await new Promise((r) => setTimeout(r, 30));
    expect(imports).toBe(0);
    Object.assign(jobs[0] as MinerJob, {
      status: "completed",
      completed_at: "2026-11-12T18:14:00Z",
    });
    await scanner.settled();
    expect(imports).toBe(1);
    expect(await scanner.status()).toEqual({
      state: "idle",
      last: {
        product: "institutional",
        status: "completed",
        completed_at: "2026-11-12T18:14:00Z",
        error: null,
      },
    });

    const down = new ResearchScanner(
      {
        jobs: async () => {
          throw new Error("fetch failed");
        },
        startScan: async () => {
          throw new Error("fetch failed");
        },
      },
      async () => {},
    );
    expect(await down.status()).toEqual({ state: "unavailable", reason: "fetch failed" });
  });
});

describe("catching up a missed miner scan", () => {
  const run = (run_id: string, status = "partial") => ({
    run_id,
    watchlist: "watchlist-institutional.yaml",
    status,
  });

  it("reads the miner's schedule, and leaves the timing alone when it can't", async () => {
    const dir = await mkdtemp(join(tmpdir(), "miner-"));
    expect(readMinerSchedule(dir)).toEqual({ times: DEFAULT_MINER_TIMES });
    await writeFile(
      join(dir, "config.yaml"),
      [
        "db_path: ./signals.db",
        "scheduler:",
        "  enabled: true",
        "  timezone: UTC",
        '  assets_cron: "30 21 * * mon-fri"   # after the close',
        '  institutional_cron: "45 21 * * mon-fri"',
        '  evaluation_cron: "0 23 * * mon-fri"',
        "other: 1",
      ].join("\n"),
    );
    expect(readMinerSchedule(dir)).toEqual({ times: [21 * 60 + 30, 21 * 60 + 45] });
    await writeFile(join(dir, "config.yaml"), "scheduler:\n  enabled: false\n");
    expect(readMinerSchedule(dir)).toBeNull();
    await writeFile(join(dir, "config.yaml"), "scheduler:\n  timezone: America/New_York\n");
    expect(readMinerSchedule(dir)).toBeNull();
    await writeFile(join(dir, "config.yaml"), 'scheduler:\n  assets_cron: "0 22 * * *"\n');
    expect(readMinerSchedule(dir)).toBeNull();
  });

  it("finds the latest weekday slot past the miner's own grace hour", () => {
    const s = { times: DEFAULT_MINER_TIMES };
    // Wednesday 2026-12-02, 23:00 UTC: today's 22:00 slot is still within its 70 minutes.
    expect(lastSlot(s, new Date("2026-12-02T23:00:00Z"))?.toISOString()).toBe(
      "2026-12-01T22:00:00.000Z",
    );
    expect(lastSlot(s, new Date("2026-12-02T23:10:00Z"))?.toISOString()).toBe(
      "2026-12-02T22:00:00.000Z",
    );
    // Over the weekend the slot is Friday's.
    expect(lastSlot(s, new Date("2026-11-29T12:00:00Z"))?.toISOString()).toBe(
      "2026-11-27T22:00:00.000Z",
    );
    expect(runStarted("20261126_222229_shard-solar")?.toISOString()).toBe(
      "2026-11-26T22:22:29.000Z",
    );
    expect(runStarted("legacy")).toBeNull();
  });

  it("catches up a watchlist whose scan was interrupted while another finished", () => {
    const s = { times: DEFAULT_MINER_TIMES };
    const now = new Date("2026-12-03T05:00:00Z");
    const assets = (id: string, status = "completed") => ({
      run_id: id,
      watchlist: "watchlist-assets.yaml",
      status,
    });
    const before = [run("20261126_221500_a"), assets("20261126_220000_b")];
    expect(
      missedSlot(
        [run("20261203_042123_c", "interrupted"), assets("20261203_042123_d"), ...before],
        s,
        now,
      )?.toISOString(),
    ).toBe("2026-12-02T22:00:00.000Z");
    expect(
      missedSlot(
        [run("20261203_043500_e", "running"), assets("20261203_042123_d"), ...before],
        s,
        now,
      ),
    ).toBeNull();
    // A watchlist last seen over two weeks ago isn't waited for.
    expect(missedSlot([assets("20261203_042123_d"), run("20261101_221500_f")], s, now)).toBeNull();
  });

  it("counts a scan that ran, not one that failed", () => {
    const s = { times: DEFAULT_MINER_TIMES };
    const now = new Date("2026-12-02T15:00:00Z");
    expect(missedSlot([run("20261201_221500_a")], s, now)).toBeNull();
    expect(missedSlot([run("20261201_221500_a", "running")], s, now)).toBeNull();
    expect(missedSlot([run("20261201_221500_a", "failed")], s, now)?.toISOString()).toBe(
      "2026-12-01T22:00:00.000Z",
    );
    expect(missedSlot([run("20261126_221500_a")], s, now)?.toISOString()).toBe(
      "2026-12-01T22:00:00.000Z",
    );
  });

  it("starts that evening's scans once per missed slot, and retries a failed start", async () => {
    const dir = await mkdtemp(join(tmpdir(), "miner-"));
    let runs = [run("20261126_221500_a")];
    const started: string[] = [];
    let fail = true;
    const check = scanCatchUp({
      dir,
      listRuns: async () => runs,
      start: async (p) => {
        if (fail) throw new Error("miner not listening");
        started.push(p);
      },
      now: () => new Date("2026-12-02T15:00:00Z"),
      log: () => {},
    });
    expect(await check()).toEqual([]);
    fail = false;
    expect(await check()).toEqual(["assets", "institutional"]);
    // The miner hasn't recorded the run yet: still not started twice.
    expect(await check()).toEqual([]);
    runs = [run("20261202_150000_b", "running"), ...runs];
    expect(await check()).toEqual([]);
    expect(started).toEqual(["assets", "institutional"]);
  });
});
