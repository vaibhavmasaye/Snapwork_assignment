/**
 * ====================================================================================================
 * ORDERS API — order business logic (the "transactional outbox" pattern lives here).
 * WHAT create(): inside one DB transaction:
 *   1. lock the session row (FOR SHARE) so a logout cannot race with this order
 *   2. INSERT sender.orders
 *   3. INSERT sender.order_requests (idempotency receipt) ON CONFLICT DO NOTHING
 *        -> conflict means this key was used before: rollback and replay the stored answer (or 409)
 *   4. INSERT sender.outbox (the order.created event, serialized once, status 'pending')
 *   5. COMMIT -> order and event exist together or not at all (no lost webhook, no ghost webhook)
 * WHAT get(): order + delivery status (pending/delivered/failed) read from the outbox row.
 * CALLED BY: order-routes.ts.
 * NEXT:   the outbox row is picked up by apps/dispatcher/worker.ts (separate process).
 * ====================================================================================================
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Clock } from "../../packages/clock.js";
import { ORDER_CREATED, serializeOrderCreated } from "../../packages/contracts/order-created.js";
import type { Db } from "../../packages/db/pool.js";
import { DependencyUnavailableError, HttpError, unauthorized, withDb } from "../../packages/http/errors.js";

export type DeliveryStatus = "pending" | "delivered" | "failed";

export interface OrderView {
  id: string;
  sku: string;
  quantity: number;
  createdAt: string;
  deliveryStatus: DeliveryStatus;
}

export interface CreateOrderInput {
  userId: string;
  sessionId: string;
  idempotencyKey: string;
  sku: string;
  quantity: number;
}

export interface CreateOrderResult {
  status: number;
  body: OrderView;
  replayed: boolean;
}

export function toDeliveryStatus(outboxStatus: string): DeliveryStatus {
  if (outboxStatus === "delivered") return "delivered";
  if (outboxStatus === "failed") return "failed";
  return "pending";
}

export function createOrderService({ db, clock }: { db: Db; clock: Clock }) {
  async function connect(): Promise<pg.PoolClient> {
    if (!db.connect) throw new DependencyUnavailableError(new Error("database does not support transactions"));
    return withDb(() => db.connect!());
  }

  async function replayOrConflict(input: CreateOrderInput): Promise<CreateOrderResult> {
    const existing = await withDb(() =>
      db.query<{ request_normalized: { sku: string; quantity: number }; response_status: number; response_body: OrderView }>(
        `SELECT request_normalized, response_status, response_body
           FROM sender.order_requests WHERE user_id = $1 AND idempotency_key = $2`,
        [input.userId, input.idempotencyKey],
      ),
    );
    const row = existing.rows[0];
    if (!row) throw new DependencyUnavailableError(new Error("idempotency receipt vanished"));
    if (row.request_normalized.sku !== input.sku || row.request_normalized.quantity !== input.quantity) {
      throw new HttpError(409, "idempotency_conflict", "This Idempotency-Key was already used with a different request.");
    }
    return { status: row.response_status, body: row.response_body, replayed: true };
  }

  /**
   * Creates the order, its idempotency receipt and its outbox event in one transaction.
   * Never waits for the receiver.
   */
  async function create(input: CreateOrderInput): Promise<CreateOrderResult> {
    const client = await connect();
    let released = false;
    let failed: Error | undefined;
    try {
      await withDb(() => client.query("BEGIN"));
      const now = clock.now();

      // STEP 1: the session must still be live. Lock the session row so a logout that commits first makes this request fail, and a logout
      // that starts later waits for this transaction.
      const live = await withDb(() =>
        client.query(
          `SELECT 1 FROM sender.sessions
            WHERE id = $1 AND revoked_at IS NULL AND idle_expires_at > $2 AND absolute_expires_at > $2
            FOR SHARE`,
          [input.sessionId, now],
        ),
      );
      if (live.rowCount !== 1) {
        await client.query("ROLLBACK");
        throw unauthorized();
      }

      const orderId = randomUUID();
      const eventId = randomUUID();
      const body: OrderView = {
        id: orderId,
        sku: input.sku,
        quantity: input.quantity,
        createdAt: now.toISOString(),
        deliveryStatus: "pending",
      };

      // STEP 2: the order itself.
      await withDb(() =>
        client.query("INSERT INTO sender.orders (id, user_id, sku, quantity, created_at) VALUES ($1, $2, $3, $4, $5)", [
          orderId,
          input.userId,
          input.sku,
          input.quantity,
          now,
        ]),
      );

      // STEP 3: the idempotency receipt (stores the exact response we are about to send).
      // ON CONFLICT waits for a concurrent transaction holding the same key, then reports the conflict.
      const receipt = await withDb(() =>
        client.query(
          `INSERT INTO sender.order_requests
             (user_id, idempotency_key, request_normalized, response_status, response_body, order_id, created_at)
           VALUES ($1, $2, $3, 201, $4, $5, $6)
           ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
          [input.userId, input.idempotencyKey, JSON.stringify({ sku: input.sku, quantity: input.quantity }), JSON.stringify(body), orderId, now],
        ),
      );
      // Receipt already existed -> this is a retry of an earlier request: undo our insert and replay the old answer.
      if (receipt.rowCount !== 1) {
        await withDb(() => client.query("ROLLBACK"));
        client.release();
        released = true;
        return await replayOrConflict(input);
      }

      // STEP 4: the outbox event, in the same transaction. The dispatcher (separate process) sends it later.
      const payload = serializeOrderCreated(eventId, now, { orderId, sku: input.sku, quantity: input.quantity });
      await withDb(() =>
        client.query(
          `INSERT INTO sender.outbox (event_id, order_id, event_type, payload, status, attempts, next_attempt_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'pending', 0, $5, $5, $5)`,
          [eventId, orderId, ORDER_CREATED, payload, now],
        ),
      );
      // STEP 5: commit. From here the order and its event are durable together.
      await withDb(() => client.query("COMMIT"));
      return { status: 201, body, replayed: false };
    } catch (err) {
      // Any failure, including an unexpected uniqueness race, rolls back and is never reported as success.
      if (!released) await client.query("ROLLBACK").catch(() => {});
      // A storage error may have broken the connection: destroy it rather than return it to the pool.
      if (!(err instanceof HttpError)) failed = err instanceof Error ? err : new Error("transaction failed");
      throw err;
    } finally {
      if (!released) client.release(failed);
    }
  }

  /** Owner-scoped lookup: a missing order and someone else's order look the same. */
  async function get(userId: string, orderId: string): Promise<OrderView | null> {
    const result = await withDb(() =>
      db.query<{ id: string; sku: string; quantity: number; created_at: Date; status: string }>(
        `SELECT o.id, o.sku, o.quantity, o.created_at, ob.status
           FROM sender.orders o JOIN sender.outbox ob ON ob.order_id = o.id
          WHERE o.id = $1 AND o.user_id = $2`,
        [orderId, userId],
      ),
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      sku: row.sku,
      quantity: row.quantity,
      createdAt: row.created_at.toISOString(),
      deliveryStatus: toDeliveryStatus(row.status),
    };
  }

  return { create, get };
}

export type OrderService = ReturnType<typeof createOrderService>;
