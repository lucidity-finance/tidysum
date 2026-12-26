import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { z } from "zod";

const base64Key = z
  .string()
  .refine((s) => Buffer.from(s, "base64").length === 32, "must be 32 bytes, base64-encoded");

/** `NAME=` in .env means unset, not an empty value. */
const unsetIfEmpty = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const DbEnv = z.object({ DATABASE_URL: z.string().min(1) });

const PlaidEnv = z.object({
  PLAID_CLIENT_ID: z.string().min(1),
  PLAID_SECRET: z.string().min(1),
  PLAID_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  TIDYSUM_TOKEN_KEY: base64Key,
});

export type PlaidConfig = z.infer<typeof PlaidEnv>;

/** True for a bind address only this machine can reach. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

const ServerEnv = z
  .object({
    /**
     * HTTP Basic password for the admin page. Only needed when HOST is reachable from other
     * machines; on loopback the page is open to this machine. Generate: openssl rand -base64 32
     */
    TIDYSUM_ADMIN_TOKEN: unsetIfEmpty(z.string().min(32, "must be at least 32 characters")),
    /** Public https origin Plaid sends webhooks to; unset means no webhooks (local use). */
    TIDYSUM_PUBLIC_URL: unsetIfEmpty(
      z.url().refine((u) => u.startsWith("https://"), "must be https"),
    ),
    /** Bearer token for the agent MCP endpoint at /mcp; unset turns the endpoint off. */
    TIDYSUM_MCP_TOKEN: unsetIfEmpty(z.string().min(32, "must be at least 32 characters")),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(15).default(360),
    /** How soon a connection whose sync failed is tried again (doubling with each failure in a row). */
    SYNC_RETRY_MINUTES: z.coerce.number().int().min(15).default(30),
  })
  .refine((c) => c.TIDYSUM_ADMIN_TOKEN !== undefined || isLoopbackHost(c.HOST), {
    message: "required when HOST is not a loopback address",
    path: ["TIDYSUM_ADMIN_TOKEN"],
  });

function parse<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const fields = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment:\n  ${fields.join("\n  ")}`);
  }
  return result.data;
}

export const loadDbConfig = (env = process.env) => parse(DbEnv, env);
export const loadPlaidConfig = (env = process.env) => parse(PlaidEnv, env);
export const loadServerConfig = (env = process.env) => parse(ServerEnv, env);

const HostedEnv = z.object({
  /** The https origin people and their agents reach this server at (`tidysum host`). */
  TIDYSUM_HOSTED_URL: z
    .url()
    .refine((u) => u === new URL(u).origin, "must be only the origin, like https://tidysum.example")
    .refine(
      (u) => u.startsWith("https://") || isLoopbackHost(new URL(u).hostname),
      "must be https",
    ),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(15).default(360),
  SYNC_RETRY_MINUTES: z.coerce.number().int().min(15).default(30),
});
export const loadHostedConfig = (env = process.env) => parse(HostedEnv, env);

const EnableBankingEnv = z.object({
  /** The application id from Enable Banking's Control Panel (the key file is named after it). */
  ENABLE_BANKING_APP_ID: z.string().min(1),
  /** The application's private key (PEM), as Enable Banking downloaded it at registration. */
  ENABLE_BANKING_KEY_FILE: z.string().min(1),
  /**
   * Where the bank sends the person back, as registered with the application. Unset: Tidysum's
   * own /enable-banking/callback on the address the page was opened at. Production applications
   * need https, so a local Tidysum registers the project's forwarding page instead
   * (docs/connect-your-accounts.md).
   */
  ENABLE_BANKING_REDIRECT_URL: unsetIfEmpty(z.url()),
});

export type EnableBankingConfig = z.infer<typeof EnableBankingEnv>;

/**
 * What connects accounts: Plaid, Enable Banking (UK and EU banks, decision 0011), or both, and
 * the key their stored tokens are encrypted with. Either may be missing (a fresh install has
 * neither yet); their calls then fail with what to set up. SimpleFIN (decision 0013) needs no
 * keys at all, so a fresh install can link accounts through it right away.
 */
export function loadConnectionConfig(env = process.env) {
  const enableBanking = env.ENABLE_BANKING_APP_ID ? parse(EnableBankingEnv, env) : undefined;
  // No Plaid keys yet is fine: a fresh install starts without them, and linking says what's missing.
  const plaid = env.PLAID_CLIENT_ID || env.PLAID_SECRET ? loadPlaidConfig(env) : undefined;
  const { TIDYSUM_TOKEN_KEY: tokenKey } = parse(z.object({ TIDYSUM_TOKEN_KEY: base64Key }), env);
  return { plaid, enableBanking, tokenKey };
}

/** A catalog file that ships with Tidysum, wherever it runs from. */
const catalog = (name: string) => fileURLToPath(new URL(`../catalog/${name}`, import.meta.url));

/** Deposit product rates with their sources. A relative path set here resolves from the working directory. */
export const productsPath = (env = process.env) =>
  env.TIDYSUM_PRODUCTS_FILE || catalog("deposit-products.json");

/** Credit card terms with their sources. A relative path set here resolves from the working directory. */
export const cardsPath = (env = process.env) =>
  env.TIDYSUM_CARDS_FILE || catalog("credit-cards.json");

/** Welcome bonus offers with their sources. A relative path set here resolves from the working directory. */
export const bonusesPath = (env = process.env) =>
  env.TIDYSUM_BONUSES_FILE || catalog("welcome-bonuses.json");

/** What funds hold by asset class. A relative path set here resolves from the working directory. */
export const securitiesPath = (env = process.env) =>
  env.TIDYSUM_SECURITIES_FILE || catalog("securities.json");

/** The owner's plan file, loaded by `tidysum plan set`; unset means none is configured. */
/**
 * PLAID_EUROPE=true: the Plaid team has been through Plaid's European production review, so UK
 * and EU users can link banks there. Plaid's free Trial plan reaches US and Canadian banks only.
 */
export const plaidEurope = (env = process.env) => env.PLAID_EUROPE?.trim().toLowerCase() === "true";

export const planPath = (env = process.env) => env.TIDYSUM_PLAN_FILE || undefined;

/**
 * investment-miner's directory, read through its own CLI for the research sleeve; unset means
 * no research is imported.
 */
export const minerDir = (env = process.env) => env.TIDYSUM_MINER_DIR || undefined;

/** Hours between reads of investment-miner while `tidysum serve` runs. */
export const minerIntervalHours = (env = process.env) => {
  const n = Number(env.TIDYSUM_MINER_INTERVAL_HOURS || 1);
  return Number.isFinite(n) && n >= 0.25 ? n : 1;
};

/**
 * investment-miner's API, which runs its scans and weekday schedule (deploy/macos-setup.sh
 * starts it on loopback). Tidysum asks it to start a scan; it signs in with the AUTH_PASSWORD
 * from the miner's own .env.
 */
export const minerUrl = (env = process.env) =>
  (env.TIDYSUM_MINER_URL || "http://127.0.0.1:8000").replace(/\/+$/, "");

/**
 * How Tidysum tells the owner an action is due (decision 0006): "macos" (a notification, the
 * default on a Mac), "log" (the server log only, the default elsewhere) or "off".
 */
export const notifyMode = (env = process.env, platform = process.platform) => {
  const v = env.TIDYSUM_NOTIFY;
  if (v === "macos" || v === "log" || v === "off") return v;
  return platform === "darwin" ? "macos" : "log";
};

/**
 * The owner's own agent, as a shell command, which Tidysum starts once a day on everything they
 * approved that is ready for it (decision 0006), with TIDYSUM_AGENT_PROMPT and TIDYSUM_ACTION_IDS
 * set. Unset: Tidysum only tells the owner, and their agent picks it up when they ask it to.
 */
export const agentCommand = (env = process.env) => {
  const command = env.TIDYSUM_AGENT_COMMAND?.trim();
  return command && !isAgentCommandOff(command) ? command : undefined;
};

/**
 * TIDYSUM_AGENT_COMMAND=off: the owner's agent checks in on its own schedule (decision 0031), and
 * `tidysum agent setup` leaves it that way instead of filling in a command.
 */
export const isAgentCommandOff = (value: string | undefined) =>
  value?.trim().toLowerCase() === "off";

/**
 * Where Tidysum wakes an agent that runs on its own schedule (decision 0032): an https URL it POSTs
 * to a few minutes after the owner approves something ready for the agent, with
 * TIDYSUM_AGENT_WAKE_TOKEN as a bearer token. A Claude Code scheduled task's API trigger, or any
 * webhook that starts the agent. Unset: the agent finds the work at its next check-in.
 */
export const agentWake = (env = process.env): { url: string; token?: string } | undefined => {
  const url = env.TIDYSUM_AGENT_WAKE_URL?.trim();
  if (!url) return undefined;
  const problem = wakeUrlProblem(url);
  if (problem) {
    // Said once, without the address: it can carry a secret.
    if (!warnedWake) console.error(`TIDYSUM_AGENT_WAKE_URL is ignored: ${problem}`);
    warnedWake = true;
    return undefined;
  }
  const token = env.TIDYSUM_AGENT_WAKE_TOKEN?.trim();
  return token ? { url, token } : { url };
};
let warnedWake = false;

/**
 * A command on this computer that starts an agent on its own schedule on the approved work, a few
 * minutes after an approval (decision 0032), with the same TIDYSUM_AGENT_PROMPT and
 * TIDYSUM_ACTION_IDS as the daily run. "off" or empty: none.
 */
export const agentWakeCommand = (env = process.env): string | undefined => {
  const command = env.TIDYSUM_AGENT_WAKE_COMMAND?.trim();
  return command && !isAgentCommandOff(command) ? command : undefined;
};

/** Why Tidysum won't POST to a wake address, or null: https, or http only to this computer. */
export function wakeUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "it isn't an address; give the whole URL, starting with https://";
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return "the wake address must start with https:// (http:// only for this computer)";
  }
  if (url.username || url.password) {
    return "put the secret in the token Tidysum asks for, not in the address";
  }
  if (/[\s'"]/.test(raw)) return "the address has spaces or quotes in it; copy it again";
  return null;
}

/** Local hours, "from-to", in which Tidysum may start the owner's agent. Default 8-21. */
export const agentHours = (env = process.env): [number, number] => {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(env.TIDYSUM_AGENT_HOURS?.trim() ?? "");
  const from = m ? Number(m[1]) : 8;
  const to = m ? Number(m[2]) : 21;
  return from >= 0 && to <= 24 && from < to ? [from, to] : [8, 21];
};

/** The .env file Tidysum reads: an installed one's in TIDYSUM_HOME, else the checkout's. */
export const envFile = (env = process.env, cwd = process.cwd()) =>
  env.TIDYSUM_HOME && env.TIDYSUM_LAUNCHER ? join(env.TIDYSUM_HOME, ".env") : join(cwd, ".env");

/** The settings a running `serve` reads afresh each hour, so a change needs no restart. */
const LIVE = [
  "TIDYSUM_AGENT_COMMAND",
  "TIDYSUM_AGENT_HOURS",
  "TIDYSUM_AGENT_WAKE_URL",
  "TIDYSUM_AGENT_WAKE_TOKEN",
  "TIDYSUM_AGENT_WAKE_COMMAND",
  "TIDYSUM_AUTO_UPDATE",
  "TIDYSUM_ADD_BROKERS",
] as const;

/**
 * The environment with the .env file's current values of the agent settings over it: `tidysum
 * agent setup` (or an edit) turns the daily agent run on or off without restarting the service.
 */
export function liveEnv(file = envFile(), env = process.env): NodeJS.ProcessEnv {
  let read: Record<string, string>;
  try {
    read = parseEnv(readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    return env;
  }
  const out = { ...env };
  for (const k of LIVE) if (k in read) out[k] = read[k];
  return out;
}
