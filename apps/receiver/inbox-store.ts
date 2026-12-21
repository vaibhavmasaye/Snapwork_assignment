/**
 * ====================================================================================================
 * RECEIVER — idempotent storage ("inbox" pattern).
 * WHAT:   In one transaction: INSERT receiver.inbox (unique producer_id + event_id) and receiver.notifications.
 *         Same event again with the same bytes -> "duplicate" (204, nothing new written).
 *         Same event id with different bytes -> "conflict" (409).
 * WHY:    The dispatcher retries, so the same event can arrive more than once. This makes the effect happen once.
 * CALLED BY: webhook-route.ts.   NEXT: database only.
 * ====================================================================================================
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import type { OrderCreatedData } from "../../packages/contracts/order-created.js";
import type { Db } from "../../packages/db/pool.js";
import { DependencyUnavailableError, withDb } from "../../packages/http/errors.js";

export type AcceptResult = "created" | "duplicate" | "conflict";

/**
 * Records one inbox receipt and one notification in a single transaction.
 * An exact duplicate (same producer, event ID and bytes) changes nothing; the same ID with other bytes is a conflict.
 * A concurrent duplicate waits on the unique index until the first transaction commits or rolls back.
 */
export function createInboxStore(db: Db) {
  async function accept(producerId: string, eventId: string, rawBody: Buffer, data: OrderCreatedData): Promise<AcceptResult> {
    const digest = createHash("sha256").update(rawBody).digest();
    if (!db.connect) throw new DependencyUnavailableError(new Error("database does not support transactions"));
    const client: pg.PoolClient = await withDb(() => db.connect!());
    let failed: unknown;
    try {
      await withDb(() => client.query("BEGIN"));
      const inserted = await withDb(() =>
        client.query<{ id: string }>(
          `INSERT INTO receiver.inbox (producer_id, event_id, content_digest) VALUES ($1, $2, $3)
           ON CONFLICT (producer_id, event_id) DO NOTHING RETURNING id`,
          [producerId, eventId, digest],
        ),
      );
      const inboxId = inserted.rows[0]?.id;
      if (!inboxId) {
        const existing = await withDb(() =>
          client.query<{ content_digest: Buffer }>(
            "SELECT content_digest FROM receiver.inbox WHERE producer_id = $1 AND event_id = $2",
            [producerId, eventId],
          ),
        );
        await withDb(() => client.query("COMMIT"));
        const stored = existing.rows[0]?.content_digest;
        if (!stored) throw new DependencyUnavailableError(new Error("inbox row vanished"));
        return stored.equals(digest) ? "duplicate" : "conflict";
      }
      await withDb(() =>
        client.query("INSERT INTO receiver.notifications (inbox_id, order_id, sku, quantity) VALUES ($1, $2, $3, $4)", [
          inboxId,
          data.orderId,
          data.sku,
          data.quantity,
        ]),
      );
      await withDb(() => client.query("COMMIT"));
      return "created";
    } catch (err) {
      failed = err;
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      // A client whose transaction failed may be broken: destroy it instead of returning it to the pool.
      client.release(failed instanceof Error ? failed : undefined);
    }
  }

  return { accept };
}
