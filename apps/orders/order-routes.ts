/**
 * ====================================================================================================
 * ORDERS API — order endpoints.
 * FLOW (POST /v1/orders):
 *   1. requireAllowedOrigin -> requireSession -> requireCsrf -> jsonBody   (all in http.ts)
 *   2. Idempotency-Key header must be present (1-128 URL-safe chars), body must be {sku, quantity}
 *   3. order-service.ts create() saves order + idempotency receipt + outbox event in ONE transaction
 *   4. 201 with the order (or the stored response again with Idempotent-Replayed: true)
 *   The webhook is NOT sent here. The dispatcher process picks it up from the outbox later.
 * GET /v1/orders/:id -> owner-only lookup; missing, malformed and someone else's id all return 404.
 * CALLED BY: app.ts.   NEXT: order-service.ts.
 * ====================================================================================================
 */
import { Router } from "express";
import { z } from "zod";
import { SKU_PATTERN } from "../../packages/contracts/order-created.js";
import { HttpError } from "../../packages/http/errors.js";
import { jsonBody, requireAllowedOrigin, requireCsrf, requireSession } from "./http.js";
import type { OrderService } from "./order-service.js";
import type { SessionService } from "./session.js";

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CreateOrderBody = z.strictObject({
  sku: z.string().regex(SKU_PATTERN),
  quantity: z.number().int().min(1).max(100),
});

export function orderRoutes(deps: { sessions: SessionService; orders: OrderService; allowedOrigin: string }): Router {
  const { sessions, orders } = deps;
  const router = Router();

  router.post(
    "/v1/orders",
    requireAllowedOrigin(deps.allowedOrigin),
    requireSession(sessions),
    requireCsrf(sessions),
    ...jsonBody,
    async (req, res) => {
      const keys = req.headersDistinct["idempotency-key"];
      const key = keys?.length === 1 ? keys[0]! : undefined;
      if (!key || !IDEMPOTENCY_KEY.test(key)) {
        throw new HttpError(400, "invalid_idempotency_key", "Idempotency-Key header must be 1-128 URL-safe characters.");
      }
      const parsed = CreateOrderBody.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, "invalid_request", "Request body is invalid.");

      const session = res.locals.session!;
      const result = await orders.create({
        userId: session.userId,
        sessionId: session.sessionId,
        idempotencyKey: key,
        sku: parsed.data.sku,
        quantity: parsed.data.quantity,
      });
      res.locals.logFields = { orderId: result.body.id, replayed: result.replayed };
      if (result.replayed) res.setHeader("Idempotent-Replayed", "true");
      res.status(result.status).json(result.body);
    },
  );

  router.get("/v1/orders/:id", requireSession(sessions), async (req, res) => {
    const id = req.params.id;
    const order = typeof id === "string" && UUID.test(id) ? await orders.get(res.locals.session!.userId, id) : null;
    if (!order) throw new HttpError(404, "not_found", "Not found.");
    res.json(order);
  });

  return router;
}
