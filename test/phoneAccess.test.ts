import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  describePhone,
  ensureHelper,
  helperRelease,
  helperTarget,
  type PhoneContext,
  phonePlist,
  phoneSecretCheck,
  phoneUnit,
  qrSvg,
  qrTerminal,
  type Runner,
  readPhoneStatus,
  turnPhoneOff,
  turnPhoneOn,
} from "../src/phone/phone.js";

let home: string;
let ctx: PhoneContext;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "tidysum-phone-"));
  ctx = {
    dir: join(home, "phone"),
    target: "http://127.0.0.1:8080",
    userHome: home,
    // A plain background process, so nothing reaches this machine's launchd or systemd.
    platform: "freebsd" as NodeJS.Platform,
    arch: "arm64",
    helper: "/bin/true",
  };
});
afterEach(() => rm(home, { recursive: true, force: true }));

const noRun: Runner = async () => ({ ok: false, stdout: "", stderr: "" });

describe("the secret the helper adds", () => {
  it("matches only the secret on disk, and follows it being made and removed", async () => {
    const check = phoneSecretCheck(ctx.dir);
    expect(check("x".repeat(43))).toBe(false);
    await turnPhoneOn(ctx, { run: noRun });
    const secret = (await readFile(join(ctx.dir, "secret"), "utf8")).trim();
    expect(secret.length).toBeGreaterThanOrEqual(43);
    expect((await stat(join(ctx.dir, "secret"))).mode & 0o777).toBe(0o600);
    expect((await stat(ctx.dir)).mode & 0o777).toBe(0o700);
    expect(check(secret)).toBe(true);
    expect(check(`${secret}x`)).toBe(false);
    expect(check(undefined)).toBe(false);
    await turnPhoneOff(ctx, { run: noRun });
    expect(check(secret)).toBe(false);
  });

  it("keeps the same secret when turned on again", async () => {
    await turnPhoneOn(ctx, { run: noRun });
    const first = await readFile(join(ctx.dir, "secret"), "utf8");
    await turnPhoneOn(ctx, { run: noRun });
    expect(await readFile(join(ctx.dir, "secret"), "utf8")).toBe(first);
  });
});

describe("phone status", () => {
  const write = (s: object) => writeFile(join(ctx.dir, "status.json"), JSON.stringify(s));
  const now = Date.parse("2026-12-03T12:00:00Z");
  const fresh = "2026-12-03T11:59:58Z";

  it("is off until turned on, then starting until the helper reports", async () => {
    expect(await readPhoneStatus(ctx.dir)).toEqual({ state: "off" });
    await turnPhoneOn(ctx, { run: noRun });
    expect((await readPhoneStatus(ctx.dir, now)).state).toBe("starting");
  });

  it("passes on the helper's steps, and only what each step needs", async () => {
    await turnPhoneOn(ctx, { run: noRun });
    await write({
      state: "needs_login",
      authUrl: "https://login.tailscale.com/a/x",
      updatedAt: fresh,
    });
    expect(await readPhoneStatus(ctx.dir, now)).toEqual({
      state: "needs_login",
      signInUrl: "https://login.tailscale.com/a/x",
    });
    await write({
      state: "running",
      url: "https://tidysum.example.ts.net",
      owner: "owner@example.com",
      authUrl: "https://login.tailscale.com/a/old",
      updatedAt: fresh,
    });
    expect(await readPhoneStatus(ctx.dir, now)).toEqual({
      state: "running",
      url: "https://tidysum.example.ts.net",
      owner: "owner@example.com",
    });
  });

  it("says the helper stopped when it hasn't reported for a while", async () => {
    await turnPhoneOn(ctx, { run: noRun });
    await write({
      state: "running",
      url: "https://t.example.ts.net",
      updatedAt: "2026-12-03T11:58:00Z",
    });
    expect((await readPhoneStatus(ctx.dir, now)).state).toBe("stopped");
  });

  it("explains every state in plain words", () => {
    expect(describePhone({ state: "needs_login", signInUrl: "https://l/a" }).join(" ")).toContain(
      "https://l/a",
    );
    expect(
      describePhone({ state: "running", url: "https://t.ts.net", owner: "o@x" }).join(" "),
    ).toContain("o@x");
  });
});

describe("QR codes", () => {
  it("draws an SVG with a light background whatever the theme", () => {
    const svg = qrSvg("https://tidysum.example.ts.net");
    expect(svg).toMatch(/^<svg /);
    expect(svg).toContain('fill="#fff"');
  });

  it("draws one for the terminal, every line the same width", () => {
    const lines = qrTerminal("https://tidysum.example.ts.net").split("\n");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the terminal's colour codes
    const widths = new Set(lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").length));
    expect(lines.length).toBeGreaterThan(10);
    expect(widths.size).toBe(1);
  });
});

describe("the helper download", () => {
  it("names a build for every platform the installer supports, with its checksum", () => {
    for (const t of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
      const [platform, arch] = t.split("-") as [string, string];
      expect(helperTarget(platform, arch)).toBe(t);
      expect(helperRelease(t).sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(() => helperTarget("win32", "x64")).toThrow(/Mac and Linux/);
  });

  it("keeps a download only if it hashes to the committed checksum", async () => {
    const real = { ...ctx, platform: "darwin" as NodeJS.Platform, helper: undefined };
    const { sha256 } = helperRelease("darwin-arm64");
    const urls: string[] = [];
    const bad = (async (url: string) => {
      urls.push(url);
      return new Response("not the helper");
    }) as unknown as typeof fetch;
    await expect(ensureHelper(real, bad)).rejects.toThrow(/checksum mismatch/);
    expect(urls[0]).toMatch(
      /^https:\/\/github\.com\/lucidity-finance\/tidysum\/releases\/download\/phone-v\d+\/tidysum-phone-darwin-arm64$/,
    );
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the helper's service", () => {
  it("runs the helper with the phone folder and the page's address", () => {
    const plist = phonePlist(ctx, "/x/tidysum-phone-1");
    expect(plist).toContain("<string>com.tidysum.phone</string>");
    expect(plist).toContain("<string>/x/tidysum-phone-1</string>");
    expect(plist).toContain(`<string>${ctx.dir}</string>`);
    expect(plist).toContain("<string>http://127.0.0.1:8080</string>");
    expect(phoneUnit(ctx, "/x/tidysum-phone-1")).toContain(
      `ExecStart="/x/tidysum-phone-1" "--dir" "${ctx.dir}" "--target" "http://127.0.0.1:8080"`,
    );
  });

  it("turning off removes the folder with its keys", async () => {
    await turnPhoneOn(ctx, { run: noRun });
    await writeFile(join(ctx.dir, "status.json"), "{}");
    await turnPhoneOff(ctx, { run: noRun });
    await expect(stat(ctx.dir)).rejects.toThrow();
  });
});
