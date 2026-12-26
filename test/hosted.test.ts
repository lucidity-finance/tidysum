import { createHash, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { productsPath } from "../src/config.js";
import { TokenCipher } from "../src/crypto/tokenCipher.js";
import { connect, onPool, outliveDatabase } from "../src/db/client.js";
import { loggable } from "../src/db/loggable.js";
import { account, appUser, auditEvent, item, itemSecret, oauthGrant } from "../src/db/schema.js";
import { deleteUser } from "../src/exits.js";
import { createHostedApp, networkOf } from "../src/hosted/app.js";
import { isMetadataUrl, isPublicAddress } from "../src/hosted/clientMetadata.js";
import { Logins } from "../src/hosted/logins.js";
import { OAuth, redirectAllowed, redirectMatches } from "../src/hosted/oauth.js";
import { People } from "../src/hosted/people.js";
import { RateLimit, totpCode, totpStep } from "../src/hosted/secrets.js";
import { hostedSimpleFin } from "../src/hosted/simplefin.js";
import { connectAgent, connectProposer, connectTenant } from "../src/mcp/agentDb.js";
import { PlaidWebhookVerifier } from "../src/plaid/webhookVerifier.js";
import { loadCatalogFile } from "../src/products/catalog.js";
import type { SfHolding } from "../src/simplefin/client.js";
import { mapHolding } from "../src/simplefin/gateway.js";
import { SyncScheduler } from "../src/sync/scheduler.js";
import { FakePlaid } from "./fakePlaid.js";

const ORIGIN = "https://tidysum.test";
const HOST = "tidysum.test";
const CALLBACK = "https://agent.test/callback";
const PASSWORD = "a long enough password";

const url = inject("databaseUrl");
const h = connect(url);
const cipher = new TokenCipher(randomBytes(32).toString("base64"));
const plaid = new FakePlaid();
const scheduler = new SyncScheduler(h.db, plaid, cipher);
// The clock moves by hand, so a new code is there when a test needs one.
let clock = Date.now();
const now = () => new Date(clock);
const later = (ms: number) => {
  clock += ms;
};
const documents = new Map<string, unknown>();
const logins = new Logins(h.db, cipher, now);
const oauth = new OAuth(
  h.db,
  ORIGIN,
  async (u) => {
    if (!documents.has(u)) throw new Error("404");
    return documents.get(u);
  },
  now,
);
const people = new People({
  databaseUrl: url,
  origin: ORIGIN,
  plaid,
  offersPlaid: false,
  cipher,
  scheduler,
  verifier: new PlaidWebhookVerifier(plaid),
  simplefin: hostedSimpleFin(async () => new Response("", { status: 500 })),
  daysRequested: 730,
  products: () => ({ loadCatalog: () => loadCatalogFile(productsPath()) }),
  today: () => "2026-12-26",
});
const newApp = () =>
  createHostedApp({
    origin: ORIGIN,
    logins,
    oauth,
    people,
    deletePerson: (id) => deleteUser(h.db, plaid, cipher, id, "admin"),
  });
const app = newApp();
afterAll(async () => {
  await people.closeAll();
  await h.close();
});

type Form = Record<string, string>;
/** A browser: keeps the cookie, sends the page's own origin. */
class Browser {
  cookie = "";
  constructor(readonly via = app) {}
  private async send(path: string, init: RequestInit = {}) {
    const res = await this.via.request(`http://internal:8080${path}`, {
      ...init,
      headers: { Host: HOST, Cookie: this.cookie, ...(init.headers as Form) },
    });
    const set = res.headers.get("Set-Cookie");
    if (set) this.cookie = set.split(";")[0] ?? "";
    return res;
  }
  get(path: string) {
    return this.send(path);
  }
  post(path: string, form: Form, origin = ORIGIN) {
    return this.send(path, {
      method: "POST",
      body: new URLSearchParams(form),
      headers: { Origin: origin },
    });
  }
  json(path: string, body: unknown, origin = ORIGIN) {
    return this.send(path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { Origin: origin, "Content-Type": "application/json" },
    });
  }
}

const joinForm = (invite: string, email: string): Form => ({
  invite,
  email,
  name: "Test Person",
  password: PASSWORD,
  country: "US",
  understood: "yes",
});

interface Joined {
  browser: Browser;
  userId: string;
  email: string;
  secret: string;
  recovery: string[];
}

const codeFor = (secret: string) => {
  later(30_000);
  return totpCode(secret, totpStep(now()));
};

async function join(email: string): Promise<Joined> {
  const browser = new Browser();
  const res = await browser.post("/join", joinForm(await logins.invite(email), email));
  expect(res.status).toBe(303);
  const setup = await (await browser.get("/two-step")).text();
  const secret = /<code>([A-Z2-7]{32})<\/code>/.exec(setup)?.[1] ?? "";
  const done = await browser.post("/two-step", { code: codeFor(secret) });
  expect(done.status).toBe(200);
  const recovery = [...(await done.text()).matchAll(/<li><code>([^<]+)</g)].map((m) => m[1] ?? "");
  const [row] = await h.db
    .execute<{ user_id: string }>(sql`select user_id from hosted_login where email = ${email}`)
    .then((r) => r.rows);
  return { browser, userId: row?.user_id ?? "", email, secret, recovery };
}

/** A bank with one account, as if this person had linked it. */
async function bank(userId: string, name: string) {
  const [it_] = await h.db
    .insert(item)
    .values({ userId, source: "simplefin", institutionName: name, lastSyncedAt: new Date() })
    .returning({ id: item.id });
  const itemId = it_?.id ?? "";
  await h.db
    .insert(itemSecret)
    .values({ itemId, accessTokenCiphertext: cipher.encrypt("s", itemId), keyVersion: 1 });
  const [acc] = await h.db
    .insert(account)
    .values({ userId, itemId, name: `${name} Checking`, type: "depository", currency: "USD" })
    .returning({ id: account.id });
  return { itemId, accountId: acc?.id ?? "" };
}

let ann: Joined;
let bob: Joined;
let annBank: Awaited<ReturnType<typeof bank>>;
let bobBank: Awaited<ReturnType<typeof bank>>;
beforeAll(async () => {
  ann = await join("ann@example.com");
  bob = await join("bob@example.com");
  annBank = await bank(ann.userId, "Ann Bank");
  bobBank = await bank(bob.userId, "Bob Bank");
});

const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

async function register(redirect_uris = [CALLBACK], client_name = "Test Agent") {
  const res = await app.request("http://internal/register", {
    method: "POST",
    headers: { Host: HOST, "Content-Type": "application/json" },
    body: JSON.stringify({ client_name, redirect_uris }),
  });
  return { status: res.status, body: (await res.json()) as { client_id: string; error?: string } };
}
const request = (client_id: string, over: Form = {}): Form => ({
  response_type: "code",
  client_id,
  redirect_uri: CALLBACK,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "xyz",
  resource: `${ORIGIN}/mcp`,
  ...over,
});
async function token(form: Form) {
  const res = await app.request("http://internal/token", {
    method: "POST",
    headers: { Host: HOST },
    body: new URLSearchParams(form),
  });
  return { status: res.status, body: (await res.json()) as Form };
}
/** Ann's or Bob's agent signs in, from registration to tokens. */
async function signInAgent(who: Joined) {
  const clientId = (await register()).body.client_id;
  const yes = await who.browser.post("/authorize", { ...request(clientId), answer: "yes" });
  const back = new URL(yes.headers.get("Location") ?? "");
  const code = back.searchParams.get("code") ?? "";
  const form = { grant_type: "authorization_code", client_id: clientId, code_verifier: verifier };
  const t = await token({ ...form, code });
  expect(t.status).toBe(200);
  return {
    clientId,
    code,
    back,
    form,
    access: t.body.access_token ?? "",
    refresh: t.body.refresh_token ?? "",
  };
}
async function mcp(access: string | undefined, method: string, params: object = {}) {
  const res = await app.request("http://internal/mcp", {
    method: "POST",
    headers: {
      Host: HOST,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(access ? { Authorization: `Bearer ${access}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}
const listAccounts = (access: string) => mcp(access, "tools/call", { name: "list_accounts" });

describe("signing up and in", () => {
  it("lets in nobody without signing in", async () => {
    const b = new Browser();
    expect((await b.get("/")).headers.get("Location")).toBe("/sign-in");
    expect((await b.get("/api/items")).status).toBe(401);
    expect((await b.get("/app.js")).status).toBe(303);
    expect((await b.get("/account")).status).toBe(303);
    b.cookie = "__Host-tidysum=made-up";
    expect((await b.get("/api/items")).status).toBe(401);
  });

  it("answers only at its own address, and takes changes only from its own pages", async () => {
    expect(
      (await app.request("http://internal/sign-in", { headers: { Host: "evil.test" } })).status,
    ).toBe(421);
    const evil = await ann.browser.json(
      `/api/items/${annBank.itemId}/remove`,
      {},
      "https://evil.test",
    );
    expect(evil.status).toBe(403);
    expect((await ann.browser.post("/account/disconnect", { id: "x" }, "null")).status).toBe(403);
  });

  it("lets browsers say where a form came from", async () => {
    // With no-referrer they send "Origin: null", and nobody could sign in.
    const page = await new Browser().get("/sign-in");
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
  });

  it("takes an invite once, and keeps it when the sign-up fails", async () => {
    const b = new Browser();
    expect((await b.post("/join", joinForm("nope", "x@example.com"))).status).toBe(400);
    const invite = await logins.invite("cat");
    expect((await b.post("/join", joinForm(invite, ann.email.toUpperCase()))).status).toBe(400);
    expect(
      (await b.post("/join", { ...joinForm(invite, "cat@example.com"), password: "short" })).status,
    ).toBe(400);
    expect((await b.post("/join", joinForm(invite, "cat@example.com"))).status).toBe(303);
    expect((await new Browser().post("/join", joinForm(invite, "dan@example.com"))).status).toBe(
      400,
    );
    const old = await logins.invite("late", -1);
    expect((await new Browser().post("/join", joinForm(old, "dan@example.com"))).status).toBe(400);
    // Password alone gets no further than setting up the second step.
    expect((await b.get("/api/items")).status).toBe(401);
    expect((await b.get("/")).headers.get("Location")).toBe("/two-step");
    const again = new Browser();
    const r = await again.post("/sign-in", {
      email: "cat@example.com",
      password: PASSWORD,
      code: "",
    });
    expect(r.headers.get("Location")).toBe("/two-step");
    expect((await again.get("/api/items")).status).toBe(401);
  });

  it("needs password and code, and takes each code once", async () => {
    const good = codeFor(ann.secret);
    const b = new Browser(newApp());
    const post = (f: Form) =>
      b.post("/sign-in", { email: ann.email, password: PASSWORD, code: good, ...f });
    expect((await post({ password: "wrong password here" })).status).toBe(401);
    expect((await post({ code: "" })).status).toBe(401);
    expect((await post({ code: codeFor(bob.secret) })).status).toBe(401);
    const r = await post({ code: codeFor(ann.secret) });
    expect(r.status).toBe(303);
    expect(r.headers.get("Set-Cookie")).toMatch(/^__Host-tidysum=.*HttpOnly; Secure; SameSite=Lax/);
    expect((await b.get("/api/items")).status).toBe(200);
    const c = codeFor(ann.secret);
    expect((await post({ code: c })).status).toBe(303);
    expect((await post({ code: c })).status).toBe(401);
  });

  it("takes each recovery code once, however it is typed", async () => {
    expect(bob.recovery).toHaveLength(8);
    const b = new Browser(newApp());
    const code = (bob.recovery[0] ?? "").toLowerCase().replaceAll("-", " ");
    const post = () => b.post("/sign-in", { email: bob.email, password: PASSWORD, code });
    expect((await post()).status).toBe(303);
    expect((await post()).status).toBe(401);
  });

  it("stops guessing", async () => {
    const b = new Browser(newApp());
    const post = () => b.post("/sign-in", { email: "guess@example.com", password: "x", code: "" });
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(401);
    expect((await post()).status).toBe(429);
    // A stranger's guesses don't lock out the owner, who comes from somewhere else.
    const from = (address: string) =>
      b.via.request("http://internal/sign-in", {
        method: "POST",
        headers: { Host: HOST, Origin: ORIGIN, "X-Forwarded-For": `198.51.100.1, ${address}` },
        body: new URLSearchParams({ email: "guess@example.com", password: "x" }),
      });
    expect((await from("203.0.113.9")).status).toBe(401);
    expect((await b.post("/sign-in", { email: "a\0b", password: "x" })).status).toBe(400);
    expect(networkOf("2001:db8:0:a1::1")).toBe(networkOf("2001:db8:0:a2:9:8:7:6"));
    expect(networkOf("2001:db8::1")).toBe("2001:db8:0");
    expect(networkOf("2001:db8:1::1")).not.toBe(networkOf("2001:db8::1"));
    expect(networkOf("::ffff:203.0.113.9")).toBe("203.0.113.9");
    const limit = new RateLimit(2, 1000);
    expect([limit.allow("a", 0), limit.allow("a", 1), limit.allow("a", 2)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(limit.allow("a", 1002)).toBe(true);
  });

  it("ends a session on signing out, and one left unused", async () => {
    const signIn = async () => {
      const b = new Browser(newApp());
      await b.post("/sign-in", { email: bob.email, password: PASSWORD, code: codeFor(bob.secret) });
      return b;
    };
    const b = await signIn();
    const cookie = b.cookie;
    expect((await b.get("/api/items")).status).toBe(200);
    await b.post("/sign-out", {});
    b.cookie = cookie;
    expect((await b.get("/api/items")).status).toBe(401);
    const idle = await logins.signIn(bob.email, PASSWORD, codeFor(bob.secret));
    expect(await logins.session(idle.token)).not.toBeNull();
    const before = clock;
    later(12 * 3_600_000 + 1000);
    expect(await logins.session(idle.token)).toBeNull();
    clock = before;
  });

  it("sends someone on to connect their agent after signing in, and nowhere else", async () => {
    const b = new Browser(newApp());
    const to = `/authorize?${new URLSearchParams({ client_id: "a", state: '<">' })}`;
    expect((await b.get(to)).headers.get("Location")).toBe(
      `/sign-in?next=${encodeURIComponent(to)}`,
    );
    const page = await (
      await b.get(`/sign-in?next=${encodeURIComponent("https://evil.test")}`)
    ).text();
    expect(page).not.toContain("evil.test");
    expect(
      await (await b.get(`/join?invite=${encodeURIComponent('"><script>')}`)).text(),
    ).not.toContain("<script>");
  });
});

describe("keeping people apart", () => {
  it("shows each person their own accounts only", async () => {
    const mine = await (await ann.browser.get("/api/items")).text();
    expect(mine).toContain("Ann Bank");
    expect(mine).not.toContain("Bob Bank");
    expect(JSON.parse(mine)).toMatchObject({ hosted: { plaid: false, mcp_url: `${ORIGIN}/mcp` } });
  });

  it("can't touch anyone else's through the page", async () => {
    expect((await ann.browser.json(`/api/items/${bobBank.itemId}/remove`, {})).status).toBe(404);
    expect((await ann.browser.json(`/api/items/${bobBank.itemId}/repaired`, {})).status).toBe(404);
    expect(
      (await ann.browser.json(`/api/accounts/${bobBank.accountId}/job`, { job: "x" })).status,
    ).toBe(404);
    const [row] = await h.db.select().from(item).where(eq(item.id, bobBank.itemId));
    expect(row?.institutionName).toBe("Bob Bank");
  });

  it("can't in the database either, even by a query that names nobody", async () => {
    const db = connectTenant(url, ann.userId);
    try {
      expect((await db.select().from(item)).map((r) => r.institutionName)).toEqual(["Ann Bank"]);
      expect(await db.select().from(itemSecret)).toHaveLength(1);
      expect((await db.select().from(appUser)).map((r) => r.id)).toEqual([ann.userId]);
      expect(
        await db
          .update(item)
          .set({ status: "error" })
          .where(eq(item.id, bobBank.itemId))
          .returning(),
      ).toEqual([]);
      expect(await db.delete(account).where(eq(account.id, bobBank.accountId)).returning()).toEqual(
        [],
      );
      const refused = async (q: Promise<unknown>, why: RegExp) => {
        const err = await q.then(
          () => null,
          (e: Error) => e,
        );
        expect(String(err?.cause ?? err)).toMatch(why);
      };
      await refused(
        db.insert(item).values({ userId: bob.userId, source: "csv" }),
        /row-level security/,
      );
      await refused(
        db.update(itemSecret).set({ itemId: bobBank.itemId }),
        /row-level security|duplicate key/,
      );
      await refused(db.update(appUser).set({ investingEnabled: true }), /permission denied/);
      await refused(db.delete(auditEvent), /permission denied/);
    } finally {
      await db.$client.end();
    }
  });

  it("gives no role but the owner's the sign-in tables, and every table a rule", async () => {
    const { rows } = await h.db.execute<{ t: string; rls: boolean; tenant: boolean }>(sql`
      select c.relname as t, c.relrowsecurity as rls,
        has_table_privilege('tidysum_tenant', c.oid, 'select') as tenant
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' order by 1`);
    const names = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).map((r) => r.t);
    const signIn = [
      "hosted_invite",
      "hosted_login",
      "hosted_session",
      "oauth_client",
      "oauth_grant",
      "oauth_token",
    ];
    // A new table with someone's data needs row-level security and a grant in its migration.
    expect(names((r) => !r.tenant)).toEqual(signIn);
    expect(names((r) => r.tenant && !r.rls)).toEqual([
      "card_terms",
      "fact_import",
      "fund_fee",
      "market_reading",
      "research_candidate",
      "research_import",
      "research_run",
      "security",
    ]);
    for (const pool of [connectAgent(url, ann.userId), connectProposer(url, ann.userId)]) {
      for (const t of signIn)
        await expect(pool.query(`select 1 from ${t}`)).rejects.toThrow(/permission denied/);
      await pool.end();
    }
  });

  it("keeps one agent's fact checks from changing anyone else's rates", async () => {
    const [mine, theirs] = [connectProposer(url, ann.userId), connectAgent(url, bob.userId)];
    try {
      await mine.query(
        `insert into fact_check
        (kind, product_id, outcome, changes, source_url, quote, checked_on, user_id)
        values ('deposit', 'x', 'confirmed', '{}', 'https://x.test', 'ten chars!', '2026-12-26', $1)`,
        [ann.userId],
      );
      expect((await mine.query("select 1 from fact_check")).rowCount).toBe(1);
      expect((await theirs.query("select 1 from fact_check")).rowCount).toBe(0);
    } finally {
      await mine.end();
      await theirs.end();
    }
  });

  it("calls no address but SimpleFIN's for a pasted token", async () => {
    const asked: string[] = [];
    const client = hostedSimpleFin(async (u) => {
      asked.push(String(u));
      return new Response("https://u:p@beta-bridge.simplefin.org/simplefin");
    });
    const claim = (u: string) => client.claim(Buffer.from(u).toString("base64"));
    for (const bad of [
      "https://127.0.0.1/x",
      "https://postgres/x",
      "https://simplefin.org.evil.test/x",
      "https://evilsimplefin.org/x",
      "https://bridge.simplefin.org:5432/x",
    ]) {
      await expect(claim(bad)).rejects.toThrow("SimpleFIN Bridge");
    }
    expect(asked).toEqual([]);
    await claim("https://beta-bridge.simplefin.org/simplefin/claim/abc");
    expect(asked).toHaveLength(1);
  });
});

describe("one person can't use it up for the rest", () => {
  it("takes no huge request", async () => {
    const big = await ann.browser.json("/api/instructions", { text: "x".repeat(600 * 1024) });
    expect(big.status).toBe(413);
  });

  it("runs a few of someone's requests at once, and refuses a flood", async () => {
    const { access } = await signInAgent(ann);
    const all = await Promise.all(Array.from({ length: 80 }, () => listAccounts(access)));
    const count = (status: number) => all.filter((r) => r.status === status).length;
    expect(count(200) + count(429)).toBe(80);
    expect(count(200)).toBeGreaterThanOrEqual(44);
    expect(count(429)).toBeGreaterThan(0);
    expect((await listAccounts(access)).status).toBe(200);
  });

  it("closes someone's connections only once nothing uses them", async () => {
    const ask = () => ann.browser.get("/api/items");
    const going = [...Array.from({ length: 30 }, ask), people.reassess(ann.userId)];
    await new Promise((r) => setTimeout(r, 15));
    await people.close(ann.userId);
    const done = await Promise.all(going);
    expect(done.slice(0, 30).map((r) => (r as Response).status)).toEqual(Array(30).fill(200));
    // Opened again when asked for, unless they are gone for good.
    expect((await ask()).status).toBe(200);
    const nobody = "00000000-0000-4000-8000-000000000000";
    await people.forget(nobody);
    await expect(people.reassess(nobody)).rejects.toThrow("deleted");
  });
});

it("gives a connection back however it is lost", async () => {
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 3000 });
  outliveDatabase(pool);
  const db = onPool(pool);
  try {
    // Lost before a transaction begins, as when Postgres restarts at the wrong moment.
    const broken = await pool.connect();
    const query = broken.query.bind(broken);
    broken.query = (() => Promise.reject(new Error("lost"))) as typeof broken.query;
    broken.release();
    await expect(db.transaction(async () => 1)).rejects.toThrow();
    broken.query = query;
    // And in the middle of one: the process goes on, and so does the pool.
    await expect(
      db.transaction((tx) => tx.execute(sql`select pg_terminate_backend(pg_backend_pid())`)),
    ).rejects.toThrow();
    expect(await db.transaction(async (tx) => (await tx.execute(sql`select 1`)).rowCount)).toBe(1);
  } finally {
    await pool.end();
  }
});

it("logs a failed query without what was in it", async () => {
  const err = await h.db
    .insert(appUser)
    .values({ id: ann.userId, displayName: "Private Name" })
    .catch((e: unknown) => e);
  expect(String(err)).toContain("Private Name");
  expect(loggable(err)).toContain("23505");
  expect(loggable(err)).not.toContain("Private Name");
});

it("keeps how one broker names a fund from reaching anyone else's", () => {
  const h_ = { id: "1", symbol: "ABCX", description: "ABC sweep", shares: "1", market_value: "1" };
  const id = (apart?: string) =>
    mapHolding("acc", h_ as SfHolding, "2026-12-26", "USD", apart)?.security.securityId;
  expect(id()).toBe("sf:ABCX");
  expect(id("ann")).toBe(id("ann"));
  expect(id("ann")).not.toBe(id("bob"));
});

describe("connecting an agent", () => {
  it("tells an agent where to sign in", async () => {
    const r = await mcp(undefined, "tools/list");
    expect(r.status).toBe(401);
    const at = /resource_metadata="([^"]+)"/.exec(r.headers.get("WWW-Authenticate") ?? "")?.[1];
    expect(at).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    const meta = await (await new Browser().get(new URL(at ?? "").pathname)).json();
    expect(meta).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    const server = await (
      await new Browser().get("/.well-known/oauth-authorization-server")
    ).json();
    expect(server).toMatchObject({
      issuer: ORIGIN,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("asks the person, then works for that person only", async () => {
    const clientId = (await register()).body.client_id;
    const page = await ann.browser.get(`/authorize?${new URLSearchParams(request(clientId))}`);
    const text = await page.text();
    expect(text).toContain("Connect Test Agent?");
    expect(text).toContain("agent.test");
    expect(page.headers.get("Content-Security-Policy")).toContain(
      "form-action 'self' https://agent.test;",
    );
    const agent = await signInAgent(ann);
    expect(agent.back.origin + agent.back.pathname).toBe(CALLBACK);
    expect(agent.back.searchParams.get("state")).toBe("xyz");
    expect(agent.back.searchParams.get("iss")).toBe(ORIGIN);
    const mine = await listAccounts(agent.access);
    expect(mine.status).toBe(200);
    expect(mine.text).toContain("Ann Bank");
    expect(mine.text).not.toContain("Bob Bank");
    const theirs = await listAccounts((await signInAgent(bob)).access);
    expect(theirs.text).toContain("Bob Bank");
    expect(theirs.text).not.toContain("Ann Bank");
    // The log names the agent the person let in.
    const log = await h.db.select().from(auditEvent).where(eq(auditEvent.userId, ann.userId));
    expect(log.map((e) => e.actor)).toContain("mcp:Test Agent");
  });

  it("an access token opens /mcp only, and a browser session doesn't", async () => {
    const { access } = await signInAgent(ann);
    const res = await app.request("http://internal/api/items", {
      headers: { Host: HOST, Authorization: `Bearer ${access}` },
    });
    expect(res.status).toBe(401);
    expect((await ann.browser.json("/mcp", {})).status).toBe(401);
  });

  it("sends nobody to an address the agent didn't register", async () => {
    const clientId = (await register()).body.client_id;
    for (const over of [
      { redirect_uri: "https://evil.test/" },
      { client_id: "dyn_nope" },
    ] as Form[]) {
      const r = await ann.browser.get(`/authorize?${new URLSearchParams(request(clientId, over))}`);
      expect(r.status).toBe(400);
      expect(r.headers.get("Location")).toBeNull();
      const p = await ann.browser.post("/authorize", { ...request(clientId, over), answer: "yes" });
      expect(p.status).toBe(400);
    }
  });

  it("shows other mistakes itself, and sends only a no back to the agent", async () => {
    const clientId = (await register()).body.client_id;
    const answer = async (over: Form, yes = "yes") => {
      const r = await ann.browser.post("/authorize", { ...request(clientId, over), answer: yes });
      const to = r.headers.get("Location");
      return to ? new URL(to).searchParams.get("error") : r.status;
    };
    // Anyone can register any address, so a bad link must not send people there unasked.
    expect(await answer({ code_challenge: "" })).toBe(400);
    expect(await answer({ code_challenge_method: "plain" })).toBe(400);
    expect(await answer({ response_type: "token" })).toBe(400);
    expect(await answer({ resource: "https://other.test/mcp" })).toBe(400);
    expect(await answer({ state: "a\0b" })).toBe(400);
    expect(await answer({}, "no")).toBe("access_denied");
  });

  it("doesn't let an app's own address pass for a website", async () => {
    const uri = "myapp://claude.ai/cb";
    const clientId = (await register([uri])).body.client_id;
    const form = request(clientId, { redirect_uri: uri });
    const text = await (await ann.browser.get(`/authorize?${new URLSearchParams(form)}`)).text();
    expect(text).toContain("<strong>an app on your computer (myapp:)</strong>");
  });

  it("takes one message at a time", async () => {
    const { access } = await signInAgent(ann);
    const res = await app.request("http://internal/mcp", {
      method: "POST",
      headers: {
        Host: HOST,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${access}`,
      },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("one message at a time");
    // A stream that ends at once would have the agent ask again every second.
    const listen = await app.request("http://internal/mcp", {
      headers: { Host: HOST, Accept: "text/event-stream", Authorization: `Bearer ${access}` },
    });
    expect(listen.status).toBe(405);
    expect(listen.headers.get("Allow")).toBe("POST");
  });

  it("needs the verifier, the same agent and a fresh code", async () => {
    const clientId = (await register()).body.client_id;
    const other = (await register()).body.client_id;
    const get = async () => {
      const r = await ann.browser.post("/authorize", { ...request(clientId), answer: "yes" });
      return new URL(r.headers.get("Location") ?? "").searchParams.get("code") ?? "";
    };
    const form = { grant_type: "authorization_code", client_id: clientId, code_verifier: verifier };
    const bad = async (over: Form) =>
      (await token({ ...form, code: await get(), ...over })).body.error;
    expect(await bad({ code_verifier: "w".repeat(43) })).toBe("invalid_grant");
    expect(await bad({ client_id: other })).toBe("invalid_grant");
    expect(await bad({ redirect_uri: "https://agent.test/other" })).toBe("invalid_grant");
    expect(await bad({ resource: "https://other.test" })).toBe("invalid_target");
    const code = await get();
    later(61_000);
    expect((await token({ ...form, code })).body.error).toBe("invalid_grant");
  });

  it("ends the connection when a code is used twice", async () => {
    const a = await signInAgent(ann);
    expect((await token({ ...a.form, code: a.code })).body.error).toBe("invalid_grant");
    expect((await listAccounts(a.access)).status).toBe(401);
  });

  it("rotates refresh tokens, forgives a quick retry and ends a stolen one", async () => {
    const a = await signInAgent(ann);
    const refresh = (t: string) =>
      token({ grant_type: "refresh_token", client_id: a.clientId, refresh_token: t });
    later(3_601_000);
    expect((await listAccounts(a.access)).status).toBe(401);
    const second = await refresh(a.refresh);
    expect((await listAccounts(second.body.access_token ?? "")).status).toBe(200);
    expect((await refresh(a.refresh)).status).toBe(200);
    later(31_000);
    expect((await refresh(a.refresh)).body.error).toBe("invalid_grant");
    expect((await listAccounts(second.body.access_token ?? "")).status).toBe(401);
    expect((await refresh(second.body.refresh_token ?? "")).body.error).toBe("invalid_grant");
    // An access token is no refresh token.
    const b = await signInAgent(ann);
    expect((await refresh(b.access)).body.error).toBe("invalid_grant");
  });

  it("stops at once when disconnected, by its owner only, or by itself", async () => {
    const a = await signInAgent(ann);
    const grants = await h.db.select().from(oauthGrant).where(eq(oauthGrant.clientId, a.clientId));
    const id = grants[0]?.id ?? "";
    await bob.browser.post("/account/disconnect", { id });
    expect((await listAccounts(a.access)).status).toBe(200);
    expect(await (await ann.browser.get("/account")).text()).toContain(id);
    await ann.browser.post("/account/disconnect", { id });
    expect((await listAccounts(a.access)).status).toBe(401);
    const b = await signInAgent(ann);
    await app.request("http://internal/revoke", {
      method: "POST",
      headers: { Host: HOST },
      body: new URLSearchParams({ token: b.refresh }),
    });
    expect((await listAccounts(b.access)).status).toBe(401);
  });

  it("knows an agent by its metadata address", async () => {
    const id = "https://agent.test/client.json";
    const ask = () => ann.browser.get(`/authorize?${new URLSearchParams(request(id))}`);
    expect((await ask()).status).toBe(400);
    documents.set(id, {
      client_id: "https://other.test/client.json",
      client_name: "X",
      redirect_uris: [CALLBACK],
    });
    expect((await ask()).status).toBe(400);
    documents.set(id, { client_id: id, client_name: "<b>Claude</b>", redirect_uris: [CALLBACK] });
    const page = await (await ask()).text();
    expect(page).toContain("Its name comes from agent.test");
    expect(page).not.toContain("<b>Claude");
  });

  it("sorts out addresses", () => {
    expect(
      ["https://a.test/x", "http://127.0.0.1:1/x", "cursor://x/y"].map(redirectAllowed),
    ).toEqual([true, true, true]);
    for (const bad of [
      "http://a.test/x",
      "javascript:alert(1)",
      "data:text/html,x",
      "x",
      "https://a.test/#f",
      "https://u:p@a.test/",
    ]) {
      expect(redirectAllowed(bad)).toBe(false);
    }
    const loopback = ["http://localhost/callback"];
    expect(redirectMatches("http://localhost:3118/callback", loopback)).toBe(true);
    expect(redirectMatches("http://localhost:3118/other", loopback)).toBe(false);
    expect(redirectMatches("http://127.0.0.1:3118/callback", loopback)).toBe(false);
    expect(redirectMatches("https://a.test:8443/x", ["https://a.test/x"])).toBe(false);
    for (const a of [
      "10.0.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.17.0.2",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:10.0.0.1",
      "2002:a00:1::",
      "x",
    ]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    expect(["160.79.104.10", "2606:4700::1"].map(isPublicAddress)).toEqual([true, true]);
    expect(isMetadataUrl("https://claude.ai/oauth/x")).toBe(true);
    for (const bad of [
      "http://a.test/x",
      "https://a.test/",
      "https://a.test:22/x",
      "https://localhost/x",
      "https://10.0.0.1/x",
      "https://u@a.test/x",
      "dyn_x",
    ]) {
      expect(isMetadataUrl(bad), bad).toBe(false);
    }
  });

  it("refuses to register an unsafe address", async () => {
    expect(await register(["http://evil.test/"])).toMatchObject({
      status: 400,
      body: { error: "invalid_redirect_uri" },
    });
  });
});

describe("the account page", () => {
  it("changes the password, signing out and disconnecting everything else", async () => {
    const eve = await join("eve@example.com");
    const agent = await signInAgent(eve);
    const other = await logins.signIn(eve.email, PASSWORD, codeFor(eve.secret));
    const change = (password: string) =>
      eve.browser.post("/account/password", {
        password,
        new_password: "another long password",
        code: codeFor(eve.secret),
      });
    expect((await change("not my password")).status).toBe(401);
    expect(await logins.session(other.token)).not.toBeNull();
    expect((await change(PASSWORD)).status).toBe(303);
    expect(await logins.session(other.token)).toBeNull();
    expect((await listAccounts(agent.access)).status).toBe(401);
    expect((await eve.browser.get("/api/items")).status).toBe(200);
  });

  it("deletes a person, and nobody else", async () => {
    const zed = await join("zed@example.com");
    const agent = await signInAgent(zed);
    await bank(zed.userId, "Zed Bank");
    const wrong = await zed.browser.post("/account/delete", { password: PASSWORD, code: "000000" });
    expect(wrong.status).toBe(401);
    const gone = await zed.browser.post("/account/delete", {
      password: PASSWORD,
      code: codeFor(zed.secret),
    });
    expect(gone.status).toBe(200);
    expect(plaid.removed).toHaveLength(1);
    expect((await listAccounts(agent.access)).status).toBe(401);
    expect(await h.db.select().from(appUser).where(eq(appUser.id, zed.userId))).toEqual([]);
    expect((await ann.browser.get("/api/items")).status).toBe(200);
    await expect(logins.signIn(zed.email, PASSWORD, codeFor(zed.secret))).rejects.toThrow(
      "don't match",
    );
  });
});

it("tidies up what has expired and nothing in use", async () => {
  const a = await signInAgent(ann);
  await oauth.prune();
  await logins.prune();
  expect((await listAccounts(a.access)).status).toBe(200);
  expect((await ann.browser.get("/api/items")).status).toBe(200);
  later(61 * 86_400_000);
  await oauth.prune();
  expect(await h.db.select().from(oauthGrant)).toEqual([]);
});
