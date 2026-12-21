/**
 * ====================================================================================================
 * ORDERS API — session logic (all session data lives in Postgres, table sender.sessions).
 * WHAT:   login()     -> verify password (users.ts), make a random 32-byte token, store only its SHA-256 digest
 *         validate()  -> one UPDATE ... RETURNING: checks not revoked / not expired AND slides the 30-min idle timer
 *         revoke()    -> logout: sets revoked_at
 *         csrfMatches -> CSRF token = HMAC(secret, token); compared in constant time
 * WHY DIGEST: if the database leaks, the stored digests cannot be used as cookies.
 * CALLED BY: http.ts (requireSession/requireCsrf), session-routes.ts.
 * NEXT:   users.ts (password hashing) and the database.
 * ====================================================================================================
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Clock } from "../../packages/clock.js";
import type { Db } from "../../packages/db/pool.js";
import { withDb } from "../../packages/http/errors.js";
import { dummyPasswordHash, normalizeEmail, verifyPassword } from "./users.js";

export const IDLE_TIMEOUT_MS = 30 * 60_000;
export const ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60_000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface SessionContext {
  sessionId: string;
  userId: string;
  csrfToken: string;
}

export interface NewSession {
  token: string;
  userId: string;
  csrfToken: string;
}

export interface SessionServiceDeps {
  db: Db;
  clock: Clock;
  csrfSecret: string;
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export function createSessionService({ db, clock, csrfSecret }: SessionServiceDeps) {
  /** The CSRF token is derived from the session token, so it is never stored and differs from it. */
  function csrfTokenFor(token: string): string {
    return createHmac("sha256", csrfSecret).update(`csrf.v1:${token}`).digest("base64url");
  }

  function csrfMatches(token: string, presented: string | undefined): boolean {
    if (!presented) return false;
    const expected = Buffer.from(csrfTokenFor(token));
    const actual = Buffer.from(presented);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async function login(email: string, password: string, previousToken?: string): Promise<NewSession | null> {
    const user = await withDb(() =>
      db.query<{ id: string; password_hash: string }>("SELECT id, password_hash FROM sender.users WHERE email = $1", [
        normalizeEmail(email),
      ]),
    );
    const row = user.rows[0];
    // Unknown accounts still pay for one Argon2 verification.
    const ok = await verifyPassword(row?.password_hash ?? (await dummyPasswordHash()), password);
    if (!row || !ok) return null;

    const token = randomBytes(32).toString("base64url");
    const now = clock.now();
    const absolute = new Date(now.getTime() + ABSOLUTE_TIMEOUT_MS);
    const idle = new Date(Math.min(now.getTime() + IDLE_TIMEOUT_MS, absolute.getTime()));
    if (previousToken && TOKEN_PATTERN.test(previousToken)) await revoke(previousToken);
    await withDb(() =>
      db.query(
        `INSERT INTO sender.sessions (user_id, token_digest, created_at, last_activity_at, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, $3, $4, $5)`,
        [row.id, digest(token), now, idle, absolute],
      ),
    );
    return { token, userId: row.id, csrfToken: csrfTokenFor(token) };
  }

  /** Returns the session if it is live, and slides its idle deadline (never past the absolute deadline). */
  async function validate(token: string | undefined): Promise<SessionContext | null> {
    if (!token || !TOKEN_PATTERN.test(token)) return null;
    const now = clock.now();
    const result = await withDb(() =>
      db.query<{ id: string; user_id: string }>(
        `UPDATE sender.sessions
            SET last_activity_at = $2,
                idle_expires_at = LEAST($3::timestamptz, absolute_expires_at)
          WHERE token_digest = $1
            AND revoked_at IS NULL
            AND idle_expires_at > $2
            AND absolute_expires_at > $2
        RETURNING id, user_id`,
        [digest(token), now, new Date(now.getTime() + IDLE_TIMEOUT_MS)],
      ),
    );
    const row = result.rows[0];
    return row ? { sessionId: row.id, userId: row.user_id, csrfToken: csrfTokenFor(token) } : null;
  }

  async function revoke(token: string): Promise<void> {
    await withDb(() =>
      db.query("UPDATE sender.sessions SET revoked_at = $2 WHERE token_digest = $1 AND revoked_at IS NULL", [
        digest(token),
        clock.now(),
      ]),
    );
  }

  return { login, validate, revoke, csrfMatches };
}

export type SessionService = ReturnType<typeof createSessionService>;
