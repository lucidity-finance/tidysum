import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import qrcode from "qrcode-generator";

// Tidysum on the owner's phone (decision 0018). `tidysum phone` runs a small helper of Tidysum's
// own (phone/, built on Tailscale's tsnet) as a background service. It joins the owner's private
// Tailscale network as the device "tidysum" and passes requests from the owner's own devices to
// the page on loopback, adding a secret only it knows; the page lets those requests in. Nothing
// listens on the internet, and the computer needs no Tailscale app.
//
// Everything lives in TIDYSUM_HOME/phone: the secret, the helper's status.json, its Tailscale
// state, its log, and the downloaded helper. `tidysum phone off` signs the device out and
// removes the folder.

export const PHONE_LAUNCHD_LABEL = "com.tidysum.phone";
export const PHONE_SYSTEMD_UNIT = "tidysum-phone.service";
/** The header the helper adds to every request it passes on (phone/main.go). */
export const PHONE_HEADER = "x-tidysum-phone";

/** Where the helper's builds are published, one release per phone/VERSION. */
const RELEASES = "https://github.com/lucidity-finance/tidysum/releases/download";
const SOURCE = (name: string) => fileURLToPath(new URL(`../../phone/${name}`, import.meta.url));

export interface PhoneContext {
  /** TIDYSUM_HOME/phone. */
  dir: string;
  /** The page the helper passes requests to: Tidysum on loopback. */
  target: string;
  userHome: string;
  platform: NodeJS.Platform;
  arch: string;
  /** TIDYSUM_PHONE_HELPER: a helper built by hand, used as is instead of the download. */
  helper?: string;
}

export const phoneContext = (home: string, target: string, env = process.env): PhoneContext => ({
  dir: join(home, "phone"),
  target,
  userHome: homedir(),
  platform: process.platform,
  arch: process.arch,
  ...(env.TIDYSUM_PHONE_HELPER ? { helper: env.TIDYSUM_PHONE_HELPER } : {}),
});

const secretFile = (dir: string) => join(dir, "secret");
const statusFile = (dir: string) => join(dir, "status.json");
export const phoneLog = (ctx: Pick<PhoneContext, "dir">) => join(ctx.dir, "phone.log");
const pidFile = (ctx: PhoneContext) => join(ctx.dir, "phone.pid");
const plistPath = (ctx: PhoneContext) =>
  join(ctx.userHome, "Library", "LaunchAgents", `${PHONE_LAUNCHD_LABEL}.plist`);
const unitPath = (ctx: PhoneContext) =>
  join(ctx.userHome, ".config", "systemd", "user", PHONE_SYSTEMD_UNIT);

// The secret ------------------------------------------------------------------------------------

/**
 * Checks the helper's header against the secret in `dir`, re-reading the file only when it
 * changes, so turning phone access on or off needs no restart of the page. No secret: nothing
 * matches.
 */
export function phoneSecretCheck(dir: string): (header: string | undefined) => boolean {
  let cached: { mtimeMs: number; secret: Buffer } | undefined;
  const secret = (): Buffer | undefined => {
    try {
      const { mtimeMs } = statSync(secretFile(dir));
      if (cached?.mtimeMs !== mtimeMs) {
        cached = { mtimeMs, secret: Buffer.from(readFileSync(secretFile(dir), "utf8").trim()) };
      }
      return cached.secret.length >= 32 ? cached.secret : undefined;
    } catch {
      cached = undefined;
      return undefined;
    }
  };
  return (header) => {
    if (!header) return false;
    const want = secret();
    const given = Buffer.from(header);
    return !!want && given.length === want.length && timingSafeEqual(given, want);
  };
}

// Status ----------------------------------------------------------------------------------------

export type PhoneState =
  | "off"
  | "starting"
  | "needs_login"
  | "needs_https"
  | "running"
  | "stopped"
  | "error";

/** What the page and `tidysum phone status` show. */
export interface PhoneStatus {
  state: PhoneState;
  /** Tailscale's sign-in page, while state is needs_login. */
  signInUrl?: string;
  /** Tailscale's one-click page that turns on HTTPS, while state is needs_https. */
  enableUrl?: string;
  /** The address the phone opens. */
  url?: string;
  /** The Tailscale login the phone signs in with too. */
  owner?: string;
  /** When Tailscale will ask this computer to sign in again. */
  keyExpiry?: string;
  error?: string;
}

interface HelperStatus {
  state?: string;
  authUrl?: string;
  enableUrl?: string;
  url?: string;
  owner?: string;
  keyExpiry?: string;
  error?: string;
  updatedAt?: string;
}

/** A helper that hasn't written its status for this long isn't running. */
const STALE_MS = 20_000;

/** Phone access as the helper last reported it; "off" when it was never turned on. */
export async function readPhoneStatus(dir: string, now = Date.now()): Promise<PhoneStatus> {
  if (!(await readFile(secretFile(dir), "utf8").catch(() => ""))) return { state: "off" };
  let s: HelperStatus;
  try {
    s = JSON.parse(await readFile(statusFile(dir), "utf8")) as HelperStatus;
  } catch {
    return { state: "starting" };
  }
  const updated = Date.parse(s.updatedAt ?? "");
  if (!Number.isFinite(updated) || now - updated > STALE_MS || s.state === "stopped") {
    return {
      state: "stopped",
      error:
        "The phone helper isn't running. Turn phone access on again, or see tidysum phone status.",
    };
  }
  const state = (
    ["starting", "needs_login", "needs_https", "running", "error"].includes(s.state ?? "")
      ? s.state
      : "starting"
  ) as PhoneState;
  return {
    state,
    ...(state === "needs_login" && s.authUrl ? { signInUrl: s.authUrl } : {}),
    ...(state === "needs_https" && s.enableUrl ? { enableUrl: s.enableUrl } : {}),
    ...(s.url && (state === "running" || state === "needs_https") ? { url: s.url } : {}),
    ...(s.owner ? { owner: s.owner } : {}),
    ...(s.keyExpiry ? { keyExpiry: s.keyExpiry } : {}),
    ...(s.error && state === "error" ? { error: s.error } : {}),
  };
}

// QR codes --------------------------------------------------------------------------------------

function qr(text: string) {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  return q;
}

/** A QR code as SVG, dark on light whatever the page's theme, so every camera reads it. */
export function qrSvg(text: string): string {
  const q = qr(text);
  const n = q.getModuleCount();
  const quiet = 4;
  let path = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (q.isDark(r, c)) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
  }
  const size = n + quiet * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/** A QR code for the terminal: two rows per line in half blocks, black on white in any theme. */
export function qrTerminal(text: string): string {
  const q = qr(text);
  const n = q.getModuleCount();
  const quiet = 2;
  const dark = (r: number, c: number) =>
    r >= 0 && c >= 0 && r < n && c < n ? q.isDark(r, c) : false;
  const lines: string[] = [];
  for (let r = -quiet; r < n + quiet; r += 2) {
    let line = "";
    for (let c = -quiet; c < n + quiet; c++) {
      const top = dark(r, c);
      const bottom = dark(r + 1, c);
      line += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
    }
    // Black on bright white whatever the terminal's own colours, so every camera reads it.
    lines.push(`\x1b[30;107m${line}\x1b[0m`);
  }
  return lines.join("\n");
}

// The helper ------------------------------------------------------------------------------------

/** The helper's platform name, as its builds are named (phone/build.sh). */
export function helperTarget(platform: string, arch: string): string {
  const name = `${platform}-${arch}`;
  if (!["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].includes(name)) {
    throw new Error(`Phone access isn't available on ${name} yet (Mac and Linux only).`);
  }
  return name;
}

/** phone/VERSION and phone/SHA256SUMS: which build to download and what it must hash to. */
export function helperRelease(target: string): { version: string; sha256: string } {
  const version = readFileSync(SOURCE("VERSION"), "utf8").trim();
  const line = readFileSync(SOURCE("SHA256SUMS"), "utf8")
    .split("\n")
    .find((l) => l.trim().endsWith(`tidysum-phone-${target}`));
  const sha256 = line?.trim().split(/\s+/)[0];
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`phone/SHA256SUMS has no checksum for ${target}`);
  }
  return { version, sha256 };
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/**
 * The helper for this computer: downloaded once from the release for phone/VERSION, kept only
 * if it hashes to the checksum committed in phone/SHA256SUMS.
 */
export async function ensureHelper(
  ctx: PhoneContext,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (ctx.helper) return ctx.helper;
  const target = helperTarget(ctx.platform, ctx.arch);
  const { version, sha256: want } = helperRelease(target);
  const bin = join(ctx.dir, "bin");
  const path = join(bin, `tidysum-phone-${version}`);
  const existing = await readFile(path).catch(() => undefined);
  if (existing && sha256(existing) === want) return path;
  const url = `${RELEASES}/phone-v${version}/tidysum-phone-${target}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`Couldn't download the phone helper (${res.status} from ${url}).`);
  const body = new Uint8Array(await res.arrayBuffer());
  if (sha256(body) !== want) {
    throw new Error(
      `The phone helper from ${url} isn't the build this Tidysum expects (checksum mismatch); nothing was installed.`,
    );
  }
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const tmp = `${path}.download`;
  await writeFile(tmp, body, { mode: 0o755 });
  await chmod(tmp, 0o755);
  await rename(tmp, path);
  return path;
}

// The service -----------------------------------------------------------------------------------

const xml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const sd = (s: string) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const helperArgs = (ctx: PhoneContext) => ["--dir", ctx.dir, "--target", ctx.target];

/** The launchd agent: the helper at login, and again whenever it exits. */
export function phonePlist(ctx: PhoneContext, helper: string): string {
  const args = [helper, ...helperArgs(ctx)].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${PHONE_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key><string>${xml(ctx.dir)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(phoneLog(ctx))}</string>
  <key>StandardErrorPath</key><string>${xml(phoneLog(ctx))}</string>
</dict>
</plist>
`;
}

/** The systemd user service: the same, for Linux. */
export function phoneUnit(ctx: PhoneContext, helper: string): string {
  return `[Unit]
Description=Tidysum on your phone (private Tailscale link to this computer's Tidysum)

[Service]
ExecStart=${[helper, ...helperArgs(ctx)].map(sd).join(" ")}
WorkingDirectory=${ctx.dir}
Restart=always
RestartSec=10
StandardOutput=append:${phoneLog(ctx)}
StandardError=append:${phoneLog(ctx)}

[Install]
WantedBy=default.target
`;
}

export type Runner = (
  cmd: string,
  args: string[],
  timeoutMs?: number,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

const runCommand: Runner = async (cmd, args, timeoutMs) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(cmd, args, {
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
};

type Manager = "launchd" | "systemd" | "process";

async function manager(ctx: PhoneContext, run: Runner): Promise<Manager> {
  if (ctx.platform === "darwin") return "launchd";
  if (ctx.platform === "linux" && (await run("systemctl", ["--user", "show-environment"])).ok) {
    return "systemd";
  }
  return "process";
}

const launchdDomain = () => `gui/${process.getuid?.() ?? 0}`;

async function processPid(ctx: PhoneContext): Promise<number | undefined> {
  const pid = Number((await readFile(pidFile(ctx), "utf8").catch(() => "")).trim());
  if (!pid) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}

async function startHelper(ctx: PhoneContext, helper: string, run: Runner): Promise<void> {
  const m = await manager(ctx, run);
  if (m === "launchd") {
    await mkdir(join(ctx.userHome, "Library", "LaunchAgents"), { recursive: true });
    await writeFile(plistPath(ctx), phonePlist(ctx, helper));
    const target = `${launchdDomain()}/${PHONE_LAUNCHD_LABEL}`;
    // A new plist (a newer helper) needs a fresh bootstrap, not just a restart.
    await run("launchctl", ["bootout", target]);
    for (let attempt = 1; attempt <= 5; attempt++) {
      if ((await run("launchctl", ["bootstrap", launchdDomain(), plistPath(ctx)])).ok) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    await rm(plistPath(ctx), { force: true });
  }
  if (m === "systemd") {
    await mkdir(join(ctx.userHome, ".config", "systemd", "user"), { recursive: true });
    await writeFile(unitPath(ctx), phoneUnit(ctx, helper));
    await run("systemctl", ["--user", "daemon-reload"]);
    if (
      (await run("systemctl", ["--user", "enable", PHONE_SYSTEMD_UNIT])).ok &&
      (await run("systemctl", ["--user", "restart", PHONE_SYSTEMD_UNIT])).ok
    ) {
      return;
    }
    await rm(unitPath(ctx), { force: true });
  }
  // No service manager to hand it to: a background process, until logout or restart.
  if (await processPid(ctx)) return;
  const out = openSync(phoneLog(ctx), "a");
  const child = spawn(helper, helperArgs(ctx), {
    cwd: ctx.dir,
    detached: true,
    stdio: ["ignore", out, out],
  });
  closeSync(out);
  child.unref();
  await writeFile(pidFile(ctx), `${child.pid}\n`);
}

async function stopHelper(ctx: PhoneContext, run: Runner): Promise<void> {
  const m = await manager(ctx, run);
  if (m === "launchd") {
    await run("launchctl", ["bootout", `${launchdDomain()}/${PHONE_LAUNCHD_LABEL}`]);
    await rm(plistPath(ctx), { force: true });
  }
  if (m === "systemd") {
    await run("systemctl", ["--user", "disable", "--now", PHONE_SYSTEMD_UNIT]);
    await rm(unitPath(ctx), { force: true });
    await run("systemctl", ["--user", "daemon-reload"]);
  }
  const pid = await processPid(ctx);
  if (pid) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 40 && (await processPid(ctx)); i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  await rm(pidFile(ctx), { force: true });
}

export interface PhoneDeps {
  run?: Runner;
  fetch?: typeof fetch;
}

/**
 * Turns phone access on: a secret for the page, the helper, and its service. Safe to repeat;
 * a device already signed in stays signed in.
 */
export async function turnPhoneOn(ctx: PhoneContext, deps: PhoneDeps = {}): Promise<void> {
  const run = deps.run ?? runCommand;
  await mkdir(ctx.dir, { recursive: true, mode: 0o700 });
  await chmod(ctx.dir, 0o700);
  const helper = await ensureHelper(ctx, deps.fetch);
  if (!(await readFile(secretFile(ctx.dir), "utf8").catch(() => ""))) {
    await writeFile(secretFile(ctx.dir), `${randomBytes(32).toString("base64url")}\n`, {
      mode: 0o600,
    });
  }
  // A status left from before would show an old state until the helper writes its own.
  await rm(statusFile(ctx.dir), { force: true });
  await startHelper(ctx, helper, run);
}

/**
 * Turns phone access off: stops the helper, signs this computer out of Tailscale (it leaves
 * the owner's device list), and deletes the phone folder with its secret and keys.
 */
export async function turnPhoneOff(
  ctx: PhoneContext,
  deps: PhoneDeps = {},
): Promise<{ signedOut: boolean }> {
  const run = deps.run ?? runCommand;
  await stopHelper(ctx, run);
  let signedOut = false;
  const helper = ctx.helper ?? (await installedHelper(ctx));
  if (
    helper &&
    (await readFile(join(ctx.dir, "tailscale", "tailscaled.state")).catch(() => null))
  ) {
    signedOut = (await run(helper, ["--dir", ctx.dir, "logout"], 60_000)).ok;
  }
  await rm(ctx.dir, { recursive: true, force: true });
  return { signedOut };
}

async function installedHelper(ctx: PhoneContext): Promise<string | undefined> {
  try {
    const { version } = helperRelease(helperTarget(ctx.platform, ctx.arch));
    const path = join(ctx.dir, "bin", `tidysum-phone-${version}`);
    return (await readFile(path).catch(() => null)) ? path : undefined;
  } catch {
    return undefined;
  }
}

/** Plain-language lines for `tidysum phone status` and the wait in `tidysum phone`. */
export function describePhone(s: PhoneStatus): string[] {
  switch (s.state) {
    case "off":
      return ["Phone access is off. `tidysum phone` turns it on."];
    case "starting":
      return ["Phone access is starting..."];
    case "needs_login":
      return s.signInUrl
        ? [
            "Sign in to Tailscale (free) to put Tidysum on your own private network:",
            `  ${s.signInUrl}`,
          ]
        : ["Waiting for Tailscale's sign-in link..."];
    case "needs_https":
      return [
        `Tidysum is on your network as ${s.url}.`,
        "One more click: turn on HTTPS for your network, so your phone gets a secure address:",
        `  ${s.enableUrl ?? "https://login.tailscale.com/admin/dns"}`,
      ];
    case "running":
      return [
        `Tidysum is on your phone's network: ${s.url}`,
        `Only devices signed in to Tailscale as ${s.owner ?? "you"} can open it.`,
      ];
    case "stopped":
      return [s.error ?? "The phone helper isn't running."];
    case "error":
      return [`Phone access failed: ${s.error ?? "unknown error"}`];
  }
}
