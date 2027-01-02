import { randomBytes } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { saveNote } from "../src/actions/notes.js";
import { ScheduleRefused } from "../src/actions/schedule.js";
import { TokenCipher } from "../src/crypto/tokenCipher.js";
import { connect } from "../src/db/client.js";
import {
  account,
  appUser,
  financialPlan,
  item,
  policyVersion,
  transaction,
} from "../src/db/schema.js";
import { setInstructions } from "../src/instructions/instructions.js";
import { connectAgent, connectProposer } from "../src/mcp/agentDb.js";
import type { PhoneStatus } from "../src/phone/phone.js";
import { PlaidKeysRefused } from "../src/plaid/keys.js";
import { PlaidWebhookVerifier } from "../src/plaid/webhookVerifier.js";
import { type AppDeps, createApp } from "../src/server/app.js";
import { linkItem } from "../src/sync/items.js";
import { SyncScheduler } from "../src/sync/scheduler.js";
import { createUser } from "../src/users.js";
import { checking, FakePlaid, page, txn } from "./fakePlaid.js";
import { ownerUserId } from "./users.js";
import { webhookSigner } from "./webhookSigner.js";

const h = connect(inject("databaseUrl"));
const { db } = h;
const cipher = new TokenCipher(randomBytes(32).toString("base64"));
const ADMIN = "correct horse battery staple 0123456789";
const auth = { Authorization: `Basic ${Buffer.from(`owner:${ADMIN}`).toString("base64")}` };
const json = { ...auth, "Content-Type": "application/json", Origin: "http://localhost" };

const userId = await ownerUserId(db);
const agentDb = connectAgent(inject("databaseUrl"), userId);
afterAll(async () => {
  await agentDb.end();
  await h.close();
});
// Routes start syncs in the background; one still running when the next test truncates its
// tables deadlocks the TRUNCATE, so let every test's syncs finish first.
const schedulers: SyncScheduler[] = [];
beforeEach(async () => {
  await Promise.all(schedulers.splice(0).map((s) => s.idle()));
  await db.execute(sql`TRUNCATE item, security CASCADE`);
  await db.update(appUser).set({ plaidUserId: null, phoneNumber: null });
});

function setup({
  open = false,
  user = userId,
  agent = agentDb,
  plaidEurope = false,
  agentRuns = undefined as AppDeps["agentRuns"],
  phone = undefined as AppDeps["phone"],
  research = undefined as AppDeps["research"],
  plaidKeys = undefined as AppDeps["plaidKeys"],
} = {}) {
  const plaid = new FakePlaid();
  plaid.accounts = [checking("100.00")];
  const signer = webhookSigner();
  plaid.webhookKeys.set(signer.kid, signer.key);
  const scheduler = new SyncScheduler(db, plaid, cipher);
  schedulers.push(scheduler);
  const app = createApp({
    db,
    plaid,
    cipher,
    scheduler,
    verifier: new PlaidWebhookVerifier(plaid),
    adminToken: open ? undefined : ADMIN,
    webhookUrl: "https://tidysum.example/webhooks/plaid",
    daysRequested: 730,
    plaidEurope,
    userId: user,
    agentDb: agent,
    ...(agentRuns ? { agentRuns } : {}),
    ...(phone ? { phone } : {}),
    ...(research ? { research } : {}),
    ...(plaidKeys ? { plaidKeys } : {}),
  });
  return { plaid, app, scheduler, signer };
}

describe("accounts the owner adds", () => {
  const today = new Date().toISOString().slice(0, 10);
  // biome-ignore lint/suspicious/noExplicitAny: what a route answers is checked below.
  const read = async (res: Response) => (await res.json()) as any;
  const posts = (app: ReturnType<typeof setup>["app"]) => (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: json, body: JSON.stringify(body) });

  it("are added, shown with their balance's day, updated and removed from the page", async () => {
    const { app } = setup();
    const post = posts(app);
    expect((await app.request("/api/accounts", { method: "POST", body: "{}" })).status).toBe(401);
    const kinds = await read(await app.request("/api/account-kinds", { headers: auth }));
    expect(kinds.kinds.map((k: { id: string }) => k.id)).toContain("mortgage");

    const bad = await post("/api/accounts", { kind: "savings", balance: "5", as_of: today });
    expect(bad.status).toBe(400);
    expect((await read(bad)).error).toMatch(/Say where it is/);
    expect((await post("/api/accounts", { kind: "savings" })).status).toBe(400);

    const made = await post("/api/accounts", {
      kind: "savings",
      institution: "Hometown Credit Union",
      balance: "1,250.50",
      as_of: today,
    });
    expect(made.status).toBe(200);
    const { account_id } = await read(made);
    const shown = await read(await app.request("/api/items", { headers: auth }));
    expect(shown.items).toMatchObject([
      { source: "csv", accounts: [{ entered: { balance: "1250.50", as_of: today } }] },
    ]);

    const up = await post(`/api/accounts/${account_id}/update`, { balance: "1300" });
    expect(up.status).toBe(200);
    const entered = await app.request(`/api/accounts/${account_id}/entered`, { headers: auth });
    expect(await entered.json()).toMatchObject({ kind: "savings", balance: "1300.00" });
    expect((await post(`/api/accounts/${account_id}/remove`, {})).status).toBe(200);
    expect((await post(`/api/accounts/${account_id}/remove`, {})).status).toBe(404);
    expect(await db.select().from(item)).toHaveLength(0);
  });

  it("takes a big file of transactions, and says what's in it before saving", async () => {
    const { app } = setup();
    const row = `${today},${"SHOP ".repeat(20)},-1.00`;
    const text = ["Date,Description,Amount", ...Array(4000).fill(row)].join("\n");
    const res = await posts(app)("/api/accounts/preview", { kind: "checking", file: { text } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ add: 4000, out: "4000.00", from: today });
    expect(await db.select().from(account)).toHaveLength(0);
  });

  it("is someone's own: another person's account can't be read or changed", async () => {
    const { app } = setup();
    const other = await createUser(db, "someone-else");
    const made = await posts(setup({ user: other }).app)("/api/accounts", {
      kind: "vehicle",
      balance: "9000",
      as_of: today,
    });
    const { account_id } = await read(made);
    const post = posts(app);
    expect((await post(`/api/accounts/${account_id}/update`, { balance: "1" })).status).toBe(400);
    expect((await post(`/api/accounts/${account_id}/remove`, {})).status).toBe(404);
    const entered = await app.request(`/api/accounts/${account_id}/entered`, { headers: auth });
    expect(entered.status).toBe(404);
  });
});

describe("the owner's reminders", () => {
  it("are added and changed from the page, and refused in words", async () => {
    const { app } = setup();
    const post = (path: string, body: unknown, headers: Record<string, string> = json) =>
      app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
    const on = new Date(Date.now() + 5 * 86_400_000).toLocaleDateString("sv-SE");
    const res = await post("/api/reminders", { what: " Call the bank ", on, time: "15:00" });
    expect(res.status).toBe(200);
    const r = (await res.json()) as { id: number };
    expect(r).toMatchObject({ what: "Call the bank", on, time: "15:00", state: "scheduled" });
    const changed = await post(`/api/reminders/${r.id}`, { details: "1-800-555-0100" });
    expect(await changed.json()).toMatchObject({ on, time: "15:00", details: "1-800-555-0100" });
    for (const [path, body, error] of [
      ["/api/reminders", { what: "", on }, /what to do/],
      ["/api/reminders", { what: "No day" }, /pick a day/],
      ["/api/reminders", { what: "Too late", on: "2020-01-01" }, /already passed/],
      ["/api/reminders", { what: "No such day", on: "2099-02-31" }, /must be a day/],
      ["/api/reminders", { what: "Call the bank", on }, /already have that reminder/],
      ["/api/reminders", { what: "Close account 12345678", on }, /account numbers/],
      [`/api/reminders/${r.id}`, { status: "done" }, /what to do/],
    ] as const) {
      const bad = await post(path, body);
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toMatch(error);
    }
    expect((await post("/api/reminders", { what: "Hi", on }, {})).status).toBe(401);
    expect((await post(`/api/reminders/${r.id}/done`, {})).status).toBe(200);
    expect((await post(`/api/reminders/${r.id}`, { on })).status).toBe(400);
  });
});

describe("admin auth", () => {
  it("rejects requests without the admin password", async () => {
    const { app } = setup();
    for (const path of ["/", "/app.js", "/app.css", "/api/items"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(401);
    }
    const wrong = { Authorization: `Basic ${Buffer.from("owner:nope").toString("base64")}` };
    expect((await app.request("/api/items", { headers: wrong })).status).toBe(401);
  });

  it("serves the page with a strict CSP when authenticated", async () => {
    const { app } = setup();
    const res = await app.request("/", { headers: auth });
    expect(res.status).toBe(200);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("script-src 'self' https://cdn.plaid.com");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("serves the heading font from the app itself, with no outside request", async () => {
    const { app } = setup();
    const css = await (await app.request("/app.css", { headers: auth })).text();
    expect(css).toContain('url("source-serif-4.woff2")');
    const res = await app.request("/source-serif-4.woff2", { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("font/woff2");
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(10_000);
  });

  it("serves the research sleeve behind the admin password, with no dollar amounts", async () => {
    const research = {
      status: async () => ({ state: "idle" as const, last: null }),
      start: async () => ({ state: "running" as const }),
    } as unknown as NonNullable<AppDeps["research"]>;
    const { app } = setup({ research });
    expect((await app.request("/api/research")).status).toBe(401);
    const body = (await (await app.request("/api/research", { headers: auth })).json()) as {
      note: string;
    };
    expect(body).toMatchObject({ state: "no_runs", lists: [], read: false, stale: true });
    expect(body.note).toMatch(/research evidence, not target weights/);
    expect(body).toHaveProperty("scan.state", "idle");
  });

  it("leaves the research section out for owners without investment-miner", async () => {
    const { app } = setup();
    const res = await app.request("/api/research", { headers: auth });
    expect(await res.json()).toEqual({ state: "off", as_of: expect.any(String) });
    expect(
      (await app.request("/api/research/scan", { method: "POST", headers: json, body: "{}" }))
        .status,
    ).toBe(404);
  });

  it("serves and saves the owner's instructions as the text they wrote", async () => {
    const { app } = setup();
    expect((await app.request("/api/instructions")).status).toBe(401);
    expect(await (await app.request("/api/instructions", { headers: auth })).json()).toEqual({
      state: "none",
    });
    await setInstructions(db, userId, "# Plan\n\n- **Save** 20%");
    try {
      const body = await (await app.request("/api/instructions", { headers: auth })).json();
      expect(body).toEqual({
        state: "ready",
        updated_at: expect.any(String),
        // The page only ever puts it in a text node or a textarea's value, never HTML.
        markdown: "# Plan\n\n- **Save** 20%",
      });

      const save = (markdown: string) =>
        app.request("/api/instructions", {
          method: "POST",
          headers: json,
          body: JSON.stringify({ markdown }),
        });
      // Longer than every other body the page sends, and still accepted.
      const long = `## Rules\n\n${"- Keep it simple.\n".repeat(2000)}`;
      expect((await save(long)).status).toBe(200);
      const [row] = await db.select().from(financialPlan).where(eq(financialPlan.userId, userId));
      expect(row?.markdown).toBe(long.trim());
      expect((await save("x".repeat(100_001))).status).toBe(400);
      expect((await save("  ")).status).toBe(200);
      expect(await (await app.request("/api/instructions", { headers: auth })).json()).toEqual({
        state: "none",
      });
    } finally {
      await db.delete(financialPlan);
    }
  });

  it("lists each connection's accounts with their jobs, and saves a job", async () => {
    const { app, scheduler } = setup();
    const linked = await app.request("/api/items", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ publicToken: "public-sandbox-1" }),
    });
    expect(linked.status).toBe(201);
    await scheduler.idle();
    const read = async () =>
      (await (await app.request("/api/items", { headers: auth })).json()) as {
        items: {
          accounts: { id: string; name: string; job: string | null; jobBy: string | null }[];
        }[];
      };
    const accounts = (await read()).items[0]?.accounts ?? [];
    const [first] = accounts;
    if (!first) throw new Error("no account synced");
    expect(first.job).toBeNull();

    const setJob = (id: string, job: string | null) =>
      app.request(`/api/accounts/${id}/job`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ job }),
      });
    expect((await setJob(first.id, "  Bills   and the paycheck ")).status).toBe(200);
    expect((await read()).items[0]?.accounts[0]).toMatchObject({
      job: "Bills and the paycheck",
      jobBy: "owner",
    });
    expect((await setJob(first.id, "x".repeat(201))).status).toBe(400);
    expect((await setJob("00000000-0000-4000-8000-000000000000", "Nope")).status).toBe(404);
    expect((await setJob(first.id, "")).status).toBe(200);
    const [row] = await db
      .select({ job: account.job, jobBy: account.jobBy })
      .from(account)
      .where(eq(account.id, first.id));
    // Cleared: back to the agent to fill in.
    expect(row).toEqual({ job: null, jobBy: null });
  });

  it("needs no password without an admin token, but only for a loopback Host", async () => {
    const { app } = setup({ open: true });
    for (const host of ["localhost", "127.0.0.1:8080", "[::1]:8080"]) {
      const res = await app.request(`http://${host}/api/items`);
      expect(res.status, host).toBe(200);
    }
    // A DNS-rebinding page reaches 127.0.0.1 under its own name; refuse it.
    const rebound = await app.request("http://evil.example/api/items");
    expect(rebound.status).toBe(403);
    const post = await app.request("http://127.0.0.1:8080/api/link-token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:8080" },
      body: "{}",
    });
    expect(post.status).toBe(200);
  });

  it("leaves the health check open", async () => {
    const { app } = setup();
    expect((await app.request("/healthz")).status).toBe(200);
  });
});

describe("linking", () => {
  it("creates a multi-institution Link token with max history and the webhook URL", async () => {
    const { app, plaid } = setup();
    const res = await app.request("/api/link-token", { method: "POST", headers: json, body: "{}" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ linkToken: "link-token-1", multi: true });
    expect(plaid.linkTokenRequests).toEqual([
      {
        webhookUrl: "https://tidysum.example/webhooks/plaid",
        daysRequested: 730,
        clientUserId: userId,
        plaidUserId: "plaid-user-1",
        countryCodes: ["US"],
      },
    ]);
    // The Plaid user is created once and reused.
    await app.request("/api/link-token", { method: "POST", headers: json, body: "{}" });
    expect(plaid.createdUsers).toEqual([userId]);
    expect(plaid.linkTokenRequests[1]?.plaidUserId).toBe("plaid-user-1");
  });

  it("saves a phone number for Link to pre-fill and shows only its last digits", async () => {
    const { app, plaid } = setup();
    const save = (phone: string | null) =>
      app.request("/api/phone", { method: "POST", headers: json, body: JSON.stringify({ phone }) });
    expect((await save("12345")).status).toBe(400);
    const saved = await save("(415) 555-0123");
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ phoneEnding: "0123" });
    const items = (await (await app.request("/api/items", { headers: auth })).json()) as {
      phoneEnding: string | null;
    };
    expect(items.phoneEnding).toBe("0123");
    expect(JSON.stringify(items)).not.toContain("415");

    await app.request("/api/link-token", { method: "POST", headers: json, body: "{}" });
    expect(plaid.linkTokenRequests[0]?.phoneNumber).toBe("+14155550123");

    expect(await (await save(null)).json()).toEqual({ phoneEnding: null });
    await app.request("/api/link-token", { method: "POST", headers: json, body: "{}" });
    expect(plaid.linkTokenRequests[1]?.phoneNumber).toBeUndefined();
  });

  it("falls back to one institution per session when Plaid has no user for us", async () => {
    const { app, plaid } = setup();
    plaid.userCreateError = new Error("user APIs not enabled");
    const res = await app.request("/api/link-token", { method: "POST", headers: json, body: "{}" });
    expect(await res.json()).toEqual({ linkToken: "link-token-1", multi: false });
    expect(plaid.linkTokenRequests[0]?.plaidUserId).toBeUndefined();
  });

  it("offers banks from where the user lives, and says so where Plaid's free plan can't reach", async () => {
    // Users of their own, so other test files reading the owner's country never see these.
    const ca = await createUser(db, "Canada link test", false, "CA");
    const uk = await createUser(db, "UK link test", false, "GB");
    const agents = [
      connectAgent(inject("databaseUrl"), ca),
      connectAgent(inject("databaseUrl"), uk),
    ];
    try {
      const link = (app: ReturnType<typeof setup>["app"]) =>
        app.request("/api/link-token", { method: "POST", headers: json, body: "{}" });
      const canada = setup({ user: ca, agent: agents[0] });
      expect((await link(canada.app)).status).toBe(200);
      expect(canada.plaid.linkTokenRequests[0]?.countryCodes).toEqual(["CA", "US"]);

      const britain = setup({ user: uk, agent: agents[1] });
      const refused = await link(britain.app);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toContain("United Kingdom");
      expect(britain.plaid.linkTokenRequests).toHaveLength(0);

      const europe = setup({ user: uk, agent: agents[1], plaidEurope: true });
      expect((await link(europe.app)).status).toBe(200);
      expect(europe.plaid.linkTokenRequests[0]?.countryCodes).toEqual(["GB"]);
    } finally {
      await Promise.all(agents.map((a) => a.end()));
      await db.delete(appUser).where(inArray(appUser.id, [ca, uk]));
    }
  });

  it("stores every institution a Link session added", async () => {
    const { app, plaid, scheduler } = setup();
    plaid.linkSessionTokens.set("link-token-9", ["public-a", "public-b"]);
    const post = () =>
      app.request("/api/link-sessions", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ linkToken: "link-token-9" }),
      });
    const res = await post();
    expect(res.status).toBe(201);
    const body = (await res.json()) as { itemIds: string[]; errors: string[] };
    expect(body.itemIds).toHaveLength(2);
    expect(body.errors).toEqual([]);
    await scheduler.idle();
    const rows = await db.select().from(item);
    expect(rows.map((r) => r.plaidItemId).sort()).toEqual(["plaid-public-a", "plaid-public-b"]);
    expect(rows.every((r) => r.userId === userId)).toBe(true);
    // Calling again doesn't duplicate anything.
    await post();
    expect(await db.select().from(item)).toHaveLength(2);
  });

  it("logs why Plaid Link closed, as one plain line", async () => {
    const { app } = setup();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      const post = (body: unknown) =>
        app.request("/api/link-exit", {
          method: "POST",
          headers: json,
          body: JSON.stringify(body),
        });
      const res = await post({
        repair: true,
        errorType: "API_ERROR",
        errorCode: "INTERNAL_SERVER_ERROR",
        status: "requires_credentials",
        institution: "Principal\nFinancial® Group",
        linkSessionId: "abc-123",
        requestId: "Req123",
      });
      expect(res.status).toBe(200);
      expect(lines).toEqual([
        "link exit: Principal Financial Group (reconnect), API_ERROR/INTERNAL_SERVER_ERROR, " +
          "at requires_credentials, session abc-123, request Req123",
      ]);
      // A value of the wrong shape is left out; the rest of the line still gets logged.
      expect(
        (await post({ repair: false, errorType: "API_ERROR", errorCode: "bad\ncode" })).status,
      ).toBe(200);
      expect(lines[1]).toBe("link exit: no bank picked, API_ERROR/?");
      expect((await post("nope")).status).toBe(400);
      expect(lines[2]).toBe("link exit: closed on an error the page couldn't report");
    } finally {
      spy.mockRestore();
    }
  });

  it("exchanges a public token, stores the item and syncs it", async () => {
    const { app, plaid, scheduler } = setup();
    plaid.onSync(null, page({ added: [txn("t1", "5.00")], nextCursor: "c1" }));
    const res = await app.request("/api/items", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ publicToken: "public-abc" }),
    });
    expect(res.status).toBe(201);
    await scheduler.idle();
    expect(await db.select().from(transaction)).toHaveLength(1);
  });

  it("removes an item: revoked at Plaid, gone from the list", async () => {
    const { app, plaid } = setup();
    const itemId = await linkItem(db, plaid, cipher, userId, "public-rm");
    const remove = (id: string) =>
      app.request(`/api/items/${id}/remove`, { method: "POST", headers: json, body: "{}" });
    const res = await remove(itemId);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accounts: 0, proposals_deleted: 0 });
    expect(plaid.removed).toEqual(["access-public-rm"]);
    expect(await db.select().from(item).where(eq(item.id, itemId))).toEqual([]);
    expect((await remove(itemId)).status).toBe(404);
  });

  it("opens update mode with the item's own token for a broken item", async () => {
    const { app, plaid } = setup();
    const itemId = await linkItem(db, plaid, cipher, userId, "public-1");
    const res = await app.request("/api/link-token", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ itemId }),
    });
    expect(res.status).toBe(200);
    expect(plaid.linkTokenRequests[0]?.accessToken).toBe("access-public-1");
  });

  it("rejects cross-site form posts", async () => {
    const { app } = setup();
    const res = await app.request("/api/items", {
      method: "POST",
      headers: {
        ...auth,
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: "publicToken=x",
    });
    expect(res.status).toBe(403);
  });
});

describe("money styles", () => {
  it("lists styles and lets the owner pick one, previewing first", async () => {
    // A user of its own: other files' proposals point at the owner's policy versions.
    const [user] = await db
      .insert(appUser)
      .values({ displayName: "Styles test" })
      .returning({ id: appUser.id });
    if (!user) throw new Error("no user");
    const agent = connectAgent(inject("databaseUrl"), user.id);
    const versions = () => db.select().from(policyVersion).where(eq(policyVersion.userId, user.id));
    try {
      const { app } = setup({ user: user.id, agent });
      expect((await app.request("/api/styles")).status).toBe(401);
      const list = (await (await app.request("/api/styles?age=35", { headers: auth })).json()) as {
        current: unknown;
        styles: { id: string }[];
      };
      expect(list.current).toBeNull();
      expect(list.styles.map((s) => s.id)).toContain("index_and_chill");
      const post = (body: unknown) =>
        app.request("/api/policy/style", {
          method: "POST",
          headers: json,
          body: JSON.stringify(body),
        });
      const preview = await (await post({ id: "early_retirement", dryRun: true })).json();
      expect(preview).toMatchObject({ applied: false });
      expect(await versions()).toEqual([]);
      expect((await post({ id: "index_and_chill" })).status).toBe(400);
      expect((await post({ id: "nope" })).status).toBe(400);
      expect(await (await post({ id: "index_and_chill", age: 35 })).json()).toMatchObject({
        applied: true,
      });
      expect(await versions()).toHaveLength(1);
      const now = (await (await app.request("/api/styles", { headers: auth })).json()) as {
        current: unknown;
      };
      expect(now.current).toMatchObject({ id: "index_and_chill", age: 35, tweaks: [] });
    } finally {
      await agent.end();
    }
  });
});

describe("action order", () => {
  it("keeps the order the owner drags actions into, and refuses anything but action ids", async () => {
    const { app } = setup();
    const order = (body: unknown) =>
      app.request("/api/actions/order", {
        method: "POST",
        headers: json,
        body: JSON.stringify(body),
      });
    expect((await order({ ids: ["not-an-id"] })).status).toBe(400);
    expect((await order({ ids: [] })).status).toBe(400);
    // An id that isn't one of the owner's open actions places nothing.
    const res = await order({ ids: [crypto.randomUUID()] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ placed: 0 });
  });
});

describe("the owner's agent", () => {
  it("says when it ran and runs next, and wakes it on the owner's word", async () => {
    expect((await setup().app.request("/api/agent")).status).toBe(401);
    const none = await setup().app.request("/api/agent", { headers: auth });
    expect(await none.json()).toEqual({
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
    });
    const status = {
      set_up: true,
      own_schedule: false,
      wakes_on_approval: false,
      last_wake: null,
      running: false,
      ready: 2,
      gave_up: 0,
      last: { at: "2026-12-02T14:05:00.000Z", actions: 2, by: "tidysum" as const },
      last_run: null,
      ordered: null,
      next: "2026-12-03T14:05:00.000Z",
    };
    let ready = 2;
    const { app } = setup({
      agentRuns: {
        afterApproval: () => null,
        status: async () => status,
        wakeNow: async () => {
          if (!ready) throw new ScheduleRefused("Nothing is ready for your agent right now.");
          const started = ready;
          ready = 0;
          return { started };
        },
      },
    });
    expect(await (await app.request("/api/agent", { headers: auth })).json()).toEqual(status);
    const wake = () =>
      app.request("/api/agent/wake", { method: "POST", headers: json, body: "{}" });
    const first = await wake();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ started: 2 });
    const again = await wake();
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "Nothing is ready for your agent right now." });
  });

  it("shows what it did on one action", async () => {
    const { app } = setup();
    expect((await app.request(`/api/actions/${crypto.randomUUID()}/log`)).status).toBe(401);
    const bad = await app.request("/api/actions/nope/log", { headers: auth });
    expect(bad.status).toBe(400);
    const none = await app.request(`/api/actions/${crypto.randomUUID()}/log`, { headers: auth });
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ entries: [] });
  });

  it("takes a ticked step and a can't-finish from the page, and says why it refuses one", async () => {
    const { app } = setup();
    const post = (path: string, body: unknown) =>
      app.request(path, { method: "POST", headers: json, body: JSON.stringify(body) });
    const id = crypto.randomUUID();
    expect((await post(`/api/proposals/${id}/step`, { step: 0, done: true })).status).toBe(400);
    expect((await post(`/api/proposals/${id}/step`, { step: 1 })).status).toBe(400);
    expect((await post("/api/proposals/nope/cant-finish", { note: "x" })).status).toBe(400);
    const missing = await post(`/api/proposals/${id}/step`, { step: 1, done: true });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ error: `No action with id ${id}.` });
    const why = await post(`/api/proposals/${id}/cant-finish`, { note: "The rate changed" });
    expect(why.status).toBe(409);
  });

  it("shows what the owner told their agent, and lets them mark it done", async () => {
    const user = await createUser(db, "Notes route test");
    const agent = connectAgent(inject("databaseUrl"), user);
    const proposer = connectProposer(inject("databaseUrl"), user);
    try {
      const { app } = setup({ user, agent });
      expect((await app.request("/api/notes")).status).toBe(401);
      expect(await (await app.request("/api/notes", { headers: auth })).json()).toEqual({
        notes: [],
      });
      const note = await saveNote(
        agent,
        proposer,
        { text: "My rent goes up in March." },
        "mcp:claude-code",
      );
      const { notes } = (await (await app.request("/api/notes", { headers: auth })).json()) as {
        notes: { id: number; open: boolean; saved_by: string }[];
      };
      expect(notes).toMatchObject([{ id: note.id, open: true, saved_by: "mcp:claude-code" }]);
      // Notes come from the agent, not the page.
      const post = await app.request("/api/notes", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ text: "hi" }),
      });
      expect(post.status).toBe(404);

      const close = (id: unknown, on = app) =>
        on.request(`/api/notes/${id}/close`, { method: "POST", headers: json, body: "{}" });
      expect((await close("nope")).status).toBe(400);
      expect((await close(note.id + 1_000_000)).status).toBe(404);
      // Another user's page can't see or close it.
      const { app: theirs } = setup();
      const seen = (await (await theirs.request("/api/notes", { headers: auth })).json()) as {
        notes: { id: number }[];
      };
      expect(seen.notes.map((n) => n.id)).not.toContain(note.id);
      expect((await close(note.id, theirs)).status).toBe(404);
      expect((await close(note.id)).status).toBe(200);
      const after = (await (await app.request("/api/notes", { headers: auth })).json()) as {
        notes: { open: boolean; done: boolean }[];
      };
      expect(after.notes).toMatchObject([{ open: false, done: true }]);
    } finally {
      await agent.end();
      await proposer.end();
    }
  });
});

describe("investment amounts", () => {
  it("turns amounts on and off for the session user only", async () => {
    const { app } = setup();
    const other = await createUser(db, "Someone else");
    const shown = async (id: string) =>
      (
        await db
          .select({ show: appUser.showInvestmentAmounts })
          .from(appUser)
          .where(eq(appUser.id, id))
      )[0]?.show;
    const post = (body: unknown) =>
      app.request("/api/settings/investment-amounts", {
        method: "POST",
        headers: json,
        body: JSON.stringify(body),
      });
    try {
      expect(await shown(userId)).toBe(false);
      expect((await post({ show: "yes" })).status).toBe(400);
      const res = await post({ show: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ show: true });
      expect(await shown(userId)).toBe(true);
      expect(await shown(other)).toBe(false);
      await post({ show: false });
      expect(await shown(userId)).toBe(false);
    } finally {
      await db.update(appUser).set({ showInvestmentAmounts: false }).where(eq(appUser.id, userId));
      await db.delete(appUser).where(eq(appUser.id, other));
    }
  });
});

describe("Plaid webhooks", () => {
  async function post(app: ReturnType<typeof setup>["app"], body: object, jwt?: string) {
    const raw = JSON.stringify(body);
    return app.request("/webhooks/plaid", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(jwt ? { "Plaid-Verification": jwt } : {}),
      },
      body: raw,
    });
  }

  it("rejects unsigned webhooks without touching the item", async () => {
    const { app, plaid } = setup();
    const itemId = await linkItem(db, plaid, cipher, userId, "public-1");
    const res = await post(app, {
      webhook_type: "ITEM",
      webhook_code: "ERROR",
      item_id: "plaid-item-1",
      error: { error_code: "ITEM_LOGIN_REQUIRED" },
    });
    expect(res.status).toBe(401);
    const [row] = await db.select().from(item).where(eq(item.id, itemId));
    expect(row?.status).toBe("active");
  });

  it("marks an item for re-link on a signed ITEM_LOGIN_REQUIRED error", async () => {
    const { app, plaid, signer } = setup();
    const itemId = await linkItem(db, plaid, cipher, userId, "public-1");
    const body = {
      webhook_type: "ITEM",
      webhook_code: "ERROR",
      item_id: "plaid-item-1",
      error: { error_code: "ITEM_LOGIN_REQUIRED" },
    };
    const res = await post(
      app,
      body,
      signer.signJwt(JSON.stringify(body), { iat: Math.floor(Date.now() / 1000) }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "status_updated" });
    const [row] = await db.select().from(item).where(eq(item.id, itemId));
    expect(row).toMatchObject({ status: "relink_required", statusDetail: "ITEM_LOGIN_REQUIRED" });
  });

  it("syncs on SYNC_UPDATES_AVAILABLE", async () => {
    const { app, plaid, signer, scheduler } = setup();
    await linkItem(db, plaid, cipher, userId, "public-1");
    plaid.onSync(null, page({ added: [txn("t1", "5.00")], nextCursor: "c1" }));
    const body = {
      webhook_type: "TRANSACTIONS",
      webhook_code: "SYNC_UPDATES_AVAILABLE",
      item_id: "plaid-item-1",
    };
    const res = await post(
      app,
      body,
      signer.signJwt(JSON.stringify(body), { iat: Math.floor(Date.now() / 1000) }),
    );
    expect(await res.json()).toEqual({ outcome: "sync_requested" });
    await scheduler.idle();
    expect(await db.select().from(transaction)).toHaveLength(1);
  });

  it("ignores webhooks for unknown items", async () => {
    const { app, signer } = setup();
    const body = {
      webhook_type: "TRANSACTIONS",
      webhook_code: "SYNC_UPDATES_AVAILABLE",
      item_id: "nope",
    };
    const res = await post(
      app,
      body,
      signer.signJwt(JSON.stringify(body), { iat: Math.floor(Date.now() / 1000) }),
    );
    expect(await res.json()).toEqual({ outcome: "ignored" });
  });
});

describe("phone access (decision 0018)", () => {
  const SECRET = "a".repeat(43);
  const fakePhone = (status: PhoneStatus = { state: "off" }) => {
    const calls: string[] = [];
    let current = status;
    const phone: NonNullable<AppDeps["phone"]> = {
      matches: (header) => header === SECRET,
      status: async () => current,
      turnOn: async () => {
        calls.push("on");
        current = { state: "needs_login", signInUrl: "https://login.tailscale.com/a/abc" };
      },
      turnOff: async () => {
        calls.push("off");
        current = { state: "off" };
      },
    };
    return { phone, calls };
  };
  const PHONE = "http://tidysum.example.ts.net";

  it("lets the phone helper in under the phone's address, and nobody else", async () => {
    const { app } = setup({ open: true, phone: fakePhone().phone });
    expect(
      (await app.request(`${PHONE}/api/items`, { headers: { "X-Tidysum-Phone": SECRET } })).status,
    ).toBe(200);
    expect((await app.request(`${PHONE}/api/items`)).status).toBe(403);
    expect(
      (await app.request(`${PHONE}/api/items`, { headers: { "X-Tidysum-Phone": "b".repeat(43) } }))
        .status,
    ).toBe(403);
    // The webhook and agent endpoints keep their own checks; the header opens nothing more.
    expect((await app.request("http://evil.example/api/items")).status).toBe(403);
  });

  it("takes the phone's https origin for posts that come through the helper", async () => {
    const { app } = setup({ open: true, phone: fakePhone().phone });
    const post = (headers: Record<string, string>) =>
      app.request(`${PHONE}/api/phone`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", ...headers },
        body: JSON.stringify({ phone: null }),
      });
    expect(
      (await post({ "X-Tidysum-Phone": SECRET, Origin: "https://tidysum.example.ts.net" })).status,
    ).not.toBe(403);
    expect((await post({ "X-Tidysum-Phone": SECRET, Origin: "https://evil.example" })).status).toBe(
      403,
    );
  });

  it("shows the switch's state and a QR code of the address once it's ready", async () => {
    const { app } = setup({
      open: true,
      phone: fakePhone({ state: "running", url: "https://tidysum.example.ts.net", owner: "o@x" })
        .phone,
    });
    const res = await app.request("http://127.0.0.1:8080/api/phone-access");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { qr?: string };
    expect(body).toMatchObject({ available: true, onPhone: false, state: "running", owner: "o@x" });
    expect(body.qr).toMatch(/^data:image\/svg\+xml;base64,/);
    const fromPhone = (await (
      await app.request(`${PHONE}/api/phone-access`, { headers: { "X-Tidysum-Phone": SECRET } })
    ).json()) as { onPhone: boolean };
    expect(fromPhone.onPhone).toBe(true);
  });

  it("turns it on and off from the page", async () => {
    const { phone, calls } = fakePhone();
    const { app } = setup({ open: true, phone });
    const post = (on: boolean) =>
      app.request("http://127.0.0.1:8080/api/phone-access", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:8080" },
        body: JSON.stringify({ on }),
      });
    expect(await (await post(true)).json()).toMatchObject({ state: "needs_login" });
    expect(await (await post(false)).json()).toMatchObject({ state: "off" });
    expect(calls).toEqual(["on", "off"]);
  });

  it("is not offered without a helper", async () => {
    const { app } = setup({ open: true });
    expect(await (await app.request("http://127.0.0.1:8080/api/phone-access")).json()).toEqual({
      available: false,
      state: "off",
    });
  });

  it("serves what Add to Home Screen needs", async () => {
    const { app } = setup({ open: true });
    const manifest = await app.request("http://127.0.0.1:8080/manifest.webmanifest");
    expect(manifest.headers.get("Content-Type")).toContain("application/manifest+json");
    expect(((await manifest.json()) as { display: string }).display).toBe("standalone");
    const icon = await app.request("http://127.0.0.1:8080/icon-180.png");
    expect(icon.headers.get("Content-Type")).toBe("image/png");
    expect(
      Buffer.from(await icon.arrayBuffer())
        .subarray(1, 4)
        .toString(),
    ).toBe("PNG");
  });
});

describe("Plaid's keys from the Accounts page", () => {
  const KEYS = { clientId: " made-up-client ", secret: "made-up-secret\n" };
  const post = (app: ReturnType<typeof createApp>, body: unknown, headers = json) =>
    app.request("/api/plaid-keys", { method: "POST", headers, body: JSON.stringify(body) });
  /** Plaid's keys as `serve` holds them, refusing whatever `refuses` says. */
  function held(refuses?: string) {
    const saved: string[][] = [];
    const plaidKeys = {
      configured: false,
      save: async (...pair: [string, string]) => {
        if (refuses) throw new PlaidKeysRefused(refuses);
        saved.push(pair);
        plaidKeys.configured = true;
      },
    };
    return { plaidKeys, saved };
  }

  it("saves them once, trimmed, and never says them back", async () => {
    const { plaidKeys, saved } = held();
    const { app } = setup({ plaidKeys });
    const items = async () => (await app.request("/api/items", { headers: auth })).json();
    expect(await items()).toMatchObject({ plaid: false });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await post(app, KEYS);
    const logged = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    expect(saved).toEqual([["made-up-client", "made-up-secret"]]);
    expect(logged).not.toContain("made-up");
    const after = await items();
    expect(after).toMatchObject({ plaid: true });
    expect(JSON.stringify(after)).not.toContain("made-up");

    expect((await post(app, KEYS)).status).toBe(409);
    expect(saved).toHaveLength(1);
  });

  it("says why Plaid refused them", async () => {
    const { app } = setup({ plaidKeys: held("Plaid doesn't recognize these keys.").plaidKeys });
    const res = await post(app, KEYS);
    expect([res.status, await res.json()]).toEqual([
      400,
      { error: "Plaid doesn't recognize these keys." },
    ]);
    expect((await post(app, { clientId: "x" })).status).toBe(400);
  });

  it("takes them only from the owner's own page", async () => {
    const { plaidKeys, saved } = held();
    const { app } = setup({ plaidKeys });
    expect((await post(app, KEYS, { ...json, Authorization: "" })).status).toBe(401);
    // A JSON body can't cross sites without a preflight; a form-like one can, and is refused.
    const elsewhere = { ...json, "Content-Type": "text/plain", Origin: "https://elsewhere.test" };
    expect((await post(app, KEYS, elsewhere)).status).toBe(403);
    expect(saved).toEqual([]);
  });

  it("isn't there for a Tidysum that has them", async () => {
    expect((await post(setup().app, KEYS)).status).toBe(409);
  });
});
