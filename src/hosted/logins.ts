import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { TokenCipher } from "../crypto/tokenCipher.js";
import type { Db } from "../db/client.js";
import { appUser, auditEvent, hostedInvite, hostedLogin, hostedSession } from "../db/schema.js";
import { parseCountry } from "../users.js";
import {
  hashPassword,
  hashToken,
  matchTotp,
  newRecoveryCodes,
  newToken,
  newTotpSecret,
  passwordMatches,
  recoveryHash,
} from "./secrets.js";

// People and their sign-ins on a shared server (decision 0045). Signing up takes an invite;
// signing in takes the password and a code from an authenticator app, always both.

/** Said to the person as it is. */
export class SignInRefused extends Error {}

const WRONG = "That email, password and code don't match.";
/** A session ends after half a day unused, and after two weeks whatever happens. */
const SESSION_IDLE_MS = 12 * 3_600_000;
const SESSION_MAX_MS = 14 * 86_400_000;

const Password = z
  .string()
  .min(12, "Use a password of at least 12 characters.")
  .max(200, "Use a password of at most 200 characters.");

const SignUp = z.object({
  invite: z.string().min(1, "You need an invite code.").max(100),
  name: z.string().trim().min(1, "What should Tidysum call you?").max(80),
  email: z.email("That doesn't look like an email address.").max(200),
  password: Password,
  country: z.string().max(2),
});

const lower = (email: string) => email.trim().toLowerCase();

export interface Session {
  userId: string;
  enrolling: boolean;
}

export class Logins {
  constructor(
    private readonly db: Db,
    private readonly cipher: TokenCipher,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** A new invite; the code is shown once and only its hash kept. */
  async invite(note: string, days = 14): Promise<string> {
    const code = newToken().slice(0, 24);
    await this.db.insert(hostedInvite).values({
      codeHash: hashToken(code),
      note,
      expiresAt: new Date(this.now().getTime() + days * 86_400_000),
    });
    return code;
  }

  /** Creates the person from an invite and returns a session that may only set up the second step. */
  async signUp(input: unknown): Promise<string> {
    const parsed = SignUp.safeParse(input);
    if (!parsed.success) {
      throw new SignInRefused(parsed.error.issues[0]?.message ?? "Something is missing.");
    }
    const { invite, name, email, password, country } = parsed.data;
    let code: string;
    try {
      code = parseCountry(country);
    } catch {
      throw new SignInRefused("Tidysum doesn't know that country yet.");
    }
    const passwordHash = await hashPassword(password);
    const userId = await this.db.transaction(async (tx) => {
      const used = await tx
        .update(hostedInvite)
        .set({ usedAt: this.now() })
        .where(
          and(
            eq(hostedInvite.codeHash, hashToken(invite.trim())),
            isNull(hostedInvite.usedAt),
            gt(hostedInvite.expiresAt, this.now()),
          ),
        )
        .returning({ hash: hostedInvite.codeHash });
      if (!used.length) throw new SignInRefused("That invite code isn't valid any more.");
      const [user] = await tx
        .insert(appUser)
        // Everything is on for everyone here, investments included (decision 0045).
        .values({ displayName: name, country: code, investingEnabled: true })
        .returning({ id: appUser.id });
      if (!user) throw new Error("user insert returned no row");
      const made = await tx
        .insert(hostedLogin)
        .values({
          userId: user.id,
          email: lower(email),
          passwordHash,
          totpCiphertext: this.cipher.encrypt(newTotpSecret(), user.id),
        })
        .onConflictDoNothing()
        .returning({ userId: hostedLogin.userId });
      // Rolls the invite back too, so it still works with another address.
      if (!made.length) throw new SignInRefused("That email already has an account. Sign in.");
      return user.id;
    });
    await this.audit(userId, "login.created");
    return this.start(userId, true);
  }

  /**
   * Email, password and code together, with one answer for whatever was wrong. Someone who never
   * finished the second step gets a session that can only finish it.
   */
  async signIn(
    email: string,
    password: string,
    code: string,
  ): Promise<{ token: string } & Session> {
    const [row] = await this.db
      .select()
      .from(hostedLogin)
      .where(eq(hostedLogin.email, lower(email)));
    if (!(await passwordMatches(password.slice(0, 200), row?.passwordHash)) || !row) {
      throw new SignInRefused(WRONG);
    }
    const { userId } = row;
    if (!row.totpConfirmedAt) {
      return { token: await this.start(userId, true), userId, enrolling: true };
    }
    if (!(await this.secondStep(userId, code))) throw new SignInRefused(WRONG);
    await this.audit(userId, "login.signed_in");
    return { token: await this.start(userId, false), userId, enrolling: false };
  }

  /** Uses up a code from the authenticator app, or a recovery code. False when it isn't one. */
  async secondStep(userId: string, code: string): Promise<boolean> {
    const [row] = await this.db.select().from(hostedLogin).where(eq(hostedLogin.userId, userId));
    if (!row) return false;
    const typed = code.replace(/\s/g, "");
    const step = matchTotp(this.cipher.decrypt(row.totpCiphertext, userId), typed, this.now());
    if (step !== null) {
      // Conditional, so the same code sent twice at once passes once.
      const used = await this.db
        .update(hostedLogin)
        .set({ totpLastStep: step })
        .where(and(eq(hostedLogin.userId, userId), lt(hostedLogin.totpLastStep, step)))
        .returning({ userId: hostedLogin.userId });
      return used.length > 0;
    }
    if (typed.length < 16) return false;
    const hash = recoveryHash(typed);
    const used = await this.db
      .update(hostedLogin)
      .set({ recoveryHashes: sql`array_remove(${hostedLogin.recoveryHashes}, ${hash})` })
      .where(and(eq(hostedLogin.userId, userId), sql`${hash} = any(${hostedLogin.recoveryHashes})`))
      .returning({ userId: hostedLogin.userId });
    if (used.length) await this.audit(userId, "login.recovery_code_used");
    return used.length > 0;
  }

  /** The authenticator secret, only while it is being set up. */
  async enrollment(userId: string): Promise<{ secret: string; email: string } | null> {
    const [row] = await this.db.select().from(hostedLogin).where(eq(hostedLogin.userId, userId));
    if (!row || row.totpConfirmedAt) return null;
    return { secret: this.cipher.decrypt(row.totpCiphertext, userId), email: row.email };
  }

  /** The first code: turns the account on. Returns a full session and the recovery codes, once. */
  async finishEnrollment(
    userId: string,
    code: string,
  ): Promise<{ token: string; recoveryCodes: string[] }> {
    if (!(await this.enrollment(userId)) || !(await this.secondStep(userId, code))) {
      throw new SignInRefused("That code isn't right. Type the newest one your app shows.");
    }
    const recoveryCodes = newRecoveryCodes();
    const done = await this.db
      .update(hostedLogin)
      .set({ totpConfirmedAt: this.now(), recoveryHashes: recoveryCodes.map(recoveryHash) })
      .where(and(eq(hostedLogin.userId, userId), isNull(hostedLogin.totpConfirmedAt)))
      .returning({ userId: hostedLogin.userId });
    if (!done.length) throw new SignInRefused("This account is already set up. Sign in.");
    // The session that set it up is replaced, never upgraded.
    await this.signOutEverywhere(userId);
    await this.audit(userId, "login.two_step_on");
    return { token: await this.start(userId, false), recoveryCodes };
  }

  private async start(userId: string, enrolling: boolean): Promise<string> {
    const token = newToken();
    const at = this.now();
    await this.db
      .insert(hostedSession)
      .values({ tokenHash: hashToken(token), userId, enrolling, createdAt: at, lastSeenAt: at });
    return token;
  }

  async session(token: string | undefined): Promise<Session | null> {
    if (!token) return null;
    const now = this.now().getTime();
    const tokenHash = hashToken(token);
    const [row] = await this.db
      .select()
      .from(hostedSession)
      .where(
        and(
          eq(hostedSession.tokenHash, tokenHash),
          gt(hostedSession.createdAt, new Date(now - SESSION_MAX_MS)),
          gt(hostedSession.lastSeenAt, new Date(now - SESSION_IDLE_MS)),
        ),
      );
    if (!row) return null;
    // An open page asks every few seconds; once a minute is often enough to write.
    if (now - row.lastSeenAt.getTime() > 60_000) {
      await this.db
        .update(hostedSession)
        .set({ lastSeenAt: new Date(now) })
        .where(eq(hostedSession.tokenHash, tokenHash));
    }
    return { userId: row.userId, enrolling: row.enrolling };
  }

  async signOut(token: string | undefined) {
    if (token)
      await this.db.delete(hostedSession).where(eq(hostedSession.tokenHash, hashToken(token)));
  }

  async signOutEverywhere(userId: string) {
    await this.db.delete(hostedSession).where(eq(hostedSession.userId, userId));
  }

  /** Password and code again, for the changes that matter most. */
  async confirm(userId: string, password: string, code: string) {
    const [row] = await this.db.select().from(hostedLogin).where(eq(hostedLogin.userId, userId));
    if (
      !(await passwordMatches(password.slice(0, 200), row?.passwordHash)) ||
      !(await this.secondStep(userId, code))
    ) {
      throw new SignInRefused("That password and code don't match.");
    }
  }

  /** Signs every browser out, this one included, and returns a new session for it. */
  async changePassword(userId: string, old: string, code: string, next: string): Promise<string> {
    const parsed = Password.safeParse(next);
    if (!parsed.success) {
      throw new SignInRefused(parsed.error.issues[0]?.message ?? "Use another password.");
    }
    await this.confirm(userId, old, code);
    await this.db
      .update(hostedLogin)
      .set({ passwordHash: await hashPassword(parsed.data) })
      .where(eq(hostedLogin.userId, userId));
    await this.signOutEverywhere(userId);
    await this.audit(userId, "login.password_changed");
    return this.start(userId, false);
  }

  async email(userId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ email: hostedLogin.email })
      .from(hostedLogin)
      .where(eq(hostedLogin.userId, userId));
    return row?.email ?? null;
  }

  /** Everyone whose accounts the server keeps in step: those who finished signing up. */
  async everyone(): Promise<string[]> {
    const rows = await this.db
      .select({ userId: hostedLogin.userId })
      .from(hostedLogin)
      .where(sql`${hostedLogin.totpConfirmedAt} is not null`);
    return rows.map((r) => r.userId);
  }

  async prune() {
    const now = this.now().getTime();
    await this.db
      .delete(hostedSession)
      .where(
        or(
          lt(hostedSession.createdAt, new Date(now - SESSION_MAX_MS)),
          lt(hostedSession.lastSeenAt, new Date(now - SESSION_IDLE_MS)),
        ),
      );
  }

  private audit(userId: string, event: string) {
    return this.db
      .insert(auditEvent)
      .values({ userId, at: this.now(), actor: "admin", event, proposalId: null, data: {} });
  }
}
