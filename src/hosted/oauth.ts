import { createHash } from "node:crypto";
import { and, eq, gt, lt, notExists, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { oauthClient, oauthGrant, oauthToken } from "../db/schema.js";
import { type FetchMetadata, isMetadataUrl } from "./clientMetadata.js";
import { hashToken, newToken } from "./secrets.js";

// How a person's own agent signs in (decision 0045): OAuth 2.1 as the MCP specification asks for
// it. The agent finds this server from a 401, names itself (by a metadata address, or by
// registering), sends the person here to say yes, and trades the code for tokens. Every client is
// public, so PKCE is required, refresh tokens rotate, and one used twice ends the grant.

const CODE_MS = 60_000;
export const ACCESS_SECONDS = 3600;
const REFRESH_MS = 60 * 86_400_000;
/**
 * A refresh whose answer got lost is tried again at once by an honest client. Within this time the
 * used token gives new ones; later it counts as stolen.
 */
const RETRY_MS = 30_000;
/** Agents reuse a registration when someone connects again, so an unused one is kept a while. */
const CLIENT_UNUSED_MS = 90 * 86_400_000;
const METADATA_CACHE_MS = 3_600_000;

export const SCOPE = "tidysum";

/** `code` is OAuth's; the message is for whoever builds or runs the agent. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Client {
  id: string;
  name: string;
  redirectUris: string[];
}

const isLoopback = (u: URL) => ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname);

/** https, http to the person's own computer, or an app's own scheme (cursor://). */
export function redirectAllowed(uri: string): boolean {
  // URL would quietly drop or encode these, and what is kept is the text itself.
  if (/\s/.test(uri) || uri.includes("\0")) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return isLoopback(u);
  return (
    /^[a-z][a-z0-9.+-]*:$/.test(u.protocol) &&
    ![
      "javascript:",
      "data:",
      "blob:",
      "file:",
      "vbscript:",
      "about:",
      "ws:",
      "wss:",
      "ftp:",
    ].includes(u.protocol)
  );
}

/** Exactly one of the client's, except that a loopback address may use any port (RFC 8252 7.3). */
export function redirectMatches(uri: string, registered: string[]): boolean {
  if (!redirectAllowed(uri)) return false;
  if (registered.includes(uri)) return true;
  const u = new URL(uri);
  if (u.protocol !== "http:") return false;
  return registered.some((r) => {
    if (!redirectAllowed(r)) return false;
    const known = new URL(r);
    return (
      known.protocol === "http:" &&
      known.hostname === u.hostname &&
      known.pathname === u.pathname &&
      known.search === u.search
    );
  });
}

/** A name for the consent page: one short, printable line. */
const ClientName = z.string().transform((n) =>
  n
    .replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60),
);
const RedirectUris = z.array(z.string().max(1000).refine(redirectAllowed)).min(1).max(20);
const Registration = z.object({
  client_name: ClientName.optional(),
  redirect_uris: RedirectUris,
});
const Metadata = z.object({
  client_id: z.string(),
  client_name: ClientName,
  redirect_uris: RedirectUris,
});

const AuthorizeRequest = z.object({
  response_type: z.literal("code", "only response_type=code is supported"),
  client_id: z.string().min(1).max(1000),
  redirect_uri: z.string().min(1).max(1000),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "PKCE is required"),
  code_challenge_method: z.literal("S256", "PKCE must use S256"),
  state: z.string().max(4000).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().max(1000).optional(),
});
export type AuthorizeRequest = z.infer<typeof AuthorizeRequest>;

export interface Access {
  userId: string;
  grantId: string;
  clientName: string;
}

export class OAuth {
  private readonly documents = new Map<string, { at: number; client: Client }>();

  constructor(
    private readonly db: Db,
    /** This server's public https origin, without a trailing slash. */
    readonly issuer: string,
    private readonly fetchMetadata: FetchMetadata,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get resource() {
    return `${this.issuer}/mcp`;
  }

  /** RFC 8414. */
  serverMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      registration_endpoint: `${this.issuer}/register`,
      revocation_endpoint: `${this.issuer}/revoke`,
      scopes_supported: [SCOPE, "offline_access"],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** RFC 9728. */
  resourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Tidysum",
    };
  }

  /** RFC 7591, for agents that can't name themselves by an address. */
  async register(body: unknown) {
    const parsed = Registration.safeParse(body);
    if (!parsed.success) {
      const uris = parsed.error.issues.some((i) => i.path[0] === "redirect_uris");
      throw new OAuthError(
        uris ? "invalid_redirect_uri" : "invalid_client_metadata",
        uris ? "redirect_uris must be https, loopback http or an app's own scheme" : "bad metadata",
      );
    }
    const id = `dyn_${newToken()}`;
    const name = parsed.data.client_name || "An agent";
    const redirectUris = parsed.data.redirect_uris;
    const at = this.now();
    await this.db.insert(oauthClient).values({ id, name, redirectUris, createdAt: at });
    return {
      client_id: id,
      client_id_issued_at: Math.floor(at.getTime() / 1000),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  private async client(id: string): Promise<Client> {
    if (!isMetadataUrl(id)) {
      const [row] = await this.db.select().from(oauthClient).where(eq(oauthClient.id, id));
      if (!row) throw new OAuthError("invalid_client", "Tidysum doesn't know this agent.");
      return row;
    }
    const at = this.now().getTime();
    const known = this.documents.get(id);
    if (known && at - known.at < METADATA_CACHE_MS) return known.client;
    const read = Metadata.safeParse(await this.fetchMetadata(id).catch(() => null));
    if (!read.success || read.data.client_id !== id) {
      throw new OAuthError("invalid_client", "Tidysum couldn't read who this agent is.");
    }
    const client = { id, name: read.data.client_name, redirectUris: read.data.redirect_uris };
    if (this.documents.size > 1000) this.documents.clear();
    this.documents.set(id, { at, client });
    return client;
  }

  /**
   * Checks a request to connect. An OAuthError here is shown on Tidysum's own page and never sent
   * on, even once the client and its address check out: anyone can register any address, so a
   * bad request would otherwise send a signed-in person anywhere without asking them.
   */
  async check(
    params: Record<string, string>,
  ): Promise<{ client: Client; request: AuthorizeRequest }> {
    const { client_id: id = "", redirect_uri: uri = "" } = params;
    const client = await this.client(id.slice(0, 1000));
    if (!redirectMatches(uri, client.redirectUris)) {
      throw new OAuthError(
        "invalid_request",
        "This agent asked to send you to an unknown address.",
      );
    }
    const parsed = AuthorizeRequest.safeParse(params);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new OAuthError(
        issue?.path[0] === "response_type" ? "unsupported_response_type" : "invalid_request",
        issue?.message ?? "bad request",
      );
    }
    if (!this.isThisServer(parsed.data.resource)) {
      throw new OAuthError("invalid_target", `resource must be ${this.resource}`);
    }
    return { client, request: parsed.data };
  }

  /** Older clients leave `resource` out; there is only one it could mean here. */
  private isThisServer(resource: string | undefined) {
    return (
      resource === undefined || [this.resource, this.issuer, `${this.issuer}/`].includes(resource)
    );
  }

  /** Where the person goes next, with this server named (RFC 9207). */
  private back(uri: string, params: Record<string, string | undefined>): string {
    const u = new URL(uri);
    for (const [k, v] of Object.entries({ ...params, iss: this.issuer })) {
      if (v !== undefined) u.searchParams.set(k, v);
    }
    return u.toString();
  }

  deny(request: AuthorizeRequest) {
    return this.back(request.redirect_uri, { error: "access_denied", state: request.state });
  }

  /** The person said yes: a grant, and a code good for a minute. */
  async approve(userId: string, client: Client, request: AuthorizeRequest): Promise<string> {
    const code = newToken();
    const at = this.now();
    await this.db.transaction(async (tx) => {
      const [grant] = await tx
        .insert(oauthGrant)
        .values({ userId, clientId: client.id, clientName: client.name, createdAt: at })
        .returning({ id: oauthGrant.id });
      if (!grant) throw new Error("grant insert returned no row");
      await tx.insert(oauthToken).values({
        tokenHash: hashToken(code),
        grantId: grant.id,
        kind: "code",
        expiresAt: new Date(at.getTime() + CODE_MS),
        redirectUri: request.redirect_uri,
        codeChallenge: request.code_challenge,
      });
    });
    return this.back(request.redirect_uri, { code, state: request.state });
  }

  /** The token endpoint. */
  async token(params: Record<string, string>) {
    if (!this.isThisServer(params.resource)) {
      throw new OAuthError("invalid_target", `resource must be ${this.resource}`);
    }
    if (params.grant_type === "authorization_code") {
      const challenge = createHash("sha256")
        .update(params.code_verifier ?? "")
        .digest("base64url");
      return this.exchange("code", params.code, params.client_id, (t) => {
        // OAuth 2.1 clients leave redirect_uri out here; one that is sent must match.
        const uri = params.redirect_uri;
        return t.codeChallenge === challenge && (uri === undefined || uri === t.redirectUri);
      });
    }
    if (params.grant_type === "refresh_token") {
      return this.exchange("refresh", params.refresh_token, params.client_id, () => true);
    }
    throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
  }

  private async exchange(
    kind: "code" | "refresh",
    token: string | undefined,
    clientId: string | undefined,
    matches: (t: typeof oauthToken.$inferSelect) => boolean,
  ) {
    const bad = new OAuthError("invalid_grant", "Connect Tidysum again.");
    if (!token) throw bad;
    const at = this.now();
    const issued = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ token: oauthToken, clientId: oauthGrant.clientId })
        .from(oauthToken)
        .innerJoin(oauthGrant, eq(oauthGrant.id, oauthToken.grantId))
        .where(and(eq(oauthToken.tokenHash, hashToken(token)), eq(oauthToken.kind, kind)))
        .for("update");
      if (!row || row.clientId !== clientId || row.token.expiresAt <= at) return null;
      const { grantId, usedAt } = row.token;
      const retry = kind === "refresh" && usedAt && at.getTime() - usedAt.getTime() < RETRY_MS;
      if ((usedAt && !retry) || !matches(row.token)) {
        // Used twice, or a code in the wrong hands: whoever holds the rest loses it too.
        await tx.delete(oauthGrant).where(eq(oauthGrant.id, grantId));
        return null;
      }
      if (!usedAt) {
        await tx
          .update(oauthToken)
          .set({ usedAt: at })
          .where(eq(oauthToken.tokenHash, row.token.tokenHash));
      }
      const access = newToken();
      const refresh = newToken();
      await tx.insert(oauthToken).values([
        {
          tokenHash: hashToken(access),
          grantId,
          kind: "access",
          expiresAt: new Date(at.getTime() + ACCESS_SECONDS * 1000),
        },
        {
          tokenHash: hashToken(refresh),
          grantId,
          kind: "refresh",
          expiresAt: new Date(at.getTime() + REFRESH_MS),
        },
      ]);
      return { access, refresh };
    });
    if (!issued) throw bad;
    return {
      access_token: issued.access,
      token_type: "Bearer",
      expires_in: ACCESS_SECONDS,
      refresh_token: issued.refresh,
      scope: SCOPE,
    };
  }

  /** Who an MCP request acts for, or null. */
  async access(token: string): Promise<Access | null> {
    const at = this.now();
    const [row] = await this.db
      .select({
        userId: oauthGrant.userId,
        grantId: oauthGrant.id,
        clientName: oauthGrant.clientName,
        lastUsedAt: oauthGrant.lastUsedAt,
      })
      .from(oauthToken)
      .innerJoin(oauthGrant, eq(oauthGrant.id, oauthToken.grantId))
      .where(
        and(
          eq(oauthToken.tokenHash, hashToken(token)),
          eq(oauthToken.kind, "access"),
          gt(oauthToken.expiresAt, at),
        ),
      );
    if (!row) return null;
    const { lastUsedAt, ...access } = row;
    if (!lastUsedAt || at.getTime() - lastUsedAt.getTime() > 60_000) {
      await this.db
        .update(oauthGrant)
        .set({ lastUsedAt: at })
        .where(eq(oauthGrant.id, row.grantId));
    }
    return access;
  }

  /** RFC 7009: the agent signs itself out. Either token ends the whole grant. */
  async revoke(token: string) {
    await this.db
      .delete(oauthGrant)
      .where(
        eq(
          oauthGrant.id,
          sql`(select ${oauthToken.grantId} from ${oauthToken} where ${oauthToken.tokenHash} = ${hashToken(token)})`,
        ),
      );
  }

  grants(userId: string) {
    return this.db
      .select({
        id: oauthGrant.id,
        name: oauthGrant.clientName,
        createdAt: oauthGrant.createdAt,
        lastUsedAt: oauthGrant.lastUsedAt,
      })
      .from(oauthGrant)
      .where(eq(oauthGrant.userId, userId))
      .orderBy(oauthGrant.createdAt);
  }

  async disconnect(userId: string, grantId: string) {
    await this.db
      .delete(oauthGrant)
      .where(and(eq(oauthGrant.id, grantId), eq(oauthGrant.userId, userId)));
  }

  async disconnectAll(userId: string) {
    await this.db.delete(oauthGrant).where(eq(oauthGrant.userId, userId));
  }

  /** Expired tokens, grants nothing can use any more, and registrations nobody went on with. */
  async prune() {
    const at = this.now();
    await this.db.delete(oauthToken).where(lt(oauthToken.expiresAt, at));
    const tokens = this.db
      .select({ one: sql`1` })
      .from(oauthToken)
      .where(eq(oauthToken.grantId, oauthGrant.id));
    await this.db.delete(oauthGrant).where(notExists(tokens));
    const grants = this.db
      .select({ one: sql`1` })
      .from(oauthGrant)
      .where(eq(oauthGrant.clientId, oauthClient.id));
    await this.db
      .delete(oauthClient)
      .where(
        and(
          lt(oauthClient.createdAt, new Date(at.getTime() - CLIENT_UNUSED_MS)),
          notExists(grants),
        ),
      );
  }
}
