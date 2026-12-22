import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRolePool, createTestPool, insertUser, resetAll } from "../helpers/db.js";
import { T0, USER_A, USER_B } from "../helpers/fixtures.js";
import { serializeOrderCreated } from "../../packages/contracts/order-created.js";

let owner: Pool, orders: Pool, receiver: Pool;
let a: string, b: string, orderId: string;
beforeAll(() => { owner = createTestPool(); orders = createRolePool("orders_app"); receiver = createRolePool("receiver_app"); });
afterAll(async () => { await Promise.all([owner.end(), orders.end(), receiver.end()]); });
beforeEach(async () => {
  await resetAll(owner);
  a = await insertUser(owner, USER_A.email, USER_A.password);
  b = await insertUser(owner, USER_B.email, USER_B.password);
  orderId = randomUUID();
  await orders.query("INSERT INTO sender.orders (id,user_id,sku,quantity,created_at) VALUES ($1,$2,'DEMO-1',1,$3)", [orderId,a,T0]);
});
const rejected = { code: "23514" };
describe("database DTO integrity", () => {
  it("rejects a receipt assigned to the wrong user", async () => {
    const body = { sku: "DEMO-1", quantity: 1 };
    const response = { ...body, id: orderId, createdAt: T0.toISOString(), deliveryStatus: "pending" };
    await expect(orders.query("INSERT INTO sender.order_requests VALUES ($1,'key',$2,201,$3,$4,$5)", [b,JSON.stringify(body),JSON.stringify(response),orderId,T0])).rejects.toMatchObject(rejected);
  });
  it("rejects extra fields in the request DTO", async () => {
    const body = { sku: "DEMO-1", quantity: 1, admin: true };
    const response = { sku: "DEMO-1", quantity: 1, id: orderId, createdAt: T0.toISOString(), deliveryStatus: "pending" };
    await expect(orders.query("INSERT INTO sender.order_requests VALUES ($1,'key',$2,201,$3,$4,$5)", [a,JSON.stringify(body),JSON.stringify(response),orderId,T0])).rejects.toMatchObject(rejected);
  });
  it.each(["wrong-order-data", "wrong-event-id"])("rejects an outbox DTO with %s", async (type) => {
    const eventId = randomUUID();
    const payload = serializeOrderCreated(type === "wrong-event-id" ? randomUUID() : eventId,T0,
      { orderId,sku:type === "wrong-order-data" ? "BAD-SKU" : "DEMO-1",quantity:1 });
    await expect(orders.query("INSERT INTO sender.outbox (event_id,order_id,event_type,payload,status,next_attempt_at,created_at,updated_at) VALUES ($1,$2,'order.created',$3,'pending',$4,$4,$4)",[eventId,orderId,payload,T0])).rejects.toMatchObject(rejected);
  });
  it("rejects invalid notification SKU under receiver credentials", async () => {
    const inbox = await receiver.query("INSERT INTO receiver.inbox (producer_id,event_id,content_digest) VALUES ('orders-api',$1,$2) RETURNING id",[randomUUID(),Buffer.alloc(32)]);
    await expect(receiver.query("INSERT INTO receiver.notifications (inbox_id,order_id,sku,quantity) VALUES ($1,$2,'bad sku!',1)",[inbox.rows[0].id,orderId])).rejects.toMatchObject(rejected);
  });
});
