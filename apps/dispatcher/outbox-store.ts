/**
 * ====================================================================================================
 * DISPATCHER — every SQL statement on the outbox queue (table sender.outbox).
 * STATE MACHINE:  pending --claim--> leased --2xx--> delivered
 *                                    leased --transient--> pending (later)  or  failed (after 5 attempts)
 *                                    leased --permanent--> failed
 *                                    leased --lease expired--> claimable again (or failed if it was the 5th)
 * WHAT:   claim, markDelivered, scheduleRetry, markFailed (all lease-token guarded), backlog (metrics), cleanup.
 * RULE:   No network call ever happens inside a DB transaction here; transactions stay short.
 * CALLED BY: worker.ts.   NEXT: database only.
 * ====================================================================================================
 */
import type pg from "pg";
import type { Db } from "../../packages/db/pool.js";
import { LEASE_MS, MAX_CLAIMS } from "./retry.js";

export interface ClaimedEvent {
  eventId: string;
  payload: string;
  attempts: number;
  leaseToken: string;
}

type FailureCategory = "retries_exhausted" | "permanent_rejection" | "redirect_rejected" | "lease_expired_final";

/** All queue state changes. Network calls never happen inside these transactions. */
export function createOutboxStore(db: Db) {
  async function inTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    if (!db.connect) throw new Error("database does not support transactions");
    const client = await db.connect();
    let failed: unknown;
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      failed = err;
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release(failed instanceof Error ? failed : undefined);
    }
  }

  /**
   * In one short transaction: expire final leases that ran out, then lease up to `limit` due events
   * (pending and due, or leased with an expired lease) that other workers have not locked.
   */
  async function claim(now: Date, limit: number): Promise<ClaimedEvent[]> {
    return inTransaction(async (client) => {
      // (a) A worker crashed while holding the 5th and last attempt: give up on that event.
      await client.query(
        `UPDATE sender.outbox
            SET status = 'failed', failure_category = 'lease_expired_final',
                lease_token = NULL, lease_expires_at = NULL, updated_at = $1
          WHERE status = 'leased' AND lease_expires_at <= $1 AND attempts >= $2`,
        [now, MAX_CLAIMS],
      );
      // (b) Pick due rows nobody else has locked (SKIP LOCKED), count the attempt, give them a fresh lease token.
      const claimed = await client.query<{ event_id: string; payload: string; attempts: number; lease_token: string }>(
        `WITH due AS (
           SELECT event_id FROM sender.outbox
            WHERE ((status = 'pending' AND next_attempt_at <= $1)
                OR (status = 'leased' AND lease_expires_at <= $1))
              AND attempts < $3
            ORDER BY next_attempt_at
            LIMIT $2
            FOR UPDATE SKIP LOCKED
         )
         UPDATE sender.outbox o
            SET status = 'leased', attempts = o.attempts + 1, lease_token = gen_random_uuid(),
                lease_expires_at = $1::timestamptz + make_interval(secs => $4::double precision / 1000), updated_at = $1
           FROM due WHERE o.event_id = due.event_id
         RETURNING o.event_id, o.payload, o.attempts, o.lease_token`,
        [now, limit, MAX_CLAIMS, LEASE_MS],
      );
      return claimed.rows.map((r) => ({ eventId: r.event_id, payload: r.payload, attempts: r.attempts, leaseToken: r.lease_token }));
    });
  }

  /** Each finalize applies only while the caller still holds the lease. Returns false for a stale worker. */
  async function markDelivered(eventId: string, leaseToken: string, now: Date): Promise<boolean> {
    const r = await db.query(
      `UPDATE sender.outbox SET status = 'delivered', lease_token = NULL, lease_expires_at = NULL, updated_at = $3
        WHERE event_id = $1 AND lease_token = $2 AND status = 'leased'`,
      [eventId, leaseToken, now],
    );
    return r.rowCount === 1;
  }

  async function scheduleRetry(eventId: string, leaseToken: string, now: Date, delayMs: number): Promise<"retry" | "failed" | "stale"> {
    const r = await db.query<{ status: string }>(
      `UPDATE sender.outbox
          SET status = CASE WHEN attempts >= $4 THEN 'failed' ELSE 'pending' END,
              failure_category = CASE WHEN attempts >= $4 THEN 'retries_exhausted' END,
              next_attempt_at = $3::timestamptz + make_interval(secs => $5::double precision / 1000),
              lease_token = NULL, lease_expires_at = NULL, updated_at = $3
        WHERE event_id = $1 AND lease_token = $2 AND status = 'leased'
        RETURNING status`,
      [eventId, leaseToken, now, MAX_CLAIMS, delayMs],
    );
    const status = r.rows[0]?.status;
    return status === undefined ? "stale" : status === "failed" ? "failed" : "retry";
  }

  async function markFailed(eventId: string, leaseToken: string, now: Date, category: FailureCategory): Promise<boolean> {
    const r = await db.query(
      `UPDATE sender.outbox SET status = 'failed', failure_category = $4, lease_token = NULL, lease_expires_at = NULL, updated_at = $3
        WHERE event_id = $1 AND lease_token = $2 AND status = 'leased'`,
      [eventId, leaseToken, now, category],
    );
    return r.rowCount === 1;
  }

  /** Queue backlog for metrics: due events and the age of the oldest one. */
  async function backlog(now: Date): Promise<{ due: number; oldestDueAgeSeconds: number; failed: number }> {
    const r = await db.query<{ due: string; oldest: Date | null; failed: string }>(
      `SELECT count(*) FILTER (WHERE (status = 'pending' AND next_attempt_at <= $1) OR (status = 'leased' AND lease_expires_at <= $1)) AS due,
              min(CASE WHEN status = 'pending' AND next_attempt_at <= $1 THEN next_attempt_at
                       WHEN status = 'leased' AND lease_expires_at <= $1 THEN lease_expires_at END) AS oldest,
              count(*) FILTER (WHERE status = 'failed') AS failed
         FROM sender.outbox`,
      [now],
    );
    const row = r.rows[0]!;
    return {
      due: Number(row.due),
      oldestDueAgeSeconds: row.oldest ? Math.max(0, Math.round((now.getTime() - row.oldest.getTime()) / 1000)) : 0,
      failed: Number(row.failed),
    };
  }

  /** Retention: drop ended sessions and old rate-limit windows. Never touches the outbox. */
  async function cleanup(now: Date): Promise<{ sessions: number; loginAttempts: number }> {
    const s = await db.query(
      `DELETE FROM sender.sessions
        WHERE (revoked_at IS NOT NULL AND revoked_at < $1::timestamptz - interval '1 day')
           OR absolute_expires_at < $1::timestamptz - interval '1 day'
           OR idle_expires_at < $1::timestamptz - interval '1 day'`,
      [now],
    );
    const a = await db.query("DELETE FROM sender.login_attempts WHERE window_start < $1::timestamptz - interval '1 day'", [now]);
    return { sessions: s.rowCount ?? 0, loginAttempts: a.rowCount ?? 0 };
  }

  return { claim, markDelivered, scheduleRetry, markFailed, backlog, cleanup };
}

export type OutboxStore = ReturnType<typeof createOutboxStore>;
