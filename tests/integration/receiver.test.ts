import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createReceiverApp } from "../../apps/receiver/app.js";
import { createTestClock, type TestClock } from "../../packages/clock.js";
import { serializeOrderCreated } from "../../packages/contracts/order-created.js";
import { signWebhook, type WebhookKey } from "../../packages/contracts/webhook-auth.js";
import { count, createRolePool, createTestPool, failingOn, resetAll } from "../helpers/db.js";
import { KEY_CURRENT, KEY_PREVIOUS, T0 } from "../helpers/fixtures.js";

let owner: Pool;
let rxPool: Pool;
let clock: TestClock;
let app: ReturnType<typeof createReceiverApp>;

const BOTH_KEYS = new Map([
  [KEY_CURRENT.id, KEY_CURRENT.secret],
  [KEY_PREVIOUS.id, KEY_PREVIOUS.secret],
]);

beforeAll(() => {
  owner = createTestPool();
  rxPool = createRolePool("receiver_app");
});

afterAll(async () => {
  await Promise.all([owner.end(), rxPool.end()]);
});

beforeEach(async () => {
  await resetAll(owner);
  clock = createTestClock(T0);
  app = createReceiverApp({ db: rxPool, clock, keys: BOTH_KEYS, logger: () => {} });
});

function event(overrides: { eventId?: string; quantity?: number } = {}): string {
  return serializeOrderCreated(overrides.eventId ?? randomUUID(), T0, {
    orderId: randomUUID(),
    sku: "DEMO-1",
    quantity: overrides.quantity ?? 2,
  });
}

function send(
  target: typeof app,
  body: string | Buffer,
  opts: { key?: WebhookKey; signedAt?: Date; contentType?: string; headers?: Record<string, string | string[]>; omit?: string[] } = {},
) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const headers: Record<string, string | string[]> = {
    "content-type": opts.contentType ?? "application/json",
    ...signWebhook(opts.key ?? KEY_CURRENT, bytes, opts.signedAt ?? clock.now()),
    ...opts.headers,
  };
  for (const h of opts.omit ?? []) delete headers[h];
  // serialize(identity): send the exact bytes. superagent would otherwise JSON-encode a Buffer.
  const req = request(target).post("/internal/webhooks/orders").serialize((b: unknown) => b as string);
  for (const [k, v] of Object.entries(headers)) req.set(k, v as string);
  return req.send(bytes as unknown as string);
}

async function noBusinessWrites() {
  expect(await count(owner, "receiver.inbox")).toBe(0);
  expect(await count(owner, "receiver.notifications")).toBe(0);
}

describe("accepting authentic events", () => {
  it("records one inbox receipt and one notification, then returns 204 (A4)", async () => {
    const body = event();
    const res = await send(app, body);

    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    const n = await owner.query("SELECT order_id, sku, quantity FROM receiver.notifications");
    const data = JSON.parse(body).data;
    expect(n.rows).toEqual([{ order_id: data.orderId, sku: "DEMO-1", quantity: 2 }]);
    expect(await count(owner, "receiver.inbox")).toBe(1);
  });

  it("acknowledges an exact replay with 204 and no new rows", async () => {
    const body = event();
    expect((await send(app, body)).status).toBe(204);
    clock.advance(60_000);
    expect((await send(app, body)).status).toBe(204);
    expect(await count(owner, "receiver.notifications")).toBe(1);
  });

  it("records one effect for many concurrent identical deliveries (TT-07)", async () => {
    const body = event();
    const results = await Promise.all(Array.from({ length: 8 }, () => send(app, body)));
    for (const r of results) expect(r.status).toBe(204);
    expect(await count(owner, "receiver.inbox")).toBe(1);
    expect(await count(owner, "receiver.notifications")).toBe(1);
  });

  it("returns 409 for the same event ID with changed bytes, and keeps the original (TT-07)", async () => {
    const id = randomUUID();
    const original = event({ eventId: id, quantity: 2 });
    expect((await send(app, original)).status).toBe(204);

    const changed = await send(app, event({ eventId: id, quantity: 7 }));
    expect(changed.status).toBe(409);
    const n = await owner.query("SELECT quantity FROM receiver.notifications");
    expect(n.rows).toEqual([{ quantity: 2 }]);
  });

  it("treats re-serialized JSON with the same meaning but different bytes as a conflict", async () => {
    const body = event();
    expect((await send(app, body)).status).toBe(204);
    const reformatted = JSON.stringify(JSON.parse(body), null, 2);
    expect((await send(app, reformatted)).status).toBe(409);
  });

  it("accepts the previous key during a rotation overlap, and rejects it after retirement (TT-08)", async () => {
    expect((await send(app, event(), { key: KEY_PREVIOUS })).status).toBe(204);

    const retired = createReceiverApp({ db: rxPool, clock, keys: new Map([[KEY_CURRENT.id, KEY_CURRENT.secret]]), logger: () => {} });
    expect((await send(retired, event(), { key: KEY_PREVIOUS })).status).toBe(401);
    expect((await send(retired, event())).status).toBe(204);
  });

  it("accepts a timestamp exactly at the 5 minute edge", async () => {
    expect((await send(app, event(), { signedAt: new Date(T0.getTime() - 300_000) })).status).toBe(204);
    expect((await send(app, event(), { signedAt: new Date(T0.getTime() + 300_000) })).status).toBe(204);
  });
});

describe("rejecting invalid deliveries without business writes (A5, TT-08)", () => {
  it.each([
    ["no auth headers", { omit: ["x-webhook-key-id", "x-webhook-timestamp", "x-webhook-signature"] }],
    ["missing signature", { omit: ["x-webhook-signature"] }],
    ["missing timestamp", { omit: ["x-webhook-timestamp"] }],
    ["missing key ID", { omit: ["x-webhook-key-id"] }],
    ["unknown key ID", { headers: { "x-webhook-key-id": "k9" } }],
    ["malformed signature", { headers: { "x-webhook-signature": "v1=zz" } }],
    ["wrong signature scheme", { headers: { "x-webhook-signature": "v2=" + "a".repeat(64) } }],
    ["non-numeric timestamp", { headers: { "x-webhook-timestamp": "yesterday" } }],
    ["negative timestamp", { headers: { "x-webhook-timestamp": "-1" } }],
  ])("401 for %s", async (_name, opts) => {
    const res = await send(app, event(), opts as never);
    expect(res.status).toBe(401);
    await noBusinessWrites();
  });

  it("401 for a signature made with the wrong secret", async () => {
    const res = await send(app, event(), { key: { id: KEY_CURRENT.id, secret: KEY_PREVIOUS.secret } });
    expect(res.status).toBe(401);
    await noBusinessWrites();
  });

  it("401 when the body is changed after signing", async () => {
    const body = event();
    const headers = signWebhook(KEY_CURRENT, Buffer.from(body), clock.now());
    const tampered = body.replace('"quantity":2', '"quantity":9');
    const req = request(app).post("/internal/webhooks/orders").set("content-type", "application/json");
    for (const [k, v] of Object.entries(headers)) req.set(k, v);
    expect((await req.send(tampered)).status).toBe(401);
    await noBusinessWrites();
  });

  it("401 when the timestamp header is changed after signing (replay with a fresh timestamp)", async () => {
    const res = await send(app, event(), { headers: { "x-webhook-timestamp": String(Math.floor(T0.getTime() / 1000) + 1) } });
    expect(res.status).toBe(401);
  });

  it("401 for a stale or future timestamp just outside the window", async () => {
    expect((await send(app, event(), { signedAt: new Date(T0.getTime() - 301_000) })).status).toBe(401);
    expect((await send(app, event(), { signedAt: new Date(T0.getTime() + 301_000) })).status).toBe(401);
    await noBusinessWrites();
  });

  it("401 for a captured valid request replayed after the window", async () => {
    const body = event();
    const headers = signWebhook(KEY_CURRENT, Buffer.from(body), clock.now());
    clock.advance(10 * 60_000);
    const req = request(app).post("/internal/webhooks/orders").set("content-type", "application/json");
    for (const [k, v] of Object.entries(headers)) req.set(k, v);
    expect((await req.send(body)).status).toBe(401);
    await noBusinessWrites();
  });

  it.each(["x-webhook-key-id", "x-webhook-timestamp", "x-webhook-signature"])("401 when %s appears twice", async (header) => {
    const body = event();
    const valid = signWebhook(KEY_CURRENT, Buffer.from(body), clock.now());
    const res = await send(app, body, { headers: { [header]: [valid[header]!, valid[header]!] } });
    expect(res.status).toBe(401);
    await noBusinessWrites();
  });

  it("413 for a body over 16 KiB, checked before authentication", async () => {
    const res = await send(app, "x".repeat(16 * 1024 + 1), { omit: ["x-webhook-signature"] });
    expect(res.status).toBe(413);
    await noBusinessWrites();
  });

  it("415 for a non-JSON media type or a missing Content-Type", async () => {
    expect((await send(app, event(), { contentType: "text/plain" })).status).toBe(415);
    const raw = event();
    const req = request(app).post("/internal/webhooks/orders");
    for (const [k, v] of Object.entries(signWebhook(KEY_CURRENT, Buffer.from(raw), clock.now()))) req.set(k, v);
    expect((await req.send(Buffer.from(raw))).status).toBe(415);
    await noBusinessWrites();
  });

  it("rejects a compressed body instead of inflating it", async () => {
    const body = gzipSync(Buffer.from(event()));
    const res = await send(app, body, { headers: { "content-encoding": "gzip" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    await noBusinessWrites();
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["JSON array", "[]"],
    ["missing eventId", JSON.stringify({ type: "order.created", version: 1, occurredAt: T0.toISOString(), data: {} })],
    ["non-UUID eventId", JSON.stringify({ eventId: "1", type: "order.created", version: 1, occurredAt: T0.toISOString(), data: {} })],
    ["extra envelope field", JSON.stringify({ eventId: randomUUID(), type: "order.created", version: 1, occurredAt: T0.toISOString(), data: {}, admin: true })],
    ["bad occurredAt", JSON.stringify({ eventId: randomUUID(), type: "order.created", version: 1, occurredAt: "today", data: {} })],
    ["string version", JSON.stringify({ eventId: randomUUID(), type: "order.created", version: "1", occurredAt: T0.toISOString(), data: {} })],
  ])("400 for %s (signed)", async (_name, body) => {
    const res = await send(app, body);
    expect(res.status).toBe(400);
    await noBusinessWrites();
  });

  it.each([
    ["quantity out of range", { orderId: randomUUID(), sku: "A", quantity: 0 }],
    ["bad sku", { orderId: randomUUID(), sku: "A B", quantity: 1 }],
    ["extra data field", { orderId: randomUUID(), sku: "A", quantity: 1, email: "x@y.z" }],
    ["missing orderId", { sku: "A", quantity: 1 }],
  ])("400 for invalid order data: %s", async (_name, data) => {
    const body = JSON.stringify({ eventId: randomUUID(), type: "order.created", version: 1, occurredAt: T0.toISOString(), data });
    expect((await send(app, body)).status).toBe(400);
    await noBusinessWrites();
  });

  it("422 for an unsupported event type or version", async () => {
    const wrongType = JSON.stringify({ eventId: randomUUID(), type: "order.deleted", version: 1, occurredAt: T0.toISOString(), data: {} });
    const wrongVersion = JSON.stringify({ eventId: randomUUID(), type: "order.created", version: 2, occurredAt: T0.toISOString(), data: {} });
    expect((await send(app, wrongType)).status).toBe(422);
    expect((await send(app, wrongVersion)).status).toBe(422);
    await noBusinessWrites();
  });

  it("does not leak details in error responses", async () => {
    const res = await send(app, event(), { headers: { "x-webhook-key-id": "k9" } });
    expect(res.body).toEqual({ error: { code: "unauthorized", message: expect.any(String), requestId: expect.any(String) } });
    expect(JSON.stringify(res.body)).not.toMatch(/unknown_key|k9/);
  });
});

describe("storage failures (TT-11)", () => {
  it("never returns 204 when the transaction fails, leaves nothing, and succeeds once on retry", async () => {
    const body = event();
    const broken = createReceiverApp({ db: failingOn(rxPool, /INSERT INTO receiver\.notifications/), clock, keys: BOTH_KEYS, logger: () => {} });

    const failed = await send(broken, body);
    expect(failed.status).toBe(503);
    await noBusinessWrites();

    expect((await send(app, body)).status).toBe(204);
    expect(await count(owner, "receiver.inbox")).toBe(1);
    expect(await count(owner, "receiver.notifications")).toBe(1);
  });

  it("returns 503 when the database is unreachable", async () => {
    const down = { query: async () => { throw new Error("down"); }, connect: async () => { throw new Error("down"); } };
    const broken = createReceiverApp({ db: down as never, clock, keys: BOTH_KEYS, logger: () => {} });
    expect((await send(broken, event())).status).toBe(503);
    expect((await request(broken).get("/readyz")).status).toBe(503);
    expect((await request(broken).get("/livez")).status).toBe(200);
  });

  it("refuses to start without keys", () => {
    expect(() => createReceiverApp({ db: rxPool, clock, keys: new Map(), logger: () => {} })).toThrow(/key/);
  });
});
