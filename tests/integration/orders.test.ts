import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOrdersApp } from "../../apps/orders/app.js";
import { createOrderService } from "../../apps/orders/order-service.js";
import { createTestClock, type TestClock } from "../../packages/clock.js";
import { count, createRolePool, createTestPool, failingOn, insertUser, resetAll } from "../helpers/db.js";
import { MINUTE, ORIGIN, T0, USER_A, USER_B, createOrder, loginAs, ordersConfig, type Session } from "../helpers/fixtures.js";

let owner: Pool;
let appPool: Pool;
let clock: TestClock;
let app: ReturnType<typeof createOrdersApp>;
let a: Session;

beforeAll(() => {
  owner = createTestPool();
  appPool = createRolePool("orders_app");
});

afterAll(async () => {
  await Promise.all([owner.end(), appPool.end()]);
});

beforeEach(async () => {
  await resetAll(owner);
  await insertUser(owner, USER_A.email, USER_A.password);
  await insertUser(owner, USER_B.email, USER_B.password);
  clock = createTestClock(T0);
  app = createOrdersApp({ db: appPool, clock, config: ordersConfig, logger: () => {} });
  a = await loginAs(app, USER_A);
});

const VALID = { sku: "DEMO-SKU_1", quantity: 2 };

describe("POST /v1/orders", () => {
  it("creates the order, its receipt and one immutable outbox event, and returns pending (A2)", async () => {
    const res = await createOrder(app, a, VALID);

    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      sku: "DEMO-SKU_1",
      quantity: 2,
      createdAt: T0.toISOString(),
      deliveryStatus: "pending",
    });

    const outbox = await owner.query("SELECT * FROM sender.outbox");
    expect(outbox.rowCount).toBe(1);
    const event = outbox.rows[0];
    expect(event).toMatchObject({ order_id: res.body.id, status: "pending", attempts: 0, event_type: "order.created" });
    expect(JSON.parse(event.payload)).toEqual({
      eventId: event.event_id,
      type: "order.created",
      version: 1,
      occurredAt: T0.toISOString(),
      data: { orderId: res.body.id, sku: "DEMO-SKU_1", quantity: 2 },
    });
    // No user identity or tokens in the event.
    expect(event.payload).not.toContain(a.userId);
    expect(event.payload).not.toContain(USER_A.email);
    expect(await count(owner, "sender.order_requests")).toBe(1);
  });

  it("does not wait for or contact the receiver", async () => {
    const started = Date.now();
    expect((await createOrder(app, a, VALID)).status).toBe(201);
    expect(await count(owner, "receiver.inbox")).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("rolls back the order and receipt when the outbox insert fails (TT-03)", async () => {
    const broken = createOrdersApp({ db: failingOn(appPool, /INSERT INTO sender\.outbox/), clock, config: ordersConfig, logger: () => {} });
    const res = await createOrder(broken, a, VALID);

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("service_unavailable");
    expect(JSON.stringify(res.body)).not.toContain("injected");
    expect(await count(owner, "sender.orders")).toBe(0);
    expect(await count(owner, "sender.order_requests")).toBe(0);
    expect(await count(owner, "sender.outbox")).toBe(0);

    // The same key works afterwards: the failed attempt left nothing behind.
    expect((await createOrder(app, a, VALID)).status).toBe(201);
  });

  it("rolls back when the receipt insert fails", async () => {
    const broken = createOrdersApp({ db: failingOn(appPool, /INSERT INTO sender\.order_requests/), clock, config: ordersConfig, logger: () => {} });
    expect((await createOrder(broken, a, VALID)).status).toBe(503);
    expect(await count(owner, "sender.orders")).toBe(0);
  });

  it("replays the original result for an exact repeat, without new rows (TT-04)", async () => {
    const first = await createOrder(app, a, VALID, "same-key");
    clock.advance(MINUTE);
    const again = await createOrder(app, a, { quantity: 2, sku: "DEMO-SKU_1" }, "same-key");

    expect(again.status).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body).toEqual(first.body);
    expect(await count(owner, "sender.orders")).toBe(1);
    expect(await count(owner, "sender.outbox")).toBe(1);
  });

  it("creates exactly one order for many concurrent requests with the same key (TT-04)", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => createOrder(app, a, VALID, "race-key")));

    for (const r of results) expect(r.status).toBe(201);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await count(owner, "sender.orders")).toBe(1);
    expect(await count(owner, "sender.order_requests")).toBe(1);
    expect(await count(owner, "sender.outbox")).toBe(1);
  });

  it("returns 409 when a key is reused with a different body, and changes nothing", async () => {
    await createOrder(app, a, VALID, "k");
    const changedQty = await createOrder(app, a, { ...VALID, quantity: 3 }, "k");
    const changedSku = await createOrder(app, a, { ...VALID, sku: "OTHER" }, "k");

    expect(changedQty.status).toBe(409);
    expect(changedSku.status).toBe(409);
    expect(changedQty.body.error.code).toBe("idempotency_conflict");
    expect(await count(owner, "sender.orders")).toBe(1);
  });

  it("returns 409 for concurrent requests that reuse one key with different bodies, and keeps one order", async () => {
    const results = await Promise.all([
      createOrder(app, a, { ...VALID, quantity: 1 }, "mixed"),
      createOrder(app, a, { ...VALID, quantity: 2 }, "mixed"),
      createOrder(app, a, { ...VALID, quantity: 3 }, "mixed"),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    expect(await count(owner, "sender.orders")).toBe(1);
  });

  it("scopes idempotency keys per user", async () => {
    const b = await loginAs(app, USER_B);
    const ra = await createOrder(app, a, VALID, "shared");
    const rb = await createOrder(app, b, { ...VALID, quantity: 9 }, "shared");
    expect(ra.status).toBe(201);
    expect(rb.status).toBe(201);
    expect(rb.body.id).not.toBe(ra.body.id);
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["too long", "k".repeat(129)],
    ["unsafe characters", "key with spaces"],
    ["slash", "a/b"],
  ])("rejects an Idempotency-Key that is %s with 400", async (_name, key) => {
    const res = await createOrder(app, a, VALID, key);
    expect(res.status).toBe(400);
    expect(await count(owner, "sender.orders")).toBe(0);
  });

  it("accepts a 128 character Idempotency-Key", async () => {
    expect((await createOrder(app, a, VALID, "k".repeat(128))).status).toBe(201);
  });

  it("rejects two Idempotency-Key headers", async () => {
    const res = await request(app)
      .post("/v1/orders")
      .set("Origin", ORIGIN)
      .set("Cookie", a.cookie)
      .set("X-CSRF-Token", a.csrfToken)
      .set("Content-Type", "application/json")
      .set("Idempotency-Key", ["a", "b"] as unknown as string)
      .send(VALID);
    expect(res.status).toBe(400);
  });

  it.each([
    ["quantity 0", { sku: "A", quantity: 0 }],
    ["quantity 101", { sku: "A", quantity: 101 }],
    ["fractional quantity", { sku: "A", quantity: 1.5 }],
    ["string quantity", { sku: "A", quantity: "2" }],
    ["negative quantity", { sku: "A", quantity: -1 }],
    ["empty sku", { sku: "", quantity: 1 }],
    ["sku too long", { sku: "A".repeat(65), quantity: 1 }],
    ["sku with space", { sku: "A B", quantity: 1 }],
    ["sku with SQL", { sku: "A'; DROP TABLE sender.orders;--", quantity: 1 }],
    ["missing sku", { quantity: 1 }],
    ["extra field", { sku: "A", quantity: 1, userId: "someone-else" }],
    ["array body", [{ sku: "A", quantity: 1 }]],
    ["null body", null],
  ])("rejects %s with 400 and writes nothing", async (_name, body) => {
    const res = await createOrder(app, a, body, `k-${Math.random().toString(36).slice(2)}`);
    expect(res.status).toBe(400);
    expect(await count(owner, "sender.orders")).toBe(0);
  });

  it("accepts boundary values: quantity 1 and 100, sku of 64 characters", async () => {
    expect((await createOrder(app, a, { sku: "A".repeat(64), quantity: 1 }, "b1")).status).toBe(201);
    expect((await createOrder(app, a, { sku: "B", quantity: 100 }, "b2")).status).toBe(201);
  });

  it("rejects a body over 16 KiB with 413 and a non-JSON body with 415", async () => {
    const big = await createOrder(app, a, { sku: "A", quantity: 1, pad: "x".repeat(17 * 1024) }, "big");
    expect(big.status).toBe(413);
    const text = await request(app)
      .post("/v1/orders")
      .set("Origin", ORIGIN)
      .set("Cookie", a.cookie)
      .set("X-CSRF-Token", a.csrfToken)
      .set("Idempotency-Key", "t")
      .set("Content-Type", "text/plain")
      .send("sku=A");
    expect(text.status).toBe(415);
  });

  it("checks Origin, then session, then CSRF (A3)", async () => {
    const noOrigin = await request(app).post("/v1/orders").set("Cookie", a.cookie).set("X-CSRF-Token", a.csrfToken).set("Idempotency-Key", "x").send(VALID);
    expect(noOrigin.status).toBe(403);
    const evil = await request(app).post("/v1/orders").set("Origin", "https://evil.example").set("Cookie", a.cookie).set("X-CSRF-Token", a.csrfToken).set("Idempotency-Key", "x").send(VALID);
    expect(evil.status).toBe(403);
    const noSession = await request(app).post("/v1/orders").set("Origin", ORIGIN).set("Idempotency-Key", "x").send(VALID);
    expect(noSession.status).toBe(401);
    const noCsrf = await request(app).post("/v1/orders").set("Origin", ORIGIN).set("Cookie", a.cookie).set("Idempotency-Key", "x").send(VALID);
    expect(noCsrf.status).toBe(403);
    const b = await loginAs(app, USER_B);
    const otherCsrf = await request(app).post("/v1/orders").set("Origin", ORIGIN).set("Cookie", a.cookie).set("X-CSRF-Token", b.csrfToken).set("Idempotency-Key", "x").send(VALID);
    expect(otherCsrf.status).toBe(403);
    expect(await count(owner, "sender.orders")).toBe(0);
  });

  it("rejects orders after logout and after session expiry", async () => {
    await request(app).delete("/v1/session").set("Origin", ORIGIN).set("Cookie", a.cookie).set("X-CSRF-Token", a.csrfToken);
    expect((await createOrder(app, a, VALID, "after-logout")).status).toBe(401);

    const fresh = await loginAs(app, USER_A);
    clock.advance(31 * MINUTE);
    expect((await createOrder(app, fresh, VALID, "after-idle")).status).toBe(401);
    expect(await count(owner, "sender.orders")).toBe(0);
  });

  it("re-checks the session inside the order transaction (revoked between validation and write)", async () => {
    const service = createOrderService({ db: appPool, clock });
    const session = await owner.query<{ id: string }>("SELECT id FROM sender.sessions WHERE user_id = $1", [a.userId]);
    await owner.query("UPDATE sender.sessions SET revoked_at = now() WHERE user_id = $1", [a.userId]);

    await expect(
      service.create({ userId: a.userId, sessionId: session.rows[0]!.id, idempotencyKey: "late", sku: "A", quantity: 1 }),
    ).rejects.toMatchObject({ status: 401 });
    expect(await count(owner, "sender.orders")).toBe(0);
  });

  it("makes logout wait for an in-flight order transaction that holds the session", async () => {
    const session = await owner.query<{ id: string }>("SELECT id FROM sender.sessions WHERE user_id = $1", [a.userId]);
    const tx = await owner.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("SELECT 1 FROM sender.sessions WHERE id = $1 FOR SHARE", [session.rows[0]!.id]);
      let logoutDone = false;
      const logout = request(app)
        .delete("/v1/session")
        .set("Origin", ORIGIN)
        .set("Cookie", a.cookie)
        .set("X-CSRF-Token", a.csrfToken)
        .then((r) => {
          logoutDone = true;
          return r;
        });
      await new Promise((r) => setTimeout(r, 1500));
      expect(logoutDone).toBe(false);
      await tx.query("COMMIT");
      expect((await logout).status).toBe(204);
    } finally {
      tx.release();
    }
  });
});

describe("GET /v1/orders/:id", () => {
  it("returns the owner's order with the mapped delivery status", async () => {
    const created = await createOrder(app, a, VALID);
    const get = () => request(app).get(`/v1/orders/${created.body.id}`).set("Cookie", a.cookie);

    expect((await get()).body).toEqual(created.body);

    await owner.query("UPDATE sender.outbox SET status = 'leased', lease_token = gen_random_uuid(), lease_expires_at = now(), attempts = 1");
    expect((await get()).body.deliveryStatus).toBe("pending");
    await owner.query("UPDATE sender.outbox SET status = 'delivered', lease_token = NULL, lease_expires_at = NULL");
    expect((await get()).body.deliveryStatus).toBe("delivered");
    await owner.query("UPDATE sender.outbox SET status = 'failed', failure_category = 'retries_exhausted'");
    const failed = await get();
    expect(failed.body.deliveryStatus).toBe("failed");
    expect(JSON.stringify(failed.body)).not.toContain("retries_exhausted");
  });

  it("returns the same 404 for another user's order, a missing order and a malformed ID (TT-05)", async () => {
    const created = await createOrder(app, a, VALID);
    const b = await loginAs(app, USER_B);

    const foreign = await request(app).get(`/v1/orders/${created.body.id}`).set("Cookie", b.cookie);
    const missing = await request(app).get("/v1/orders/00000000-0000-4000-8000-000000000000").set("Cookie", b.cookie);
    const malformed = await request(app).get("/v1/orders/1%27%20OR%20%271%27=%271").set("Cookie", b.cookie);

    for (const r of [foreign, missing, malformed]) {
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe("not_found");
    }
    expect(JSON.stringify(foreign.body)).not.toContain(created.body.id);
  });

  it("requires a session", async () => {
    const created = await createOrder(app, a, VALID);
    expect((await request(app).get(`/v1/orders/${created.body.id}`)).status).toBe(401);
  });
});

describe("outbox integrity", () => {
  it("refuses any change to stored event bytes", async () => {
    await createOrder(app, a, VALID);
    await expect(owner.query("UPDATE sender.outbox SET payload = '{}'")).rejects.toThrow(/immutable/);
  });
});
