/**
 * ====================================================================================================
 * ORDERS API — login rate limiting.
 * WHAT:   Fixed-window counters stored in Postgres (sender.login_attempts), so all API instances share one limit.
 *         5 attempts per account and 20 per source IP every 15 minutes. The email is hashed before storing.
 * CALLED BY: session-routes.ts (before checking the password).   NEXT: database only.
 * ====================================================================================================
 */
import { createHash } from "node:crypto";
import type { Clock } from "../../packages/clock.js";
import type { Db } from "../../packages/db/pool.js";
import { withDb } from "../../packages/http/errors.js";

export interface RateLimitConfig {
  windowMs: number;
  perAccount: number;
  perSource: number;
}

/** Fixed-window counters in PostgreSQL, so every API instance shares one limit. */
export function createLoginRateLimiter({ db, clock, config }: { db: Db; clock: Clock; config: RateLimitConfig }) {
  async function hit(bucket: string, limit: number): Promise<boolean> {
    const now = clock.now().getTime();
    const windowStart = new Date(now - (now % config.windowMs));
    const result = await withDb(() =>
      db.query<{ attempts: number }>(
        `INSERT INTO sender.login_attempts (bucket, window_start, attempts) VALUES ($1, $2, 1)
         ON CONFLICT (bucket, window_start) DO UPDATE SET attempts = sender.login_attempts.attempts + 1
         RETURNING attempts`,
        [bucket, windowStart],
      ),
    );
    return (result.rows[0]?.attempts ?? Infinity) <= limit;
  }

  /** Records one login attempt. Returns false when the account or the source is over its limit. */
  async function allowLoginAttempt(email: string, source: string): Promise<boolean> {
    // Hash the email so the counter table holds no personal data.
    const account = createHash("sha256").update(email).digest("base64url");
    // A blocked source must not keep consuming unrelated account quotas.
    if (!(await hit(`src:${source}`, config.perSource))) return false;
    return hit(`acct:${account}`, config.perAccount);
  }

  return { allowLoginAttempt };
}
