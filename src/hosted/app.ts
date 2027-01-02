import { isIPv6 } from "node:net";
import { type Context, Hono, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { loggable } from "../db/loggable.js";
import { MAX_FILE_BODY } from "../server/addedAccounts.js";
import { FAVICON_SVG, SERIF_WOFF2 } from "../server/page.js";
import { isMetadataUrl } from "./clientMetadata.js";
import { Busy } from "./limits.js";
import { type Logins, type Session, SignInRefused } from "./logins.js";
import { type OAuth, OAuthError, SCOPE } from "./oauth.js";
import {
  accountPage,
  consentPage,
  enrollPage,
  HOSTED_CSS,
  joinPage,
  messagePage,
  recoveryPage,
  signInPage,
} from "./pages.js";
import { Gone, type People } from "./people.js";
import { RateLimit, totpUri } from "./secrets.js";

export interface HostedDeps {
  /** The public https origin people and agents reach this server at, without a trailing slash. */
  origin: string;
  logins: Logins;
  oauth: OAuth;
  people: Pick<People, "page" | "mcp" | "forget">;
  /** Disconnects a person's banks and deletes them, all but the audit log. */
  deletePerson: (userId: string) => Promise<unknown>;
}

const COOKIE = "__Host-tidysum";
const MINUTE = 60_000;

/**
 * The front door of a shared server (decision 0045). It signs people and agents in, then hands
 * each request to that person's own Tidysum (People). Nothing behind it is reachable without one
 * of the two: a browser session, or an access token at /mcp.
 */
export function createHostedApp({ origin, logins, oauth, people, deletePerson }: HostedDeps) {
  const host = new URL(origin).host;
  const app = new Hono<{ Variables: { session: Session } }>();

  // Per email from one address, so one account can't be guessed at and a stranger's guesses don't
  // lock its owner out; loosely per email from anywhere; per address, so many can't be tried.
  const perEmailHere = new RateLimit(10, 15 * MINUTE);
  const perEmail = new RateLimit(200, 15 * MINUTE);
  // Where someone signed in from before, guesses from everywhere else don't count against them.
  const signedInFrom = new Set<string>();
  const perAddress = new RateLimit(40, 15 * MINUTE);
  const perPerson = new RateLimit(10, 15 * MINUTE);
  const oauthCalls = new RateLimit(120, 15 * MINUTE);
  const registrations = new RateLimit(20, 60 * MINUTE);
  const agentCalls = new RateLimit(240, MINUTE);
  // Each call leaves a line in the log their owner reads, kept for years.
  const agentCallsADay = new RateLimit(5000, 24 * 60 * MINUTE);
  const consents = new RateLimit(60, 15 * MINUTE);
  const changes = new RateLimit(120, MINUTE);
  // Each asks SimpleFIN something, which could turn this server away for everyone.
  const bankTokens = new RateLimit(10, 60 * MINUTE);

  /** The proxy in front appends the address it saw, so only the last one can be believed. */
  const address = (c: Context) =>
    networkOf(c.req.header("X-Forwarded-For")?.split(",").at(-1)?.trim() || "direct");

  app.get("/healthz", (c) => c.text("ok"));

  app.use("*", async (c, next) => {
    if (c.req.header("Host") !== host) return c.text("not this server", 421);
    await next();
    c.header("Strict-Transport-Security", "max-age=31536000");
    c.header("X-Content-Type-Options", "nosniff");
    // Not no-referrer: browsers then send a form without its origin, which is what proves it ours.
    c.header("Referrer-Policy", "same-origin");
  });

  const show = (
    c: Context,
    body: Parameters<Context["html"]>[0],
    status: 200 | 400 | 401 | 403 | 429 = 200,
    formTo = "",
  ) => {
    // Browsers hold the redirect after a form to form-action too, so the consent page names where
    // the person is sent next.
    c.header(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data:; ` +
        `form-action 'self'${formTo ? ` ${formTo}` : ""}; frame-ancestors 'none'; base-uri 'none'`,
    );
    c.header("X-Frame-Options", "DENY");
    c.header("Cache-Control", "no-store");
    return c.html(body, status);
  };

  const asset = (path: string, body: string | Buffer, type: string) =>
    app.get(path, (c) =>
      c.body(typeof body === "string" ? body : new Uint8Array(body), 200, {
        "Content-Type": type,
        "Cache-Control": "public, max-age=3600",
      }),
    );
  asset("/hosted.css", HOSTED_CSS, "text/css");
  asset("/favicon.svg", FAVICON_SVG, "image/svg+xml");
  asset("/source-serif-4.woff2", SERIF_WOFF2, "font/woff2");

  // Agents ---------------------------------------------------------------------------------

  for (const path of ["", "/mcp"]) {
    app.get(`/.well-known/oauth-protected-resource${path}`, (c) =>
      c.json(oauth.resourceMetadata()),
    );
  }
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(oauth.serverMetadata()));

  app.all("/mcp", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const token = /^Bearer (\S+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    const access = token ? await oauth.access(token) : null;
    if (!access) {
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", ` +
          `scope="${SCOPE}"${token ? ', error="invalid_token"' : ""}`,
      );
      return c.json({ error: token ? "invalid_token" : "unauthorized" }, 401);
    }
    // There is nothing to listen to, and an agent told otherwise asks again every second.
    if (c.req.method !== "POST") {
      return c.json({ error: "method not allowed" }, 405, { Allow: "POST" });
    }
    if (!agentCalls.allow(access.userId) || !agentCallsADay.allow(access.userId)) {
      return c.json({ error: "too many requests" }, 429);
    }
    const body = await c.req.text();
    // The protocol dropped batches in 2025-06; one here would be many calls counted as one.
    if (/^\s*\[/.test(body)) {
      const error = { code: -32600, message: "Send one message at a time." };
      return c.json({ jsonrpc: "2.0", id: null, error }, 400);
    }
    return people.mcp(
      access.userId,
      access.clientName,
      new Request(c.req.url, { method: "POST", headers: c.req.raw.headers, body }),
    );
  });

  /** The OAuth endpoints agents call: no cookies, errors as RFC 6749 has them. */
  const oauthEndpoint = (path: string, limit: RateLimit, answer: (c: Context) => Promise<object>) =>
    app.post(path, bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
      c.header("Cache-Control", "no-store");
      if (!limit.allow(address(c))) return c.json({ error: "temporarily_unavailable" }, 429);
      try {
        return c.json(await answer(c), path === "/register" ? 201 : 200);
      } catch (err) {
        if (!(err instanceof OAuthError)) throw err;
        const status = err.code === "invalid_client" ? 401 : 400;
        return c.json({ error: err.code, error_description: err.message }, status);
      }
    });
  oauthEndpoint("/register", registrations, async (c) =>
    oauth.register(await c.req.json().catch(() => null)),
  );
  oauthEndpoint("/token", oauthCalls, async (c) => oauth.token(await fields(c)));
  oauthEndpoint("/revoke", oauthCalls, async (c) => {
    await oauth.revoke((await fields(c)).token ?? "");
    return {};
  });

  // People ---------------------------------------------------------------------------------

  // Everything from here on goes by the browser's cookie, so a change must come from our own page.
  app.use("*", async (c, next) => {
    if (!["GET", "HEAD"].includes(c.req.method) && c.req.header("Origin") !== origin) {
      return c.text("forbidden", 403);
    }
    await next();
  });
  for (const path of ["/sign-in", "/join", "/two-step", "/sign-out", "/authorize", "/account/*"]) {
    app.use(path, bodyLimit({ maxSize: 32 * 1024 }));
  }

  const signedInAs = (c: Context, token: string) =>
    // Lax, not Strict: an agent's site sends people to /authorize, and they should still be in.
    setCookie(c, COOKIE, token, { path: "/", secure: true, httpOnly: true, sameSite: "Lax" });
  const cookie = (c: Context) => getCookie(c, COOKIE);

  app.get("/sign-in", async (c) => show(c, signInPage({ next: safeNext(c.req.query("next")) })));
  app.post("/sign-in", async (c) => {
    const f = await fields(c);
    const email = (f.email ?? "").trim().toLowerCase().slice(0, 200);
    const next = safeNext(f.next);
    const here = `${email} ${address(c)}`;
    if (
      !perAddress.allow(address(c)) ||
      !perEmailHere.allow(here) ||
      (!signedInFrom.has(here) && !perEmail.allow(email))
    ) {
      const error = "Too many tries. Wait 15 minutes, then try again.";
      return show(c, signInPage({ email, next, error }), 429);
    }
    try {
      const s = await logins.signIn(email, f.password ?? "", f.code ?? "");
      perEmailHere.clear(here);
      if (signedInFrom.size > 10_000) signedInFrom.clear();
      signedInFrom.add(here);
      signedInAs(c, s.token);
      return c.redirect(s.enrolling ? "/two-step" : next, 303);
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err;
      return show(c, signInPage({ email, next, error: err.message }), 401);
    }
  });

  app.get("/join", (c) => show(c, joinPage({ invite: c.req.query("invite") ?? "" })));
  app.post("/join", async (c) => {
    const f = await fields(c);
    const again = (error: string, status: 400 | 429) =>
      show(
        c,
        joinPage({ invite: f.invite, name: f.name, email: f.email, country: f.country, error }),
        status,
      );
    if (!perAddress.allow(address(c))) {
      return again("Too many tries. Wait 15 minutes, then try again.", 429);
    }
    if (f.understood !== "yes") return again("Tick the box to go on.", 400);
    try {
      signedInAs(c, await logins.signUp(f));
      return c.redirect("/two-step", 303);
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err;
      return again(err.message, 400);
    }
  });

  const enroll = async (c: Context, userId: string, error?: string) => {
    const e = await logins.enrollment(userId);
    if (!e) return c.redirect("/", 303);
    return show(
      c,
      enrollPage({
        secret: e.secret,
        uri: totpUri(e.secret, e.email),
        ...(error ? { error } : {}),
      }),
      error ? 400 : 200,
    );
  };
  app.get("/two-step", async (c) => {
    const s = await logins.session(cookie(c));
    return s?.enrolling ? enroll(c, s.userId) : c.redirect("/", 303);
  });
  app.post("/two-step", async (c) => {
    const s = await logins.session(cookie(c));
    if (!s?.enrolling) return c.redirect("/", 303);
    if (!perPerson.allow(s.userId)) return enroll(c, s.userId, "Too many tries. Wait 15 minutes.");
    try {
      const done = await logins.finishEnrollment(s.userId, (await fields(c)).code ?? "");
      signedInAs(c, done.token);
      return show(c, recoveryPage(done.recoveryCodes, "/"));
    } catch (err) {
      if (!(err instanceof SignInRefused)) throw err;
      return enroll(c, s.userId, err.message);
    }
  });

  app.post("/sign-out", async (c) => {
    await logins.signOut(cookie(c));
    deleteCookie(c, COOKIE, { path: "/", secure: true });
    return c.redirect("/sign-in", 303);
  });

  // Everything below needs someone fully signed in.
  app.use("*", async (c, next) => {
    const s = await logins.session(cookie(c));
    if (s && !s.enrolling) {
      c.set("session", s);
      return next();
    }
    if (c.req.path.startsWith("/api/")) return c.json({ error: "signed out" }, 401);
    if (s) return c.redirect("/two-step", 303);
    // Someone connecting an agent goes on with that after signing in.
    const url = new URL(c.req.url);
    const next_ = c.req.method === "GET" ? safeNext(url.pathname + url.search) : "/";
    return c.redirect(
      next_ === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(next_)}`,
      303,
    );
  });

  const connect = async (c: Context, params: Record<string, string>) => {
    try {
      return await oauth.check(params);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      return show(c, messagePage("Can't connect this agent", err.message), 400);
    }
  };
  app.get("/authorize", async (c) => {
    if (!consents.allow(c.get("session").userId)) return c.text("too many requests", 429);
    const checked = await connect(c, plain(c.req.query()));
    if (checked instanceof Response) return checked;
    const { client, request } = checked;
    const to = new URL(request.redirect_uri);
    // An app's own scheme can carry any site's name after it, so only the scheme is shown.
    const site = ["https:", "http:"].includes(to.protocol);
    return show(
      c,
      consentPage({
        name: client.name,
        site: isMetadataUrl(client.id) ? new URL(client.id).host : null,
        returnsTo: site ? to.host : `an app on your computer (${to.protocol})`,
        local: to.protocol !== "https:",
        email: (await logins.email(c.get("session").userId)) ?? "",
        request,
      }),
      200,
      site ? to.origin : to.protocol,
    );
  });
  app.post("/authorize", async (c) => {
    if (!consents.allow(c.get("session").userId)) return c.text("too many requests", 429);
    const f = await fields(c);
    // Checked afresh: the form's fields are only what the browser sent back.
    const checked = await connect(c, f);
    if (checked instanceof Response) return checked;
    const { client, request } = checked;
    return c.redirect(
      f.answer === "yes"
        ? await oauth.approve(c.get("session").userId, client, request)
        : oauth.deny(request),
      303,
    );
  });

  const account = async (
    c: Context,
    userId: string,
    error?: string,
    status: 200 | 401 | 429 = 200,
  ) =>
    show(
      c,
      accountPage({
        email: (await logins.email(userId)) ?? "",
        mcpUrl: oauth.resource,
        agents: await oauth.grants(userId),
        ...(error ? { error } : {}),
      }),
      status,
    );
  app.get("/account", (c) => account(c, c.get("session").userId));
  app.post("/account/disconnect", async (c) => {
    const id = z.uuid().safeParse((await fields(c)).id);
    if (id.success) await oauth.disconnect(c.get("session").userId, id.data);
    return c.redirect("/account", 303);
  });
  /** A change that takes the password and a code again. */
  const guarded = (path: string, change: (c: Context, userId: string) => Promise<Response>) =>
    app.post(path, async (c) => {
      const { userId } = c.get("session");
      if (!perPerson.allow(userId)) {
        return account(c, userId, "Too many tries. Wait 15 minutes, then try again.", 429);
      }
      try {
        return await change(c, userId);
      } catch (err) {
        if (!(err instanceof SignInRefused)) throw err;
        return account(c, userId, err.message, 401);
      }
    });
  guarded("/account/password", async (c, userId) => {
    const f = await fields(c);
    const token = await logins.changePassword(
      userId,
      f.password ?? "",
      f.code ?? "",
      f.new_password ?? "",
    );
    await oauth.disconnectAll(userId);
    signedInAs(c, token);
    return c.redirect("/account", 303);
  });
  guarded("/account/delete", async (c, userId) => {
    const f = await fields(c);
    await logins.confirm(userId, f.password ?? "", f.code ?? "");
    await deletePerson(userId);
    await people.forget(userId);
    deleteCookie(c, COOKIE, { path: "/", secure: true });
    return show(c, messagePage("Your account is deleted", "Your banks are disconnected."));
  });

  // Their own Tidysum. It sees the public address, not the proxy's, and never the cookie.
  const pageBody = bodyLimit({ maxSize: 512 * 1024 });
  const fileBody = bodyLimit({ maxSize: MAX_FILE_BODY });
  const limit = (c: Context, next: Next) =>
    (/^\/api\/accounts(\/|$)/.test(c.req.path) ? fileBody : pageBody)(c, next);
  app.all("*", limit, async (c) => {
    const url = new URL(c.req.url);
    const { userId } = c.get("session");
    if (
      c.req.method !== "GET" &&
      (!changes.allow(userId) || (url.pathname === "/api/simplefin" && !bankTokens.allow(userId)))
    ) {
      return c.json({ error: "Too many tries. Wait a while, then try again." }, 429);
    }
    const headers = new Headers(c.req.raw.headers);
    headers.delete("Cookie");
    const body = ["GET", "HEAD"].includes(c.req.method) ? undefined : await c.req.arrayBuffer();
    const answer = await people.page(
      userId,
      new Request(`${origin}${url.pathname}${url.search}`, { method: c.req.method, headers, body }),
    );
    return new Response(answer.body, answer);
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof Busy) {
      const error = "Too much at once. Try again in a moment.";
      return /^\/(api|mcp)/.test(c.req.path) ? c.json({ error }, 429) : c.text(error, 429);
    }
    if (err instanceof Gone) return c.json({ error: "signed out" }, 401);
    console.error(loggable(err));
    return c.text("Something went wrong. Try again in a moment.", 500);
  });

  return app;
}

/** A form's text fields; a repeated one counts once. */
async function fields(c: Context): Promise<Record<string, string>> {
  const body = await c.req.parseBody().catch(() => ({}));
  return plain(
    Object.fromEntries(
      Object.entries(body).filter((e): e is [string, string] => typeof e[1] === "string"),
    ),
  );
}

/** Refuses a zero byte, which Postgres can't store and nobody types. */
function plain(values: Record<string, string>): Record<string, string> {
  if (Object.values(values).some((v) => v.includes("\0"))) throw new HTTPException(400);
  return values;
}

/** What one caller holds: an IPv4 address, or the /48 an IPv6 one is handed out in at most. */
export function networkOf(address: string): string {
  if (!isIPv6(address)) return address;
  const mapped = /:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  if (mapped) return mapped;
  const [head = "", tail] = address.toLowerCase().split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : 8 - start.length - end.length;
  const all = [...start, ...Array<string>(Math.max(0, zeros)).fill("0"), ...end];
  return all
    .slice(0, 3)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":");
}

/** Where to go after signing in: only on to connecting an agent, or the start page. */
function safeNext(next: string | undefined): string {
  return next?.startsWith("/authorize?") ? next : "/";
}
