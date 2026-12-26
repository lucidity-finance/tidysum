import {
  createHash,
  createHmac,
  randomBytes,
  type ScryptOptions,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { Turns } from "./limits.js";

// What signing in rests on (decision 0045): random tokens kept as hashes, scrypt for passwords,
// and codes from an authenticator app (RFC 6238). Node's own crypto, no library.

/** 256 random bits for a cookie, code or token. */
export const newToken = () => randomBytes(32).toString("base64url");

/** How a token is stored. Tokens are random, so a plain hash is enough: there is nothing to guess. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

// OWASP's scrypt setting with the least memory per sign-in (32 MiB): several at once must not
// starve a small server.
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 } satisfies ScryptOptions;

// Node reads files on the same four threads, so sign-ins may fill only half of them.
const hashing = new Turns(2, 40);

const derive = (password: string, salt: Buffer) =>
  hashing.take(
    () =>
      new Promise<Buffer>((resolve, reject) =>
        scrypt(password.normalize("NFKC"), salt, 32, SCRYPT, (err, key) =>
          err ? reject(err) : resolve(key),
        ),
      ),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt1$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** A hash nobody's password has, checked for unknown emails so both answers take as long. */
const NOBODY = `scrypt1$${randomBytes(16).toString("base64")}$${randomBytes(32).toString("base64")}`;

export async function passwordMatches(password: string, stored: string = NOBODY): Promise<boolean> {
  const [scheme, salt, key] = stored.split("$");
  if (scheme !== "scrypt1" || !salt || !key) return false;
  return timingSafeEqual(
    await derive(password, Buffer.from(salt, "base64")),
    Buffer.from(key, "base64"),
  );
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A new authenticator secret, in the base32 authenticator apps take. */
export function newTotpSecret(): string {
  // 32 characters of 5 bits: 160 bits, what RFC 4226 recommends.
  return [...randomBytes(32)].map((b) => BASE32[b % 32]).join("");
}

function base32Decode(s: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

export const totpStep = (now: Date) => Math.floor(now.getTime() / 30_000);

export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const at = (mac.at(-1) ?? 0) & 0xf;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** The step a code is for, one either side of now allowed for clocks that differ; null if none. */
export function matchTotp(secret: string, code: string, now: Date): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = totpStep(now);
  for (const s of [step, step - 1, step + 1]) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, s)), Buffer.from(code))) return s;
  }
  return null;
}

export const totpUri = (secret: string, email: string) =>
  `otpauth://totp/${encodeURIComponent(`Tidysum:${email}`)}?secret=${secret}&issuer=Tidysum`;

/** Eight one-use codes for a lost phone: 80 bits each, in groups people can copy by hand. */
export const newRecoveryCodes = () =>
  Array.from({ length: 8 }, () =>
    [...randomBytes(16)]
      .map((b) => BASE32[b % 32])
      .join("")
      .replace(/(.{4})(?=.)/g, "$1-"),
  );

/** A typed recovery code as it was hashed: spaces, dashes and case don't matter. */
export const recoveryHash = (code: string) =>
  hashToken(code.toUpperCase().replace(/[^A-Z2-7]/g, ""));

/** Counts tries per key in a sliding window, in memory: a restart forgives, which is fine. */
export class RateLimit {
  private readonly seen = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Counts this try, and says whether it is within the limit. */
  allow(key: string, now = Date.now()): boolean {
    if (this.seen.size > 10_000) {
      for (const [k, v] of this.seen)
        if ((v.at(-1) ?? 0) < now - this.windowMs) this.seen.delete(k);
    }
    const recent = (this.seen.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (recent.length >= this.max) return false;
    recent.push(now);
    this.seen.set(key, recent);
    return true;
  }

  clear(key: string) {
    this.seen.delete(key);
  }
}
