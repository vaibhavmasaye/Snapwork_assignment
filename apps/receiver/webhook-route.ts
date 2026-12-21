/**
 * ====================================================================================================
 * RECEIVER — POST /internal/webhooks/orders. Checks run in this exact order (cheapest/safest first):
 *   1. size      -> raw body max 16 KiB                        (413)
 *   2. media     -> Content-Type application/json              (415)
 *   3. auth      -> HMAC signature + key id + timestamp ±5 min (401)  [packages/contracts/webhook-auth.ts]
 *   4. envelope  -> valid JSON with eventId/type/version/...  (400)
 *   5. type      -> only order.created version 1               (422)
 *   6. data      -> {orderId, sku, quantity}                   (400)
 *   7. dedupe + save in one transaction (inbox-store.ts) -> 204, or 409 if same eventId with different bytes
 * WHY AUTH BEFORE PARSING: we never parse or store bytes from an unauthenticated sender.
 * CALLED BY: app.ts.   NEXT: inbox-store.ts. The 204/4xx/5xx answer goes back to apps/dispatcher/http-delivery.ts.
 * ====================================================================================================
 */
import express, { Router } from "express";
import {
  EventEnvelope,
  ORDER_CREATED,
  ORDER_CREATED_VERSION,
  OrderCreatedData,
} from "../../packages/contracts/order-created.js";
import { verifyWebhook } from "../../packages/contracts/webhook-auth.js";
import type { Clock } from "../../packages/clock.js";
import { MAX_BODY_BYTES } from "../../packages/http/common.js";
import { HttpError } from "../../packages/http/errors.js";
import type { createInboxStore } from "./inbox-store.js";

export interface ReceiverRouteDeps {
  clock: Clock;
  inbox: ReturnType<typeof createInboxStore>;
  /** Accepted key IDs (current and, during rotation, previous) mapped to their secrets. */
  keys: ReadonlyMap<string, Buffer>;
  producerId: string;
}

export function webhookRoutes({ clock, inbox, keys, producerId }: ReceiverRouteDeps): Router {
  const router = Router();

  router.post(
    "/internal/webhooks/orders",
    // 1. Size: read at most 16 KiB of raw bytes, whatever the media type.
    express.raw({ type: () => true, limit: MAX_BODY_BYTES, inflate: false }),
    async (req, res) => {
      // 2. Media type.
      const contentTypes = req.headersDistinct["content-type"];
      if (contentTypes?.length !== 1 || !req.is("application/json")) {
        throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
      }
      const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

      // 3. Authenticity and freshness over the exact raw bytes, before any parsing.
      const verified = verifyWebhook(req.headersDistinct, raw, keys, clock.now());
      if (!verified.ok) {
        res.locals.logFields = { authFailure: verified.reason };
        throw new HttpError(401, "unauthorized", "Webhook authentication failed.");
      }

      // 4. Envelope.
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new HttpError(400, "invalid_envelope", "Body is not valid JSON.");
      }
      const envelope = EventEnvelope.safeParse(json);
      if (!envelope.success) throw new HttpError(400, "invalid_envelope", "Event envelope is invalid.");

      // 5. Supported type and version.
      if (envelope.data.type !== ORDER_CREATED || envelope.data.version !== ORDER_CREATED_VERSION) {
        throw new HttpError(422, "unsupported_event", "Unsupported event type or version.");
      }
      const data = OrderCreatedData.safeParse(envelope.data.data);
      if (!data.success) throw new HttpError(400, "invalid_envelope", "Event data is invalid.");

      // 6. Deduplicate and record atomically. 204 only after commit.
      const outcome = await inbox.accept(producerId, envelope.data.eventId, raw, data.data);
      res.locals.logFields = { eventId: envelope.data.eventId, keyId: verified.keyId, outcome };
      if (outcome === "conflict") {
        throw new HttpError(409, "event_conflict", "Event ID was already received with different content.");
      }
      res.status(204).end();
    },
  );

  return router;
}
