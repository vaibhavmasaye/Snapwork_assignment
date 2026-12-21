import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpDelivery, validateReceiverUrl } from "../../apps/dispatcher/http-delivery.js";
import { createOutboxStore } from "../../apps/dispatcher/outbox-store.js";
import { createDispatcher } from "../../apps/dispatcher/worker.js";
import { createOrdersApp } from "../../apps/orders/app.js";
import { createReceiverApp } from "../../apps/receiver/app.js";
import { createTestClock } from "../../packages/clock.js";
import { signWebhook } from "../../packages/contracts/webhook-auth.js";
import { count, createRolePool, createTestPool, insertUser, resetAll } from "../helpers/db.js";
import { KEY_CURRENT, ORIGIN, T0, USER_A, USER_B, createOrder, loginAs, ordersConfig } from "../helpers/fixtures.js";

let owner: Pool;
let ordersPool: Pool;
let receiverPool: Pool;
let receiverServer: Server | undefined;
let proxy: Server;
let receiverPort: number;
let dropResponses = false;

const clock = createTestClock(T0);
const logs: Record<string, unknown>[] = [];
const logger = (e: Record<string, unknown>) => void logs.push(e);

function startReceiver(): Promise<void> {
  const app = createReceiverApp({ db: receiverPool, clock, keys: new Map([[KEY_CURRENT.id, KEY_CURRENT.secret]]), logger });
  receiverServer = createServer(app);
  return new Promise((r) => receiverServer!.listen(receiverPort, "127.0.0.1", r));
}

function stopReceiver(): Promise<void> {
  receiverServer?.closeAllConnections();
  return new Promise((r) => (receiverServer ? receiverServer.close(() => r()) : r()));
}

beforeAll(async () => {
  owner = createTestPool();
  ordersPool = createRolePool("orders_app");
  receiverPool = createRolePool("receiver_app");
  await resetAll(owner);
  await insertUser(owner, USER_A.email, USER_A.password);
  await insertUser(owner, USER_B.email, USER_B.password);

  // Reserve a port for the receiver, then leave it closed: the receiver starts "down".
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  receiverPort = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));

  // A proxy in front of the receiver. When dropResponses is set, it lets the receiver commit,
  // then cuts the connection instead of returning the 204: the "lost response" case.
  proxy = createServer((req, res) => {
    const upstream = httpRequest(
      { host: "127.0.0.1", port: receiverPort, path: req.url, method: req.method, headers: req.headers },
      (up) => {
        if (dropResponses) {
          up.resume();
          up.on("end", () => res.socket?.destroy());
          return;
        }
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => res.socket?.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
});

afterAll(async () => {
  await stopReceiver();
  proxy.closeAllConnections();
  await new Promise((r) => proxy.close(r));
  await Promise.all([owner.end(), ordersPool.end(), receiverPool.end()]);
});

describe("end-to-end workflow (TT-06, A1-A6)", () => {
  it("survives a receiver outage, a lost response and replays, with exactly one notification per order", async () => {
    const orders = createOrdersApp({ db: ordersPool, clock, config: ordersConfig, logger });
    const store = createOutboxStore(ordersPool);
    const proxyUrl = validateReceiverUrl(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}/internal/webhooks/orders`, true);
    const dispatcher = createDispatcher({
      store,
      delivery: createHttpDelivery({ receiverUrl: proxyUrl, key: KEY_CURRENT, clock }),
      clock,
      logger,
      random: () => 0,
    });
    const nextAttempt = async (orderId: string) =>
      (await owner.query("SELECT next_attempt_at FROM sender.outbox WHERE order_id = $1", [orderId])).rows[0].next_attempt_at as Date;
    const status = async (cookie: string, id: string) => (await request(orders).get(`/v1/orders/${id}`).set("Cookie", cookie)).body.deliveryStatus;

    // 1. User A logs in and creates an order while the receiver is down.
    const a = await loginAs(orders, USER_A);
    const created = await createOrder(orders, a, { sku: "DEMO-1", quantity: 3 }, "e2e-1");
    expect(created.status).toBe(201);
    expect(created.body.deliveryStatus).toBe("pending");
    const orderId = created.body.id;

    // 2. First attempt fails (receiver down) and is rescheduled; the order is still visible as pending.
    expect(await dispatcher.runOnce()).toEqual(["retry"]);
    expect(await status(a.cookie, orderId)).toBe("pending");

    // 3. Receiver comes back. The retry delivers, and the order shows delivered.
    await startReceiver();
    // Warm the receiver's database pool, as a running service would be. A cold Neon connection plus four
    // statements can exceed the 3 s attempt timeout; that case is safe (it retries) but not deterministic.
    expect((await request(`http://127.0.0.1:${receiverPort}`).get("/readyz")).status).toBe(200);
    expect(await dispatcher.runOnce()).toEqual([]); // not due yet
    clock.set(await nextAttempt(orderId));
    expect(await dispatcher.runOnce()).toEqual(["delivered"]);
    expect(await status(a.cookie, orderId)).toBe("delivered");
    const n1 = await owner.query("SELECT order_id, sku, quantity FROM receiver.notifications");
    expect(n1.rows).toEqual([{ order_id: orderId, sku: "DEMO-1", quantity: 3 }]);

    // 4. A replay of the same event (fresh valid signature, same bytes) is acknowledged without a second effect.
    const payload = (await owner.query("SELECT payload FROM sender.outbox WHERE order_id = $1", [orderId])).rows[0].payload as string;
    const replay = request(`http://127.0.0.1:${receiverPort}`).post("/internal/webhooks/orders").set("content-type", "application/json");
    for (const [k, v] of Object.entries(signWebhook(KEY_CURRENT, Buffer.from(payload), clock.now()))) replay.set(k, v);
    expect((await replay.send(payload)).status).toBe(204);
    expect(await count(owner, "receiver.notifications")).toBe(1);

    // 5. Lost response: the receiver commits, but the dispatcher never sees the 204, so it retries.
    const second = await createOrder(orders, a, { sku: "DEMO-2", quantity: 1 }, "e2e-2");
    dropResponses = true;
    expect(await dispatcher.runOnce()).toEqual(["retry"]);
    expect(await count(owner, "receiver.notifications")).toBe(2);
    expect(await status(a.cookie, second.body.id)).toBe("pending");
    dropResponses = false;
    clock.set(await nextAttempt(second.body.id));
    expect(await dispatcher.runOnce()).toEqual(["delivered"]);
    expect(await count(owner, "receiver.notifications")).toBe(2); // no duplicate effect
    expect(await status(a.cookie, second.body.id)).toBe("delivered");

    // 6. User B cannot see user A's order.
    const b = await loginAs(orders, USER_B);
    expect((await request(orders).get(`/v1/orders/${orderId}`).set("Cookie", b.cookie)).status).toBe(404);

    // 7. After logout, user A's cookie no longer works.
    expect((await request(orders).delete("/v1/session").set("Origin", ORIGIN).set("Cookie", a.cookie).set("X-CSRF-Token", a.csrfToken)).status).toBe(204);
    expect((await request(orders).get(`/v1/orders/${orderId}`).set("Cookie", a.cookie)).status).toBe(401);

    // 8. Logs carry IDs and outcomes but never secrets, cookies, tokens or bodies.
    const text = JSON.stringify(logs);
    for (const secret of [a.cookie.split("=")[1]!, a.csrfToken, USER_A.password, KEY_CURRENT.secret.toString("base64"), "DEMO-1"]) {
      expect(text).not.toContain(secret);
    }
    expect(logs.some((l) => l.service === "dispatcher" && l.result === "delivered")).toBe(true);
    expect(logs.some((l) => l.service === "receiver" && l.outcome === "duplicate")).toBe(true);
  });
});
