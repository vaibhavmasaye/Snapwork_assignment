/**
 * ====================================================================================================
 * SHARED CONTRACT — the order.created event format, used by BOTH sender and receiver.
 * WHAT:   zod schemas for the envelope {eventId, type, version, occurredAt, data} and the data {orderId, sku, quantity},
 *         and serializeOrderCreated() which turns the event into the exact JSON string stored in the outbox.
 * USED BY: orders/order-service.ts (writes it), receiver/webhook-route.ts (validates it).
 * ====================================================================================================
 */
import { z } from "zod";

export const SKU_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const ORDER_CREATED = "order.created";
export const ORDER_CREATED_VERSION = 1;

/** Envelope fields common to every event. `data` is validated after type and version are known. */
export const EventEnvelope = z.strictObject({
  eventId: z.uuid(),
  type: z.string().min(1).max(100),
  version: z.number().int().min(1),
  occurredAt: z.iso.datetime(),
  data: z.unknown(),
});

export const OrderCreatedData = z.strictObject({
  orderId: z.uuid(),
  sku: z.string().regex(SKU_PATTERN),
  quantity: z.number().int().min(1).max(100),
});
export type OrderCreatedData = z.infer<typeof OrderCreatedData>;

/** Serialized once when the order is created. Every delivery attempt sends these exact bytes. */
export function serializeOrderCreated(eventId: string, occurredAt: Date, data: OrderCreatedData): string {
  return JSON.stringify({
    eventId,
    type: ORDER_CREATED,
    version: ORDER_CREATED_VERSION,
    occurredAt: occurredAt.toISOString(),
    data: { orderId: data.orderId, sku: data.sku, quantity: data.quantity },
  });
}
