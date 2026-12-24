import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// deploy/auto-deploy.sh runs unattended on the owner's Mac, so drive it against throwaway git
// repos: a bare "GitHub", a dev clone that merges, and the "Mac" clone it deploys.
const run = promisify(execFile);
const SCRIPT = resolve("deploy/auto-deploy.sh");

let root: string;
let mac: string;
let dev: string;
let healthUrl: string;
let server: Server;

const calls = () => join(root, "setup-calls");
const notices = () => join(root, "notices");
const readLines = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
const status = () =>
  Object.fromEntries(
    readLines(join(mac, ".deploy/status")).map((l) => [
      l.slice(0, l.indexOf("=")),
      l.slice(l.indexOf("=") + 1),
    ]),
  );

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd });
  return stdout.trim();
}

async function commit(
  file: string,
  content: string,
  message: string,
  branch = "main",
): Promise<string> {
  mkdirSync(dirname(join(dev, file)), { recursive: true });
  writeFileSync(join(dev, file), content);
  await git(dev, "add", "-A");
  await git(dev, "commit", "-q", "-m", message);
  await git(dev, "push", "-q", "origin", `HEAD:${branch}`);
  return git(dev, "rev-parse", "HEAD");
}

async function autoDeploy(env: Record<string, string> = {}) {
  return run("bash", [SCRIPT], {
    env: {
      ...process.env,
      TIDYSUM_REPO: mac,
      TIDYSUM_SETUP: join(root, "setup.sh"),
      TIDYSUM_NOTIFY: join(root, "notify.sh"),
      TIDYSUM_READY_CHECK: "true",
      TIDYSUM_HEALTH_URL: healthUrl,
      TIDYSUM_HEALTH_TRIES: "1",
      TIDYSUM_POLL_FOR: "0",
      TIDYSUM_DEPLOY_BRANCH: "",
      TIDYSUM_BACKUP_DIR: join(root, "backups"),
      TIDYSUM_BACKUP: join(root, "backup.sh"),
      CALLS: calls(),
      ...env,
    },
  });
}

beforeAll(async () => {
  server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  healthUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`;
});
afterAll(() => {
  server.close();
});

beforeEach(async () => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), "auto-deploy-"));
  // A deploy "fails" while the repo has a file named broken, like a migration that won't apply.
  writeFileSync(
    join(root, "setup.sh"),
    '[[ -f broken ]] && exit 1\ngit rev-parse HEAD >> "$CALLS"\n',
  );
  writeFileSync(join(root, "notify.sh"), `echo "$1" >> ${notices()}\n`, { mode: 0o755 });
  // A backup "fails" while the file no-backup exists next to the repos.
  writeFileSync(
    join(root, "backup.sh"),
    `[[ -f ${join(root, "no-backup")} ]] && exit 1\necho dump > "$1"\n`,
    { mode: 0o755 },
  );
  const origin = join(root, "origin.git");
  await run("git", ["init", "-q", "--bare", "-b", "main", origin]);
  dev = join(root, "dev");
  await run("git", ["clone", "-q", origin, dev]);
  await git(dev, "config", "user.email", "dev@example.com");
  await git(dev, "config", "user.name", "dev");
  await git(dev, "checkout", "-q", "-b", "main");
  const first = await commit("app.txt", "v1", "first");
  mac = join(root, "mac");
  await run("git", ["clone", "-q", origin, mac]);
  await run("mkdir", ["-p", join(mac, ".deploy")]);
  writeFileSync(join(mac, ".deploy/deployed"), `${first}\n`);
});

describe("auto-deploy", () => {
  it("does nothing while main is already deployed", async () => {
    await autoDeploy();
    expect(readLines(calls())).toEqual([]);
    expect(existsSync(join(mac, ".deploy/status"))).toBe(false);
  });

  it("deploys a new commit on main once, then waits for the next", async () => {
    const second = await commit("app.txt", "v2", "second");
    await autoDeploy();
    expect(await git(mac, "rev-parse", "HEAD")).toBe(second);
    expect(readLines(calls())).toEqual([second]);
    expect(status()).toMatchObject({ result: "ok", commit: second, message: "deployed: second" });
    await autoDeploy();
    expect(readLines(calls())).toEqual([second]);
    expect(readLines(notices())).toEqual([]);
  });

  it("rolls a failed deploy back, retries twice, tells the owner once, then deploys the fix", async () => {
    const good = await git(dev, "rev-parse", "HEAD");
    const bad = await commit("broken", "", "bad migration");
    await autoDeploy();
    expect(await git(mac, "rev-parse", "HEAD")).toBe(good);
    expect(readLines(calls())).toEqual([good]);
    expect(status().result).toBe("failed");
    expect(status().message).toContain("rolled back");
    expect(readLines(notices())).toEqual([]);

    await autoDeploy();
    await autoDeploy();
    await autoDeploy();
    expect(readLines(calls())).toEqual([good, good, good]);
    expect(readLines(notices())).toHaveLength(1);
    expect(readLines(notices())[0]).toContain("Deploy failed: bad migration");
    expect(status().commit).toBe(bad);

    await git(dev, "rm", "-q", "broken");
    const fix = await commit("app.txt", "v3", "fix migration");
    await autoDeploy();
    expect(await git(mac, "rev-parse", "HEAD")).toBe(fix);
    expect(status()).toMatchObject({ result: "ok", commit: fix });
    expect(readLines(notices())[1]).toBe("Deploys are working again: fix migration");
  });

  it("leaves a clone with local edits alone and says so once", async () => {
    writeFileSync(join(mac, "app.txt"), "edited on the Mac");
    await commit("other.txt", "x", "second");
    await autoDeploy();
    await autoDeploy();
    expect(readLines(calls())).toEqual([]);
    expect(readFileSync(join(mac, "app.txt"), "utf8")).toBe("edited on the Mac");
    expect(status()).toMatchObject({ result: "skipped" });
    expect(readLines(notices())).toEqual([
      "Not deploying second: files in your Tidysum folder have local edits.",
    ]);
  });

  it("doesn't deploy a clone that's on another branch", async () => {
    await git(mac, "checkout", "-q", "-b", "experiment");
    await commit("app.txt", "v2", "second");
    await autoDeploy();
    expect(readLines(calls())).toEqual([]);
    expect(status().message).toBe("the clone is on experiment, not main");
  });

  it("follows the branch .env names, moving a clone on main to it", async () => {
    writeFileSync(join(mac, ".env"), "PORT=8080\nTIDYSUM_DEPLOY_BRANCH=dev\n");
    await git(dev, "checkout", "-q", "-b", "dev");
    const onDev = await commit("app.txt", "v2", "on dev", "dev");
    await autoDeploy();
    expect(await git(mac, "symbolic-ref", "--short", "HEAD")).toBe("dev");
    expect(await git(mac, "rev-parse", "HEAD")).toBe(onDev);
    expect(status()).toMatchObject({ result: "ok", commit: onDev, message: "deployed: on dev" });

    const next = await commit("app.txt", "v3", "next on dev", "dev");
    await autoDeploy();
    expect(readLines(calls())).toEqual([onDev, next]);
  });

  it("backs up the database before an update with migrations, and stops if it can't", async () => {
    await commit("app.txt", "v2", "no migrations");
    await autoDeploy();
    expect(existsSync(join(root, "backups"))).toBe(false);

    writeFileSync(join(root, "no-backup"), "");
    const migration = await commit("drizzle/0001_new.sql", "select 1;", "a migration");
    const before = await git(mac, "rev-parse", "HEAD");
    await autoDeploy();
    expect(await git(mac, "rev-parse", "HEAD")).toBe(before);
    expect(status().message).toContain("could not back up the database");

    rmSync(join(root, "no-backup"));
    await autoDeploy();
    expect(await git(mac, "rev-parse", "HEAD")).toBe(migration);
    const backups = readdirSync(join(root, "backups"));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/-before-[0-9a-f]+\.dump$/);
  });

  it("gives up on a download that hangs, so the next check can deploy", async () => {
    const second = await commit("app.txt", "v2", "second");
    // A connection cut off while the Mac slept: ssh stays up and never hears back.
    writeFileSync(join(root, "ssh.sh"), 'echo hung >> "$CALLS.ssh"\nsleep 60\n', { mode: 0o755 });
    const origin = await git(mac, "remote", "get-url", "origin");
    await git(mac, "remote", "set-url", "origin", "ssh://git@github.invalid/app.git");
    await git(mac, "config", "core.sshCommand", `bash ${join(root, "ssh.sh")}`);
    const started = Date.now();
    await autoDeploy({ TIDYSUM_FETCH_SECONDS: "1" });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(readLines(`${calls()}.ssh`)).toEqual(["hung"]);
    expect(readLines(join(mac, ".deploy/fetch-failures"))).toEqual(["1"]);
    expect(existsSync(join(mac, ".deploy/lock"))).toBe(false);

    await git(mac, "remote", "set-url", "origin", origin);
    await autoDeploy();
    expect(await git(mac, "rev-parse", "HEAD")).toBe(second);
  });

  it("waits for Docker without spending a retry", async () => {
    const second = await commit("app.txt", "v2", "second");
    for (let i = 0; i < 20; i++) await autoDeploy({ TIDYSUM_READY_CHECK: "false" });
    expect(readLines(calls())).toEqual([]);
    expect(readLines(notices())).toEqual([
      "Not deploying second yet: Docker Desktop isn't running.",
    ]);
    await autoDeploy();
    expect(readLines(calls())).toEqual([second]);
  });

  it("holds a commit whose preview finds new contradictions, until the branch moves on", async () => {
    // The preview "finds" a contradiction while the repo has a file named contradiction.
    const preview = join(root, "preview.sh");
    writeFileSync(
      preview,
      'out=""; while (($#)); do [[ "$1" == --out ]] && out="$2"; shift; done\n' +
        'echo previewed > "$out"\n' +
        'git -C "$TIDYSUM_REPO" cat-file -e "$(git -C "$TIDYSUM_REPO" rev-parse origin/main):contradiction" 2>/dev/null && exit 3\n' +
        "exit 0\n",
    );
    const before = await git(dev, "rev-parse", "HEAD");
    const bad = await commit("contradiction", "", "two actions want the same cash");
    await autoDeploy({ TIDYSUM_PREVIEW: preview });
    expect(await git(mac, "rev-parse", "HEAD")).toBe(before);
    expect(readLines(calls())).toEqual([]);
    expect(status()).toMatchObject({ result: "held", commit: bad });
    expect(readFileSync(join(mac, `.deploy/preview/${bad}.txt`), "utf8")).toBe("previewed\n");
    expect(readLines(notices())).toHaveLength(1);
    // Held, not retried every minute.
    await autoDeploy({ TIDYSUM_PREVIEW: preview });
    expect(readLines(notices())).toHaveLength(1);
    await git(dev, "rm", "-q", "contradiction");
    await git(dev, "commit", "-q", "-m", "fix");
    await git(dev, "push", "-q", "origin", "HEAD:main");
    const fixed = await git(dev, "rev-parse", "HEAD");
    await autoDeploy({ TIDYSUM_PREVIEW: preview });
    expect(await git(mac, "rev-parse", "HEAD")).toBe(fixed);
    expect(status()).toMatchObject({ result: "ok", commit: fixed });
  });

  it("deploys anyway when the preview itself can't run, and says so in the log", async () => {
    const preview = join(root, "preview.sh");
    writeFileSync(preview, 'echo "no docker" >&2\nexit 1\n');
    const second = await commit("app.txt", "v2", "second");
    const { stdout } = await autoDeploy({ TIDYSUM_PREVIEW: preview });
    expect(await git(mac, "rev-parse", "HEAD")).toBe(second);
    expect(stdout).toContain("couldn't run (exit 1)");
  });

  it("holds a commit that fails on the copy of the data itself", async () => {
    const preview = join(root, "preview.sh");
    writeFileSync(preview, 'echo "the pass crashed" >&2\nexit 4\n');
    const before = await git(dev, "rev-parse", "HEAD");
    const bad = await commit("app.txt", "v2", "crashes on real data");
    await autoDeploy({ TIDYSUM_PREVIEW: preview });
    expect(await git(mac, "rev-parse", "HEAD")).toBe(before);
    expect(status()).toMatchObject({ result: "held", commit: bad });
  });

  it("stops a preview that runs too long and deploys without it", async () => {
    const preview = join(root, "preview.sh");
    writeFileSync(preview, "sleep 60\nexit 3\n");
    const second = await commit("app.txt", "v2", "second");
    const started = Date.now();
    const { stdout } = await autoDeploy({ TIDYSUM_PREVIEW: preview, TIDYSUM_PREVIEW_SECONDS: "1" });
    expect(Date.now() - started).toBeLessThan(45_000);
    expect(await git(mac, "rev-parse", "HEAD")).toBe(second);
    expect(stdout).toContain("was stopped, deploying without it");
  });
});
