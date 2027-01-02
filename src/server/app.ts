import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { accountsByItem, MAX_JOB_LENGTH, setAccountJob } from "../accounts.js";
import {
  actionLog,
  decideAction,
  draftActions,
  lastAgentContact,
  listActions,
  listActivity,
  setActionOrder,
  settleFinished,
} from "../actions/actions.js";
import { agentLog } from "../actions/agentLog.js";
import { ActionRefused, cantFinish, checkNote, tickStep } from "../actions/agentRun.js";
import { closeNote, listNotes } from "../actions/notes.js";
import {
  addReminder,
  endReminder,
  listReminders,
  ownerWriter,
  REMINDER_DETAILS_MAX,
  REMINDER_WHAT_MAX,
  updateReminder,
} from "../actions/reminders.js";
import { type AgentRuns, ScheduleRefused } from "../actions/schedule.js";
import { listWatches, stopWatch } from "../actions/watches.js";
import { readAddedAccounts } from "../addedAccounts.js";
import { isLoopbackHost } from "../config.js";
import { readCreditPicture } from "../credit/credit.js";
import type { TokenCipher } from "../crypto/tokenCipher.js";
import type { Db } from "../db/client.js";
import { loggable } from "../db/loggable.js";
import { item } from "../db/schema.js";
import { CHECKED_ON as DEMO_CHECKED_ON } from "../demo/realWorld.js";
import type { BankLinks } from "../enableBanking/link.js";
import { removeItem } from "../exits.js";
import { readTreasuryBenchmark } from "../facts/read.js";
import { ideaNotes } from "../ideas/ideas.js";
import {
  InstructionsTooLong,
  instructionsForPage,
  MAX_INSTRUCTIONS_LENGTH,
  readInstructions,
  saveEditedInstructions,
} from "../instructions/instructions.js";
import type { AgentDb } from "../mcp/agentDb.js";
import { createTidysumMcpServer, type PolicyTools, type ProductTools } from "../mcp/server.js";
import { compareWithSpare, loadCatalogs, misallocationReport } from "../misallocation/detect.js";
import {
  listMisallocations,
  refreshMisallocations,
  setMisallocationState,
} from "../misallocation/ledger.js";
import { PHONE_HEADER, type PhoneStatus, qrSvg } from "../phone/phone.js";
import { PlaidApiError, type PlaidGateway } from "../plaid/gateway.js";
import { type PlaidKeys, PlaidKeysRefused } from "../plaid/keys.js";
import { handlePlaidWebhook } from "../plaid/webhooks.js";
import { type PlaidWebhookVerifier, WebhookVerificationError } from "../plaid/webhookVerifier.js";
import { STYLE_IDS } from "../policy/policy.js";
import { approveProposal, listProposals } from "../policy/proposals.js";
import { readOwnerPolicy, setStyle } from "../policy/store.js";
import { listStyles } from "../policy/styles.js";
import { allocationForPage, readAllocation } from "../portfolio/allocation.js";
import { readCashElsewhere } from "../portfolio/freeToInvest.js";
import { ownerCards, removeCard } from "../products/cardWallet.js";
import { readCashHistoryReport } from "../products/cashHistory.js";
import { setDepositChoice } from "../products/depositChoices.js";
import { plaidCountries } from "../region.js";
import { readResearchReport, researchForPage } from "../research/report.js";
import type { ResearchScanner } from "../research/scan.js";
import { betterAccounts, betterBenchmark, readCardPage } from "../screens/better.js";
import type { SimpleFinClient } from "../simplefin/client.js";
import { linkSimpleFin } from "../simplefin/link.js";
import { switchAutopay } from "../spending/autopays.js";
import { filePayee, filePayment, readPayeePayments } from "../spending/payeeCategories.js";
import { readSpendingReport } from "../spending/spending.js";
import { ensurePlaidUser, linkItem, loadAccessToken } from "../sync/items.js";
import type { SyncScheduler } from "../sync/scheduler.js";
import { type AgentServers, connections } from "../tools/agentTools.js";
import { browserReportedLately, readToolReports } from "../tools/reports.js";
import {
  normalizePhone,
  readAgentRegion,
  readPhone,
  readRegion,
  setPhone,
  setShowInvestmentAmounts,
} from "../users.js";
import { addedAccountRoutes, MAX_FILE_BODY } from "./addedAccounts.js";
import {
  APP_CSS,
  APP_JS,
  FAVICON_SVG,
  ICONS,
  INDEX_HTML,
  MANIFEST,
  PAGE_BUILD,
  SERIF_WOFF2,
} from "./page.js";

/** Payees the Spending page lists under each category; an agent gets the first few. */
const PAGE_PAYEES = 60;

export const PLAID_SETUP_HINT =
  "Plaid isn't set up yet. On the Accounts page, click Add accounts, pick Plaid and paste your " +
  "free Plaid account's client ID and Production secret. docs/connect-your-accounts.md in " +
  "Tidysum's repository walks through it.";

export interface AppDeps {
  db: Db;
  plaid: PlaidGateway;
  cipher: TokenCipher;
  scheduler: SyncScheduler;
  verifier: PlaidWebhookVerifier;
  /**
   * HTTP Basic password for everything except the webhook and health endpoints. Undefined
   * means the server listens on loopback only and the admin page needs no sign-in; requests
   * must then name a loopback host, so a web page can't reach it by DNS rebinding.
   */
  adminToken?: string;
  /**
   * Whoever calls this app has already signed the person in and checked the request's host and
   * origin (`tidysum host`, decision 0045), so it asks for nothing itself. Never set it on an app
   * that is served directly.
   */
  signedIn?: boolean;
  /** Where Plaid should send webhooks, or undefined to not register one. */
  webhookUrl?: string;
  daysRequested: number;
  /** PLAID_EUROPE: Plaid Link may offer UK and EU banks to users living there. */
  plaidEurope?: boolean;
  /** Enable Banking, for UK and EU banks (decision 0011); unset when it isn't set up. */
  bankLinks?: BankLinks;
  /** SimpleFIN Bridge (decision 0013): needs no keys, so it is there unless a test leaves it out. */
  simplefin?: SimpleFinClient;
  /** Plaid's keys: without them the page asks for them (decision 0044). Unset: they are there. */
  plaidKeys?: Pick<PlaidKeys, "configured" | "save">;
  /** Wait between /link/token/get retries while a finished session's results appear; 0 = no retry. */
  linkSessionRetryMs?: number;
  /**
   * The user this admin page and /mcp act for. One admin token maps to one user; per-user
   * sign-in is the seam for a hosted, multi-user Tidysum.
   */
  userId: string;
  /** tidysum_agent pool for `userId`, for read-only views and the MCP endpoint. */
  agentDb: AgentDb;
  /** Starts investment-miner scans and imports what they produce; unset when it isn't set up. */
  research?: Pick<ResearchScanner, "start" | "status">;
  /** The owner's daily agent run (decision 0006): its last and next run, and "wake it now". */
  agentRuns?: Pick<AgentRuns, "status" | "wakeNow" | "afterApproval">;
  /**
   * Phone access (decision 0018): `matches` checks the header the phone helper adds, which lets
   * a request from the owner's phone past the loopback check; the rest serve the page's switch.
   */
  phone?: PhoneAccess;
  /**
   * The owner's agents on this computer and the MCP servers their settings list (decision 0023),
   * for the Agent page's tools. Unset: none are shown but what the agents report.
   */
  agentTools?: () => Promise<AgentServers[]>;
  /** Serve the agent MCP endpoint at /mcp, behind its own bearer token. */
  mcp?: { token: string; policy?: PolicyTools; products?: ProductTools };
  /** Product catalog for the "better accounts" view; omitted means no such view. */
  products?: ProductTools;
  /**
   * `tidysum demo`: the data is a made-up person at real banks. The page says so, and linking or removing
   * institutions is refused, so the demo is never mixed with real accounts.
   */
  demo?: boolean;
  /** One of several people on a shared server (decision 0045). */
  hosted?: {
    /** Whether the operator offers Plaid; nobody can paste keys of their own here. */
    plaid: boolean;
    /** The address they give their agent. */
    mcpUrl: string;
  };
}

export interface PhoneAccess {
  matches(header: string | undefined): boolean;
  status(): Promise<PhoneStatus>;
  turnOn(): Promise<void>;
  turnOff(): Promise<void>;
}

const PhoneAccessBody = z.object({ on: z.boolean() }).strict();
const PlaidKeysBody = z
  .object({ clientId: z.string().trim().max(200), secret: z.string().trim().max(200) })
  .strict();
const LinkTokenBody = z.object({ itemId: z.uuid().optional() }).strict();
const BankLinkBody = z
  .object({
    name: z.string().min(1).max(200),
    country: z.string().regex(/^[A-Z]{2}$/),
    itemId: z.uuid().optional(),
  })
  .strict();
const LinkSessionBody = z.object({ linkToken: z.string().min(1).max(200) }).strict();
/**
 * What Plaid Link reported when it closed on an error. Each field is forgiving: a value that isn't
 * the expected shape is left out rather than losing the whole line, which is the point of the log.
 */
const loose = (pattern: RegExp) => z.string().regex(pattern).optional().catch(undefined);
const LinkExitBody = z.object({
  repair: z.boolean().catch(false),
  errorType: loose(/^[A-Z0-9_]{1,80}$/),
  errorCode: loose(/^[A-Z0-9_]{1,80}$/),
  status: loose(/^[a-z0-9_-]{1,80}$/i),
  linkSessionId: loose(/^[a-zA-Z0-9-]{1,80}$/),
  requestId: loose(/^[a-zA-Z0-9-]{1,80}$/),
  // A bank's name can hold anything; keep it to one plain line in the log.
  institution: z
    .string()
    .transform((n) =>
      n
        .replace(/[\s\p{C}]+/gu, " ")
        .replace(/[^\p{L}\p{N} .,&'()/-]/gu, "")
        .trim()
        .slice(0, 120),
    )
    .optional()
    .catch(undefined),
});
/** A SimpleFIN setup token, or none to ask the stored access URL for banks added since. */
const SimpleFinBody = z.object({ token: z.string().trim().min(1).max(2000).optional() }).strict();
const DepositChoiceBody = z
  .object({
    productId: z
      .string()
      .regex(/^[a-z0-9-]{1,60}$/)
      .nullable(),
  })
  .strict();

const StyleBody = z
  .object({
    id: z.enum(STYLE_IDS),
    age: z.number().int().min(18).max(90).optional(),
    /** Only say what would change. */
    dryRun: z.boolean().optional(),
  })
  .strict();

const PhoneBody = z.object({ phone: z.string().max(40).nullable() }).strict();
/** The longest reason an owner gives with "No thanks", in characters. */
const REASON_MAX = 300;
const REMINDER_HELP = `Say what to do in at most ${REMINDER_WHAT_MAX} characters, and pick a day.`;
/** A reminder the owner writes on the Actions page; changing one sends only what changed. */
const ReminderBody = z
  .object({
    what: z.string().trim().min(1).max(REMINDER_WHAT_MAX),
    on: z.string().max(10),
    time: z.string().max(5),
    details: z.string().max(REMINDER_DETAILS_MAX),
  })
  .strict();
const JobBody = z.object({ job: z.string().max(MAX_JOB_LENGTH).nullable() }).strict();
// Blank clears them.
const InstructionsBody = z
  .object({
    markdown: z.string().max(MAX_INSTRUCTIONS_LENGTH),
    /** The text the editor opened with, so a decision recorded meanwhile is kept. */
    was: z.string().max(MAX_INSTRUCTIONS_LENGTH).optional(),
  })
  .strict();
const ExchangeBody = z.object({ publicToken: z.string().min(1).max(200) }).strict();
function secretMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function passwordMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  return secretMatches(decoded.slice(decoded.indexOf(":") + 1), expected);
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  return !!header?.startsWith("Bearer ") && secretMatches(header.slice(7), expected);
}

/** Answers one MCP request over HTTP. Stateless: a server of its own, closed again afterwards. */
export async function serveMcp(
  request: Request,
  server: ReturnType<typeof createTidysumMcpServer>,
): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export function createApp(deps: AppDeps) {
  const today = (deps.products?.today ??
    deps.mcp?.policy?.today ??
    (() => new Date().toISOString().slice(0, 10))) as () => string;
  const app = new Hono();

  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "https://cdn.plaid.com"],
        frameSrc: ["https://cdn.plaid.com"],
        connectSrc: ["'self'", "https://*.plaid.com"],
        imgSrc: ["'self'", "data:"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        frameAncestors: ["'none'"],
        formAction: ["'none'"],
        baseUri: ["'none'"],
      },
      referrerPolicy: "no-referrer",
    }),
  );

  app.get("/healthz", (c) => c.text("ok"));

  // Plaid authenticates itself with a signed JWT, not the admin password.
  app.post("/webhooks/plaid", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const raw = await c.req.text();
    try {
      await deps.verifier.verify(c.req.header("Plaid-Verification"), raw);
    } catch (err) {
      if (err instanceof WebhookVerificationError) {
        console.warn(`rejected Plaid webhook: ${err.message}`);
        return c.text("unauthorized", 401);
      }
      throw err;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.text("bad request", 400);
    }
    const outcome = await handlePlaidWebhook(deps.db, body, (id) => {
      void deps.scheduler.request(id);
    });
    return c.json({ outcome });
  });

  // Agents authenticate with their own token, so a leaked agent config can't reach the admin
  // page, and the admin password never sits in an agent's config. Stateless: a fresh server
  // per request, JSON responses only.
  const mcp = deps.mcp;
  if (mcp) {
    app.all("/mcp", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
      if (!bearerMatches(c.req.header("Authorization"), mcp.token)) {
        c.header("WWW-Authenticate", 'Bearer realm="Tidysum MCP"');
        return c.text("unauthorized", 401);
      }
      return serveMcp(
        c.req.raw,
        createTidysumMcpServer(deps.agentDb, mcp.policy, mcp.products, {
          research: !!deps.research,
        }),
      );
    });
  }

  // Everything below needs the admin password, or, without one, a loopback Host header or the
  // phone helper's secret (it lets in only the owner's own devices on their Tailscale network).
  const adminToken = deps.adminToken;
  const fromPhone = (c: Context) => deps.phone?.matches(c.req.header(PHONE_HEADER)) ?? false;
  app.use("*", async (c, next) => {
    if (deps.signedIn) {
      // Checked by the server in front.
    } else if (adminToken === undefined) {
      if (!isLoopbackHost(new URL(c.req.url).hostname) && !fromPhone(c)) {
        return c.text("forbidden", 403);
      }
    } else if (!passwordMatches(c.req.header("Authorization"), adminToken)) {
      c.header("WWW-Authenticate", 'Basic realm="Tidysum", charset="UTF-8"');
      return c.text("unauthorized", 401);
    }
    await next();
  });
  // Instructions are the one long thing the page sends (up to 100,000 characters, in UTF-8).
  const shortBody = bodyLimit({ maxSize: 16 * 1024 });
  const longBody = bodyLimit({ maxSize: 512 * 1024 });
  // The phone reaches the page over HTTPS at its Tailscale address; the helper passes it on as
  // plain HTTP, so its origin differs from the request URL's in the scheme alone.
  app.use(
    "/api/*",
    csrf({
      origin: (origin, c) => {
        const url = new URL(c.req.url);
        return origin === url.origin || (fromPhone(c) && origin === `https://${url.host}`);
      },
    }),
  );
  // A bank's file of transactions comes with the account it's for.
  const fileBody = bodyLimit({ maxSize: MAX_FILE_BODY });
  app.use("/api/*", (c, next) =>
    (c.req.path === "/api/instructions"
      ? longBody
      : c.req.path === "/api/accounts" || c.req.path.startsWith("/api/accounts/")
        ? fileBody
        : shortBody)(c, next),
  );

  if (deps.demo) {
    const refuse = (c: Context) =>
      c.json(
        { error: "This is the demo with a made-up person; it can't connect real accounts." },
        403,
      );
    for (const path of [
      "/api/phone",
      "/api/plaid-keys",
      "/api/link-token",
      "/api/link-sessions",
      "/api/items",
      "/api/bank-link",
      "/api/simplefin",
      "/api/accounts",
      "/api/accounts/preview",
      "/api/accounts/:id/update",
      "/api/accounts/:id/import",
      "/api/accounts/:id/remove",
    ]) {
      app.post(path, refuse);
    }
    app.post("/api/items/:id/*", refuse);
  }

  // Nothing the page fetches is kept: not by the browser, and not on a phone.
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Tidysum-Page", PAGE_BUILD);
  });

  // Phone access (decision 0018): its state for the switch on the Accounts page, and a QR code
  // of the phone's address once it is there.
  app.get("/api/phone-access", async (c) => {
    if (!deps.phone || deps.demo) return c.json({ available: false, state: "off" });
    const status = await deps.phone.status();
    return c.json({
      available: true,
      onPhone: fromPhone(c),
      ...status,
      ...(status.url
        ? { qr: `data:image/svg+xml;base64,${Buffer.from(qrSvg(status.url)).toString("base64")}` }
        : {}),
    });
  });
  app.post("/api/phone-access", async (c) => {
    const phone = deps.phone;
    if (!phone || deps.demo) return c.json({ error: "Phone access isn't available here." }, 403);
    const body = PhoneAccessBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    try {
      if (body.data.on) await phone.turnOn();
      else await phone.turnOff();
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
    return c.json(await phone.status());
  });

  app.get("/", (c) => c.html(INDEX_HTML));
  app.get("/app.js", (c) => c.body(APP_JS, 200, { "Content-Type": "text/javascript" }));
  app.get("/app.css", (c) => c.body(APP_CSS, 200, { "Content-Type": "text/css" }));
  app.get("/favicon.svg", (c) => c.body(FAVICON_SVG, 200, { "Content-Type": "image/svg+xml" }));
  app.get("/manifest.webmanifest", (c) =>
    c.body(MANIFEST, 200, { "Content-Type": "application/manifest+json" }),
  );
  for (const [path, png] of Object.entries(ICONS)) {
    app.get(path, (c) =>
      c.body(new Uint8Array(png), 200, {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=604800",
      }),
    );
  }
  app.get("/source-serif-4.woff2", (c) =>
    c.body(SERIF_WOFF2, 200, {
      "Content-Type": "font/woff2",
      "Cache-Control": "public, max-age=604800",
    }),
  );

  app.get("/api/items", async (c) => {
    const rows = await deps.db
      .select({
        id: item.id,
        source: item.source,
        institutionName: item.institutionName,
        institutionId: item.institutionId,
        status: item.status,
        statusDetail: item.statusDetail,
        lastSyncedAt: item.lastSyncedAt,
      })
      .from(item)
      .where(eq(item.userId, deps.userId))
      .orderBy(item.createdAt);
    const accounts = await accountsByItem(deps.db, deps.userId);
    // What the owner entered themselves shows its balance and day: no bank keeps it current.
    const added = await readAddedAccounts(deps.db, deps.userId);
    // Only the last digits go back to the page: enough to recognise the number.
    const phone = await readPhone(deps.db, deps.userId);
    const region = await readRegion(deps.db, deps.userId);
    return c.json({
      items: rows.map((r) => ({
        ...r,
        accounts: (accounts.get(r.id) ?? []).map((a) => {
          const e = added.get(a.id);
          return e ? { ...a, entered: { balance: e.balance, as_of: e.as_of } } : a;
        }),
      })),
      country: region.country,
      currency: region.currency,
      bankLinks: deps.bankLinks !== undefined,
      plaid: deps.plaidKeys?.configured ?? true,
      // Several people share this server: linking and connecting an agent read differently.
      ...(deps.hosted ? { hosted: { plaid: deps.hosted.plaid, mcp_url: deps.hosted.mcpUrl } } : {}),
      simplefin: deps.simplefin !== undefined,
      phoneEnding: phone ? phone.slice(-4) : null,
      // The demo's banks are real; the page says when their public rates were last checked.
      ...(deps.demo ? { demo: true, demo_checked_on: DEMO_CHECKED_ON } : {}),
    });
  });

  // The number Plaid Link pre-fills, so linking asks only for the texted code.
  app.post("/api/phone", async (c) => {
    const body = PhoneBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    if (body.data.phone === null) {
      await setPhone(deps.db, deps.userId, null);
      return c.json({ phoneEnding: null });
    }
    const phone = normalizePhone(body.data.phone);
    if (!phone) return c.json({ error: "That isn't a phone number Plaid can use." }, 400);
    await setPhone(deps.db, deps.userId, phone);
    return c.json({ phoneEnding: phone.slice(-4) });
  });

  // The two keys of the owner's Plaid account, pasted on the Accounts page. They go in and never
  // come back out: no answer, log line or error here holds them.
  app.post("/api/plaid-keys", async (c) => {
    if (!deps.plaidKeys || deps.plaidKeys.configured) {
      return c.json({ error: "Plaid is already set up." }, 409);
    }
    const body = PlaidKeysBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    try {
      await deps.plaidKeys.save(body.data.clientId, body.data.secret);
    } catch (err) {
      if (err instanceof PlaidKeysRefused) return c.json({ error: err.message }, 400);
      throw err;
    }
    console.log("plaid: keys saved from the Accounts page");
    return c.json({ ok: true });
  });

  app.post("/api/link-token", async (c) => {
    const body = LinkTokenBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    let accessToken: string | undefined;
    if (body.data.itemId) {
      const [row] = await deps.db
        .select()
        .from(item)
        .where(and(eq(item.id, body.data.itemId), eq(item.userId, deps.userId)));
      if (row?.source !== "plaid") return c.json({ error: "unknown item" }, 404);
      accessToken = await loadAccessToken(deps.db, deps.cipher, row.id);
    }
    const countries = plaidCountries(await readRegion(deps.db, deps.userId), !!deps.plaidEurope);
    if ("unavailable" in countries) {
      const error = deps.bankLinks
        ? "Plaid can't reach banks where you live. Use Link a bank, which connects through Enable Banking."
        : countries.unavailable;
      return c.json({ error }, 400);
    }
    // New links add as many institutions as the user wants in one session (one phone code).
    const plaidUserId = accessToken
      ? undefined
      : await ensurePlaidUser(deps.db, deps.plaid, deps.userId);
    const phoneNumber = await readPhone(deps.db, deps.userId);
    const linkToken = await deps.plaid.createLinkToken({
      clientUserId: deps.userId,
      ...(accessToken ? { accessToken } : {}),
      ...(plaidUserId ? { plaidUserId } : {}),
      ...(phoneNumber ? { phoneNumber } : {}),
      ...(deps.webhookUrl ? { webhookUrl: deps.webhookUrl } : {}),
      daysRequested: deps.daysRequested,
      countryCodes: countries.codes,
    });
    console.log(
      `link token: ${accessToken ? "repair" : plaidUserId ? "several institutions" : "one institution"}` +
        `${phoneNumber ? ", phone pre-filled" : ""}`,
    );
    return c.json({ linkToken, multi: plaidUserId !== undefined });
  });

  // Called by the page when a Multi-Item Link session hands off: store every Item it added.
  // Public tokens are single-use, so a repeat call finds them spent and reports the failures.
  app.post("/api/link-sessions", async (c) => {
    const body = LinkSessionBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    // Link hands off as the session ends; its results can take a moment to appear.
    let publicTokens: string[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      publicTokens = await deps.plaid.getLinkSessionPublicTokens(body.data.linkToken);
      if (publicTokens.length || !deps.linkSessionRetryMs) break;
      await new Promise((r) => setTimeout(r, deps.linkSessionRetryMs));
    }
    const itemIds: string[] = [];
    const errors: string[] = [];
    for (const publicToken of publicTokens) {
      try {
        const itemId = await linkItem(deps.db, deps.plaid, deps.cipher, deps.userId, publicToken);
        itemIds.push(itemId);
        void deps.scheduler.request(itemId);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    // Enough to tell later whether a session added several institutions or just one.
    console.log(
      `link session: ${publicTokens.length} added, ${itemIds.length} saved, ${errors.length} failed`,
    );
    return c.json({ itemIds, errors }, itemIds.length ? 201 : 200);
  });

  // Called by the page when Plaid Link closes on an error: the error happens inside Plaid's window,
  // so without this line serve.log shows only the link token and nothing of why it failed.
  app.post("/api/link-exit", async (c) => {
    const body = LinkExitBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      console.log("link exit: closed on an error the page couldn't report");
      return c.json({ error: "invalid body" }, 400);
    }
    const e = body.data;
    console.log(
      `link exit: ${!e.institution ? "no bank picked" : deps.hosted ? "a bank" : e.institution}${e.repair ? " (reconnect)" : ""}, ` +
        `${e.errorType ?? "?"}/${e.errorCode ?? "?"}` +
        `${e.status ? `, at ${e.status}` : ""}` +
        `${e.linkSessionId ? `, session ${e.linkSessionId}` : ""}` +
        `${e.requestId ? `, request ${e.requestId}` : ""}`,
    );
    return c.json({ logged: true });
  });

  app.post("/api/items", async (c) => {
    const body = ExchangeBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    const itemId = await linkItem(
      deps.db,
      deps.plaid,
      deps.cipher,
      deps.userId,
      body.data.publicToken,
    );
    void deps.scheduler.request(itemId);
    return c.json({ itemId }, 201);
  });

  // Called by the page after Link's update mode succeeds.
  app.post("/api/items/:id/repaired", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid id" }, 400);
    const updated = await deps.db
      .update(item)
      .set({ status: "active", statusDetail: null })
      .where(and(eq(item.id, id.data), eq(item.userId, deps.userId)))
      .returning({ id: item.id });
    if (updated.length === 0) return c.json({ error: "unknown item" }, 404);
    void deps.scheduler.request(id.data);
    return c.json({ ok: true });
  });

  // UK and EU banks through Enable Banking (decision 0011): pick a bank, sign in there, come back.
  app.get("/api/banks", async (c) => {
    if (!deps.bankLinks) return c.json({ error: "Enable Banking isn't set up" }, 404);
    const country = c.req.query("country") ?? (await readRegion(deps.db, deps.userId)).country;
    if (!/^[A-Z]{2}$/.test(country)) return c.json({ error: "invalid country" }, 400);
    const banks = await deps.bankLinks.listBanks(country);
    return c.json({ country, banks: banks.map((b) => ({ name: b.name, logo: b.logo })) });
  });

  app.post("/api/bank-link", async (c) => {
    if (!deps.bankLinks) return c.json({ error: "Enable Banking isn't set up" }, 404);
    const body = BankLinkBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    const { name, country, itemId } = body.data;
    const url = await deps.bankLinks.start({
      userId: deps.userId,
      bank: { name, country },
      ...(itemId ? { itemId } : {}),
      origin: new URL(c.req.url).origin,
    });
    return c.json({ url });
  });

  // The bank sends the person back here, directly or through the forwarding page.
  app.get("/enable-banking/callback", async (c) => {
    const back = (message: string) =>
      c.html(
        `<!doctype html><meta charset="utf-8"><title>Tidysum</title>` +
          `<p>${message.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`)}</p>` +
          `<p><a href="/#connections">Back to Tidysum</a></p>`,
        400,
      );
    if (!deps.bankLinks) return back("Enable Banking isn't set up.");
    const { state, code, error, error_description: why } = c.req.query();
    if (error) return back(`The bank didn't share the accounts: ${why || error}.`);
    if (!state || !code) return back("The bank sent no code back. Start the link again.");
    try {
      const itemId = await deps.bankLinks.finish(deps.db, deps.cipher, deps.userId, state, code);
      void deps.scheduler.request(itemId);
    } catch (err) {
      return back(err instanceof Error ? err.message : String(err));
    }
    return c.redirect("/#connections");
  });

  // SimpleFIN Bridge (decision 0013): the person pastes the setup token they made there.
  app.post("/api/simplefin", async (c) => {
    if (!deps.simplefin) return c.json({ error: "SimpleFIN isn't available here" }, 404);
    const body = SimpleFinBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    try {
      const banks = await linkSimpleFin(
        deps.db,
        deps.cipher,
        deps.simplefin,
        deps.userId,
        body.data.token,
      );
      for (const b of banks) void deps.scheduler.request(b.itemId);
      return c.json({ banks: banks.map((b) => ({ name: b.name, added: b.added })) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Disconnects an Item and deletes its data (decision 0002, principle 9).
  app.post("/api/items/:id/remove", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid id" }, 400);
    const [row] = await deps.db
      .select({ id: item.id })
      .from(item)
      .where(and(eq(item.id, id.data), eq(item.userId, deps.userId)));
    if (!row) return c.json({ error: "unknown item" }, 404);
    return c.json(await removeItem(deps.db, deps.plaid, deps.cipher, deps.userId, row.id, "admin"));
  });

  // Whether anything a page shows may have changed (decision 0026): a sync landed, or someone wrote
  // something (the agent, Tidysum's own passes, the owner in another tab). Every open page asks
  // every few seconds and fetches its data again only when this moves.
  app.get("/api/changes", async (c) => {
    const { rows } = await deps.agentDb.query<{ events: string | null; synced: string | null }>(
      // An agent's reads are logged too (agent.looked) but change nothing a page shows.
      `select (select id from audit_event where event <> 'agent.looked'
                order by id desc limit 1)::text as events,
              (select max(last_synced_at) from item)::text as synced`,
    );
    const r = rows[0];
    return c.json({ version: `${r?.events ?? 0}:${r?.synced ?? ""}` });
  });

  app.get("/api/proposals", async (c) => c.json(await listProposals(deps.agentDb, { limit: 50 })));
  app.get("/api/actions", async (c) => {
    // What the owner's agent finished shows as done at once, not after the next sync.
    await settleFinished(deps.db, deps.userId);
    const [actions, reminders] = await Promise.all([
      listActions(deps.agentDb, today()),
      listReminders(deps.agentDb),
    ]);
    return c.json({ ...actions, reminders });
  });
  // The owner's own reminders (decision 0046): written here or asked of their agent, with no
  // approval, since they're the one who does it.
  app.post("/api/reminders", async (c) => {
    const body = ReminderBody.partial({ time: true, details: true }).safeParse(
      await c.req.json().catch(() => null),
    );
    if (!body.success) return c.json({ error: REMINDER_HELP }, 400);
    try {
      const by = ownerWriter(deps.db, deps.userId);
      return c.json(await addReminder(deps.agentDb, by, body.data, { elsewhere: !!deps.hosted }));
    } catch (err) {
      if (err instanceof ActionRefused) return c.json({ error: err.message }, 400);
      throw err;
    }
  });
  app.post("/api/reminders/:id", async (c) => {
    const id = z.coerce.number().int().positive().safeParse(c.req.param("id"));
    const body = ReminderBody.partial().safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) return c.json({ error: REMINDER_HELP }, 400);
    try {
      const by = ownerWriter(deps.db, deps.userId);
      const change = { id: id.data, ...body.data };
      return c.json(await updateReminder(deps.agentDb, by, change, { elsewhere: !!deps.hosted }));
    } catch (err) {
      if (err instanceof ActionRefused) return c.json({ error: err.message }, 400);
      throw err;
    }
  });
  // Done, or no longer needed.
  for (const [path, status] of [
    ["done", "done"],
    ["drop", "dropped"],
  ] as const) {
    app.post(`/api/reminders/:id/${path}`, async (c) => {
      const id = z.coerce.number().int().positive().safeParse(c.req.param("id"));
      if (!id.success) return c.json({ error: "invalid id" }, 400);
      const ended = await endReminder(deps.db, deps.agentDb, deps.userId, id.data, status);
      return ended
        ? c.json({ ok: true })
        : c.json({ error: "No such reminder, or it has already ended." }, 404);
    });
  }
  // Everything the owner's agent did on one action: hand-overs, its reports, how its runs ended.
  app.get("/api/actions/:id/log", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid id" }, 400);
    return c.json({ entries: await actionLog(deps.agentDb, id.data) });
  });
  // What Tidysum, the owner and their agent did lately, and whether an agent can connect over HTTP.
  app.get("/api/activity", async (c) =>
    c.json({
      mcp: deps.mcp !== undefined,
      events: await listActivity(deps.agentDb),
      agent_seen: await lastAgentContact(deps.agentDb),
    }),
  );

  // What the owner told their agent, as it saved it, with what it did about each (decision 0006,
  // item 12). Read-only here: the owner talks to their agent in its own app. Marking one done stops
  // the agent working on it.
  app.get("/api/notes", async (c) => c.json({ notes: await listNotes(deps.agentDb) }));
  // What the owner's agent is watching for them (decision 0042), and stopping one.
  app.get("/api/watches", async (c) => c.json({ watches: await listWatches(deps.agentDb) }));
  app.post("/api/watches/:id/stop", async (c) => {
    const id = z.coerce.number().int().positive().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid id" }, 400);
    const stopped = await stopWatch(deps.db, deps.userId, id.data);
    if (!stopped) return c.json({ error: "No such watch, or it has already ended." }, 404);
    return c.json({ watches: await listWatches(deps.agentDb) });
  });
  app.post("/api/notes/:id/close", async (c) => {
    const id = z.coerce.number().int().positive().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid id" }, 400);
    const found = await closeNote(deps.db, deps.userId, id.data);
    return found ? c.json({ ok: true }) : c.json({ error: "no note with that id" }, 404);
  });

  // The owner's instructions for their agent, laid out as plain text runs, so the page never
  // renders HTML from them; the Markdown comes too, for the editor.
  app.get("/api/instructions", async (c) =>
    c.json(instructionsForPage(await readInstructions(deps.agentDb))),
  );

  app.post("/api/instructions", async (c) => {
    const body = InstructionsBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json(
        {
          error: `Instructions are at most ${MAX_INSTRUCTIONS_LENGTH.toLocaleString("en-US")} characters.`,
        },
        400,
      );
    }
    try {
      await saveEditedInstructions(deps.db, deps.userId, body.data.markdown, body.data.was);
    } catch (err) {
      if (err instanceof InstructionsTooLong) return c.json({ error: err.message }, 400);
      throw err;
    }
    return c.json({ ok: true });
  });

  // What an account is for, in the owner's words; blank clears it.
  app.post("/api/accounts/:id/job", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = JobBody.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      return c.json({ error: `A job is one line, at most ${MAX_JOB_LENGTH} characters.` }, 400);
    }
    const found = await setAccountJob(deps.db, deps.userId, id.data, body.data.job);
    return found ? c.json({ ok: true }) : c.json({ error: "no account with that id" }, 404);
  });

  app.get("/api/products", async (c) => {
    const products = deps.products;
    if (!products) return c.json({ error: "no product catalog configured" }, 404);
    const today = (products.today ?? (() => new Date().toISOString().slice(0, 10)))();
    const catalog = await products.loadCatalog();
    const compared = await compareWithSpare(deps.agentDb, catalog, today);
    const { watching } = compared;
    return c.json({
      ...compared,
      // Only what pays more: the page lists them as better accounts.
      watching: { ...watching, products: betterAccounts(watching) },
      // The rest of the owner's cash, so the page shows all of it: in brokerage accounts and IRAs.
      elsewhere: await (async () =>
        readCashElsewhere(
          deps.agentDb,
          await products.loadSecurityCatalog?.(),
          today,
          compared.accounts.map((a) => a.account_id),
        ))().catch((err) => {
        console.warn(`Couldn't read the cash outside the bank: ${loggable(err)}`);
        return null;
      }),
      // What the owner's agent said about each better account (decision 0042).
      idea_notes: await ideaNotes(deps.agentDb, catalog, watching, today),
      benchmark: betterBenchmark(await readTreasuryBenchmark(deps.agentDb), watching),
    });
  });

  app.get("/api/cash-history", async (c) => {
    const products = deps.products;
    if (!products) return c.json({ error: "no product catalog configured" }, 404);
    const today = (products.today ?? (() => new Date().toISOString().slice(0, 10)))();
    return c.json(await readCashHistoryReport(deps.agentDb, await products.loadCatalog(), today));
  });

  // By bucket only, never individual positions. Percentages, plus amounts per bucket when the
  // user turned them on.
  app.get("/api/allocation", async (c) => {
    const products = deps.products;
    if (!products) return c.json({ error: "no product catalog configured" }, 404);
    const today = (products.today ?? (() => new Date().toISOString().slice(0, 10)))();
    return c.json(
      allocationForPage(
        await readAllocation(deps.agentDb, await products.loadSecurityCatalog?.(), today),
      ),
    );
  });

  // Shows or hides money amounts on Investments, for this user.
  app.post("/api/settings/investment-amounts", async (c) => {
    const body = z.object({ show: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "expected { show: true | false }" }, 400);
    await setShowInvestmentAmounts(deps.db, deps.userId, body.data.show);
    return c.json({ show: body.data.show });
  });

  // The research sleeve and investment-miner's candidates: percentages and evidence, no dollars.
  // Only for owners who run investment-miner: without it the page shows no research section.
  app.get("/api/research", async (c) => {
    const today = (deps.products?.today ?? (() => new Date().toISOString().slice(0, 10)))();
    if (!deps.research) return c.json({ state: "off", as_of: today });
    const page = researchForPage(await readResearchReport(deps.agentDb, today));
    if (page.state === "off") return c.json(page);
    return c.json({ ...page, scan: await deps.research.status() });
  });

  // Asks investment-miner to scan now; Tidysum imports the result when the scan finishes.
  app.post("/api/research/scan", async (c) => {
    if (!deps.research) return c.json({ error: "investment-miner isn't set up" }, 404);
    const today = (deps.products?.today ?? (() => new Date().toISOString().slice(0, 10)))();
    const r = await readResearchReport(deps.agentDb, today, 1);
    if (r.state === "off") return c.json({ error: "investing is off for this user" }, 403);
    try {
      return c.json({ scan: await deps.research.start("institutional") });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  app.get("/api/cards", async (c) => {
    const loadCards = deps.products?.loadCardCatalog;
    if (!loadCards) return c.json({ error: "no card catalog configured" }, 404);
    const today = (deps.products?.today ?? (() => new Date().toISOString().slice(0, 10)))();
    const catalog = await loadCards();
    const report = await readCardPage(deps.agentDb, catalog, today);
    return c.json({
      ...report,
      // How much of their limits the owner uses, and their credit report (decision 0034).
      credit: await readCreditPicture(deps.agentDb, today, catalog).catch(() => null),
    });
  });

  // Where the money goes, and what keeps charging (decision 0018). Its findings and actions
  // come with /api/misallocations and /api/actions like every other.
  app.get("/api/spending", async (c) => {
    const today = (deps.products?.today ?? (() => new Date().toISOString().slice(0, 10)))();
    const { currency } = await readAgentRegion(deps.agentDb);
    return c.json(await readSpendingReport(deps.agentDb, today, currency, PAGE_PAYEES));
  });

  // The owner files a payee under a category, or as not spending (decision 0047).
  app.post("/api/spending/payee", async (c) => {
    const body = z
      .object({ payee: z.string().min(1).max(200), category: z.string().min(1).max(40) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "expected { payee, category }" }, 400);
    const r = await filePayee(deps.db, deps.agentDb, deps.userId, body.data, today());
    if (!r.saved) return c.json({ error: r.reason }, 409);
    return c.json(r);
  });

  // One payment of a payee, filed by itself (decision 0050), and the ones to choose from.
  app.get("/api/spending/payments", async (c) => {
    const q = z
      .object({ payee: z.string().min(1).max(200), in: z.string().min(1).max(40) })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: "expected payee and in" }, 400);
    const payments = await readPayeePayments(deps.agentDb, today(), q.data.payee, q.data.in);
    return c.json({ payments });
  });
  app.post("/api/spending/payment", async (c) => {
    const body = z
      .object({ payment: z.uuid(), category: z.string().min(1).max(40) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "expected { payment, category }" }, 400);
    const r = await filePayment(deps.db, deps.agentDb, deps.userId, body.data, today());
    if (!r.saved) return c.json({ error: r.reason }, 409);
    return c.json(r);
  });

  // The owner moves an autopay to another account (decision 0021): their pick is their yes, so
  // the action is approved at once and their agent gets to it in a few minutes. Picking the
  // account it's paid from now takes back a move that hasn't happened yet.
  app.post("/api/autopays/switch", async (c) => {
    const body = z
      .object({ merchant: z.string().min(1).max(200), to: z.uuid() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "expected { merchant, to }" }, 400);
    const day = today();
    const { currency } = await readAgentRegion(deps.agentDb);
    const report = await readSpendingReport(deps.agentDb, day, currency);
    const r = await switchAutopay(
      deps.db,
      deps.agentDb,
      deps.userId,
      report,
      {
        merchant: body.data.merchant,
        to_account_id: body.data.to,
      },
      day,
    );
    if (!r.ok) return c.json({ error: r.reason }, 409);
    const agent_at = r.action_id ? (deps.agentRuns?.afterApproval()?.toISOString() ?? null) : null;
    return c.json({ ...r, agent_at });
  });

  app.get("/api/misallocations", async (c) => {
    const products = deps.products;
    if (!products) return c.json({ error: "no product catalog configured" }, 404);
    const today = (products.today ?? (() => new Date().toISOString().slice(0, 10)))();
    const [report, ledger] = await Promise.all([
      misallocationReport(deps.agentDb, await loadCatalogs(products), today),
      listMisallocations(deps.agentDb, { state: "resolved", limit: 20 }),
    ]);
    return c.json({ ...report, resolved: ledger.misallocations, totals: ledger.totals });
  });

  for (const [path, state] of [
    ["dismiss", "dismissed"],
    ["undismiss", "open"],
  ] as const) {
    app.post(`/api/misallocations/:id/${path}`, async (c) => {
      const id = z.uuid().safeParse(c.req.param("id"));
      if (!id.success) return c.json({ error: "invalid id" }, 400);
      const done = await setMisallocationState(deps.db, deps.userId, id.data, state, "admin");
      if (!done) return c.json({ error: "no such finding in that state" }, 404);
      // Its action follows at once: withdrawn when dismissed, drafted again when restored.
      await draftActions(deps.db, deps.userId);
      return c.json({ ok: true });
    });
  }

  // The owner adds a catalog card they have, or removes one (decision 0017). Findings and
  // actions follow at once, so a card they have stops being recommended.
  const cardsChanged = async () => {
    const products = deps.products;
    if (!products) return;
    await refreshMisallocations(
      deps.db,
      deps.agentDb,
      deps.userId,
      await loadCatalogs(products),
      today(),
    );
    await draftActions(deps.db, deps.userId);
  };

  app.post("/api/cards/:id/remove", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid id" }, 400);
    let done: Awaited<ReturnType<typeof removeCard>>;
    try {
      const loadCards = deps.products?.loadCardCatalog;
      if (!loadCards) return c.json({ error: "no card catalog configured" }, 404);
      done = await removeCard(ownerCards(deps.db, deps.userId), await loadCards(), id.data);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
    await cardsChanged();
    return c.json(done);
  });

  // Accounts no link reaches, and files of transactions (decision 0048).
  const loadSecurities = deps.products?.loadSecurityCatalog;
  addedAccountRoutes(app, {
    db: deps.db,
    userId: deps.userId,
    today,
    loadSecurityCatalog: loadSecurities && (async () => loadSecurities()),
    changed: cardsChanged,
  });

  // The owner picks where a cash account's spare money goes (or clears it with null). The
  // finding and its action follow at once, so the card shows that bank's steps.
  app.post("/api/products/:accountId/choice", async (c) => {
    const products = deps.products;
    if (!products) return c.json({ error: "no product catalog configured" }, 404);
    const id = z.uuid().safeParse(c.req.param("accountId"));
    const body = DepositChoiceBody.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) return c.json({ error: "invalid request" }, 400);
    const catalogs = await loadCatalogs(products);
    if (!catalogs.deposits) return c.json({ error: "no deposit catalog configured" }, 404);
    try {
      await setDepositChoice(deps.db, catalogs.deposits, deps.userId, id.data, body.data.productId);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
    await refreshMisallocations(deps.db, deps.agentDb, deps.userId, catalogs, today());
    await draftActions(deps.db, deps.userId);
    return c.json({ ok: true });
  });

  // Money styles: every style and what picking it would change, for the Investments page.
  app.get("/api/styles", async (c) => {
    const raw = c.req.query("age");
    const age = raw && /^\d{2}$/.test(raw) ? Number(raw) : undefined;
    const current = await readOwnerPolicy(deps.db, deps.userId);
    const { country } = await readRegion(deps.db, deps.userId);
    return c.json(listStyles(current?.policy ?? null, { ...(age ? { age } : {}), country }));
  });

  // The owner picks a money style: it fills the policy's rules, then findings and actions follow
  // at once, so the Actions page reflects the new rules.
  app.post("/api/policy/style", async (c) => {
    const body = StyleBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid request" }, 400);
    const { id, age, dryRun } = body.data;
    let r: Awaited<ReturnType<typeof setStyle>>;
    try {
      r = await setStyle(deps.db, deps.userId, id, { age, dryRun });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
    if (r.applied) {
      if (deps.products) {
        const catalogs = await loadCatalogs(deps.products);
        await refreshMisallocations(deps.db, deps.agentDb, deps.userId, catalogs, today());
      }
      await draftActions(deps.db, deps.userId);
    }
    return c.json({ ok: true, applied: r.applied, changes: r.changes });
  });

  // The owner's yes. Re-checked against the rules and today's data first; nothing executes.
  app.post("/api/proposals/:id/approve", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid id" }, 400);
    // `change`: the last change to it the page showed, so nobody says yes to steps they never saw.
    const body = z
      .object({ change: z.number().int().nullable().optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "invalid change" }, 400);
    const r = await approveProposal(
      deps.db,
      deps.agentDb,
      deps.userId,
      id.data,
      today(),
      "admin",
      body.data.change ?? null,
    );
    if (r.approved) {
      // The owner's agent gets to it in a few minutes, not at tomorrow's check-in.
      const agent_at = deps.agentRuns?.afterApproval()?.toISOString() ?? null;
      return c.json({ ok: true, validation: r.validation, agent_at });
    }
    if (r.reason === "not_open") return c.json({ error: "no open proposal with that id" }, 404);
    if (r.reason === "changed") {
      return c.json({ error: "This action just changed. Look it over again, then approve." }, 409);
    }
    return c.json({ error: `Your rules block it now: ${r.validation.violations.join("; ")}` }, 409);
  });

  // The owner's other decisions on an action: done, no thanks (with an optional reason for their
  // agent), start now, withdraw approval. "Not now" is gone from the page (owner, 2026-12-11): an
  // action the owner isn't ready for just stays in the list.
  for (const [path, decision] of [
    ["done", "done"],
    ["dismiss", "dismiss"],
    ["start-now", "start_now"],
    ["unapprove", "unapprove"],
  ] as const) {
    app.post(`/api/proposals/:id/${path}`, async (c) => {
      const id = z.uuid().safeParse(c.req.param("id"));
      if (!id.success) return c.json({ error: "invalid id" }, 400);
      const body = z
        .object({ reason: z.string().max(REASON_MAX).optional() })
        .safeParse(await c.req.json().catch(() => ({})));
      if (!body.success)
        return c.json({ error: `Keep the reason under ${REASON_MAX} characters.` }, 400);
      let reason: string | null = null;
      try {
        reason = checkNote(body.data.reason);
      } catch (err) {
        if (err instanceof ActionRefused) return c.json({ error: err.message }, 409);
        throw err;
      }
      const ok = await decideAction(
        deps.db,
        deps.userId,
        id.data,
        decision,
        "admin",
        today(),
        new Date(),
        reason,
      );
      if (!ok) return c.json({ error: "no action with that id in that state" }, 404);
      if (decision === "start_now") deps.agentRuns?.afterApproval();
      return c.json({ ok: true });
    });
  }

  // Carrying an approved action out on the page itself (decision 0036): a step ticked or unticked,
  // and "can't finish" with why. For the owner doing it, and for an agent using their browser.
  app.post("/api/proposals/:id/step", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = z
      .object({ step: z.number().int().min(1).max(100), done: z.boolean() })
      .safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) return c.json({ error: "expected { step, done }" }, 400);
    return refusedAs409(c, () =>
      tickStep(deps.db, deps.agentDb, deps.userId, { id: id.data, ...body.data }),
    );
  });
  app.post("/api/proposals/:id/cant-finish", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const body = z
      .object({ note: z.string().max(2000) })
      .safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) return c.json({ error: "expected { note }" }, 400);
    return refusedAs409(c, () =>
      cantFinish(deps.db, deps.agentDb, deps.userId, { id: id.data, note: body.data.note }),
    );
  });

  // The owner's agent: when Tidysum last handed it work and next will, and waking it now.
  app.get("/api/agent", async (c) =>
    c.json(
      deps.agentRuns
        ? await deps.agentRuns.status(today())
        : {
            set_up: false,
            own_schedule: false,
            wakes_on_approval: false,
            last_wake: null,
            running: false,
            ready: 0,
            gave_up: 0,
            last: null,
            last_run: null,
            ordered: null,
            next: null,
          },
    ),
  );
  // The other tools the owner's agents have (decision 0023): from their settings on this computer
  // and what they last reported, one entry per tool, and known ones worth adding.
  app.get("/api/tools", async (c) =>
    c.json(
      connections(
        (await deps.agentTools?.()) ?? [],
        await readToolReports(deps.agentDb),
        await browserReportedLately(deps.agentDb),
      ),
    ),
  );
  // Everything the owner's agent did, newest first (decision 0020); all=1 adds Tidysum's and the
  // owner's own changes, before=<event id> pages back.
  app.get("/api/agent/log", async (c) => {
    const before = z.coerce.number().int().positive().optional().safeParse(c.req.query("before"));
    if (!before.success) return c.json({ error: "before is an event id" }, 400);
    const productNames = new Map<string, string>();
    if (deps.products) {
      const { deposits, cards } = await loadCatalogs(deps.products);
      for (const p of [...(deposits?.products ?? []), ...(cards?.cards ?? [])]) {
        productNames.set(p.id, p.name);
      }
    }
    return c.json(
      await agentLog(deps.agentDb, {
        before: before.data,
        everyone: c.req.query("all") === "1",
        productNames,
      }),
    );
  });
  app.post("/api/agent/wake", async (c) => {
    if (!deps.agentRuns) return c.json({ error: "Tidysum can't start an agent here." }, 404);
    try {
      return c.json(await deps.agentRuns.wakeNow(today()));
    } catch (err) {
      if (err instanceof ScheduleRefused) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  // The owner's own order for a list of actions, dragged into place on the Actions page.
  app.post("/api/actions/order", async (c) => {
    const body = z
      .object({ ids: z.array(z.uuid()).min(1).max(200) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "expected { ids: [action ids] }" }, 400);
    return c.json({ placed: await setActionOrder(deps.db, deps.userId, body.data.ids) });
  });

  /** A page report Tidysum refused says why, like the agent's tools do. */
  async function refusedAs409(c: Context, run: () => Promise<void>) {
    try {
      await run();
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof ActionRefused) return c.json({ error: err.message }, 409);
      throw err;
    }
  }

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    // A fresh install starts before there are any Plaid keys: say what to do, not "internal error".
    if (err instanceof PlaidApiError && err.errorCode === "PLAID_NOT_CONFIGURED") {
      return c.json({ error: PLAID_SETUP_HINT }, 409);
    }
    console.error(loggable(err));
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}
