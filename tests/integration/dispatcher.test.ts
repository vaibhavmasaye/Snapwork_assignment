import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHttpDelivery, validateReceiverUrl } from "../../apps/dispatcher/http-delivery.js";
import { createOutboxStore, type OutboxStore } from "../../apps/dispatcher/outbox-store.js";
import { createDispatcher } from "../../apps/dispatcher/worker.js";
import { createTestClock, type TestClock } from "../../packages/clock.js";
import { serializeOrderCreated } from "../../packages/contracts/order-created.js";
import { verifyWebhook } from "../../packages/contracts/webhook-auth.js";
import { createRolePool, createTestPool, insertUser, resetAll } from "../helpers/db.js";
import { KEY_CURRENT, T0, USER_A } from "../helpers/fixtures.js";

type Handler = (req: IncomingMessage, body: Buffer, res: ServerResponse) => void;

let owner: Pool;
let appPool: Pool;
let clock: TestClock;
let store: OutboxStore;
let userId: string;
let server: Server;
let handler: Handler;
let received: { body: Buffer; headers: IncomingMessage["headers"] }[];
let url: URL;

beforeAll(async () => {
  owner = createTestPool();
  appPool = createRolePool("orders_app");
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      received.push({ body, headers: req.headers });
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/webhooks/orders`);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await Promise.all([owner.end(), appPool.end()]);
});

beforeEach(async () => {
  await resetAll(owner);
  userId = await insertUser(owner, USER_A.email, USER_A.password);
  clock = createTestClock(T0);
  store = createOutboxStore(appPool);
  received = [];
  handler = (_req, _body, res) => res.writeHead(204).end();
});

afterEach(() => {
  server.closeAllConnections();
});

async function seedEvent(): Promise<string> {
  const orderId = randomUUID();
  const eventId = randomUUID();
  await owner.query("INSERT INTO sender.orders (id, user_id, sku, quantity, created_at) VALUES ($1, $2, 'DEMO-1', 1, $3)", [orderId, userId, T0]);
  await owner.query(
    `INSERT INTO sender.outbox (event_id, order_id, event_type, payload, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES ($1, $2, 'order.created', $3, 'pending', 0, $4, $4, $4)`,
    [eventId, orderId, serializeOrderCreated(eventId, T0, { orderId, sku: "DEMO-1", quantity: 1 }), T0],
  );
  return eventId;
}

async function row(eventId: string) {
  const r = await owner.query("SELECT * FROM sender.outbox WHERE event_id = $1", [eventId]);
  return r.rows[0];
}

function dispatcher(opts: { random?: () => number; timeoutMs?: number; target?: URL } = {}) {
  return createDispatcher({
    store,
    delivery: createHttpDelivery({ receiverUrl: opts.target ?? url, key: KEY_CURRENT, clock, timeoutMs: opts.timeoutMs ?? 3_000 }),
    clock,
    logger: () => {},
    random: opts.random ?? (() => 0.5),
  });
}

describe("claiming (TT-09)", () => {
  it("leases a due event once: a second claim during the live lease gets nothing", async () => {
    const id = await seedEvent();
    const first = await store.claim(clock.now(), 10);
    expect(first.map((e) => e.eventId)).toEqual([id]);
    expect(first[0]!.attempts).toBe(1);
    expect(await store.claim(clock.now(), 10)).toEqual([]);
    clock.advance(29_999);
    expect(await store.claim(clock.now(), 10)).toEqual([]);
  });

  it("never gives the same event to two concurrent claimers", async () => {
    const ids = await Promise.all(Array.from({ length: 6 }, () => seedEvent()));
    const [x, y, z] = await Promise.all([store.claim(clock.now(), 3), store.claim(clock.now(), 3), store.claim(clock.now(), 3)]);
    const all = [...x!, ...y!, ...z!].map((e) => e.eventId);
    expect(all).toHaveLength(6);
    expect(new Set(all)).toEqual(new Set(ids));
  });

  it("does not claim events scheduled in the future", async () => {
    const id = await seedEvent();
    await owner.query("UPDATE sender.outbox SET next_attempt_at = $2 WHERE event_id = $1", [id, new Date(T0.getTime() + 5_000)]);
    expect(await store.claim(clock.now(), 10)).toEqual([]);
    clock.advance(5_000);
    expect(await store.claim(clock.now(), 10)).toHaveLength(1);
  });

  it("recovers an abandoned lease after 30 s, and the old worker cannot finalize (crash recovery)", async () => {
    const id = await seedEvent();
    const [a] = await store.claim(clock.now(), 1);
    clock.advance(30_000);
    const [b] = await store.claim(clock.now(), 1);

    expect(b!.eventId).toBe(id);
    expect(b!.attempts).toBe(2);
    expect(b!.leaseToken).not.toBe(a!.leaseToken);

    expect(await store.markDelivered(id, a!.leaseToken, clock.now())).toBe(false);
    expect(await store.scheduleRetry(id, a!.leaseToken, clock.now(), 1_000)).toBe("stale");
    expect(await store.markFailed(id, a!.leaseToken, clock.now(), "permanent_rejection")).toBe(false);
    expect((await row(id)).status).toBe("leased");

    expect(await store.markDelivered(id, b!.leaseToken, clock.now())).toBe(true);
    expect(await row(id)).toMatchObject({ status: "delivered", lease_token: null, lease_expires_at: null });
  });

  it("marks the event failed when its fifth lease expires, with no sixth claim", async () => {
    const id = await seedEvent();
    for (let i = 1; i <= 5; i++) {
      const [e] = await store.claim(clock.now(), 1);
      expect(e!.attempts).toBe(i);
      clock.advance(30_000);
    }
    expect(await store.claim(clock.now(), 1)).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "failed", failure_category: "lease_expired_final", attempts: 5 });
  });

  it("finalizing a delivered event twice has no effect", async () => {
    const id = await seedEvent();
    const [e] = await store.claim(clock.now(), 1);
    expect(await store.markDelivered(id, e!.leaseToken, clock.now())).toBe(true);
    expect(await store.markDelivered(id, e!.leaseToken, clock.now())).toBe(false);
  });
});

describe("delivery and retry classification (TT-10)", () => {
  it("sends the stored bytes with a valid, fresh signature and marks delivered on 2xx", async () => {
    const id = await seedEvent();
    expect(await dispatcher().runOnce()).toEqual(["delivered"]);

    const stored = (await row(id)).payload;
    expect(received).toHaveLength(1);
    expect(received[0]!.body.toString()).toBe(stored);
    expect(received[0]!.headers["content-type"]).toBe("application/json");
    const headers = Object.fromEntries(Object.entries(received[0]!.headers).map(([k, v]) => [k, [v as string]]));
    expect(verifyWebhook(headers, received[0]!.body, new Map([[KEY_CURRENT.id, KEY_CURRENT.secret]]), clock.now())).toEqual({ ok: true, keyId: KEY_CURRENT.id });
  });

  it.each([200, 201, 202, 204])("treats %i as success", async (status) => {
    handler = (_q, _b, res) => res.writeHead(status).end();
    const id = await seedEvent();
    expect(await dispatcher().runOnce()).toEqual(["delivered"]);
    expect((await row(id)).status).toBe("delivered");
  });

  it.each([408, 429, 500, 502, 503, 504])("retries %i with backoff", async (status) => {
    handler = (_q, _b, res) => res.writeHead(status).end();
    const id = await seedEvent();
    expect(await dispatcher({ random: () => 0 }).runOnce()).toEqual(["retry"]);
    const r = await row(id);
    expect(r).toMatchObject({ status: "pending", attempts: 1, lease_token: null });
    // attempt 1: base 2 s, equal jitter with random()=0 gives 1 s.
    expect(r.next_attempt_at.getTime() - T0.getTime()).toBe(1_000);
  });

  it.each([400, 401, 403, 404, 409, 410, 413, 415, 422])("stops on permanent %i", async (status) => {
    handler = (_q, _b, res) => res.writeHead(status).end();
    const id = await seedEvent();
    expect(await dispatcher().runOnce()).toEqual(["failed"]);
    expect(await row(id)).toMatchObject({ status: "failed", failure_category: "permanent_rejection" });
  });

  it.each([301, 302, 307, 308])("never follows a %i redirect and fails the event", async (status) => {
    let followed = 0;
    const trap = createServer((_q, res) => {
      followed++;
      res.writeHead(204).end();
    });
    await new Promise<void>((r) => trap.listen(0, "127.0.0.1", r));
    handler = (_q, _b, res) => res.writeHead(status, { location: `http://127.0.0.1:${(trap.address() as AddressInfo).port}/` }).end();

    const id = await seedEvent();
    expect(await dispatcher().runOnce()).toEqual(["failed"]);
    expect(followed).toBe(0);
    expect(await row(id)).toMatchObject({ status: "failed", failure_category: "redirect_rejected" });
    await new Promise((r) => trap.close(r));
  });

  it("retries a connection failure", async () => {
    const id = await seedEvent();
    const closed = new URL("http://127.0.0.1:1/internal/webhooks/orders");
    expect(await dispatcher({ target: closed }).runOnce()).toEqual(["retry"]);
    expect(await row(id)).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("times out a receiver that never answers and retries", async () => {
    handler = () => {}; // never responds
    // Time the HTTP attempt alone: database round-trips to a remote branch are not part of the timeout.
    const delivery = createHttpDelivery({ receiverUrl: url, key: KEY_CURRENT, clock, timeoutMs: 300 });
    const started = Date.now();
    expect(await delivery.deliver("{}")).toEqual({ kind: "transient", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(1_500);

    // And through the whole worker, the timed-out attempt becomes a scheduled retry.
    const id = await seedEvent();
    expect(await dispatcher({ timeoutMs: 300 }).runOnce()).toEqual(["retry"]);
    expect((await row(id)).status).toBe("pending");
  });

  it("honors a valid Retry-After, but caps it at 60 s and ignores garbage", async () => {
    const cases: [string, number][] = [
      ["10", 10_000],
      ["99999", 60_000],
      ["soon", 1_000],
      ["-5", 1_000],
      [new Date(T0.getTime() + 20_000).toUTCString(), 20_000],
    ];
    for (const [value, expected] of cases) {
      await resetAll(owner);
      userId = await insertUser(owner, USER_A.email, USER_A.password);
      handler = (_q, _b, res) => res.writeHead(503, { "retry-after": value }).end();
      const id = await seedEvent();
      await dispatcher({ random: () => 0 }).runOnce();
      expect((await row(id)).next_attempt_at.getTime() - T0.getTime(), `Retry-After: ${value}`).toBe(expected);
    }
  });

  it("gives up after five transient failures, with bounded growing delays", async () => {
    handler = (_q, _b, res) => res.writeHead(503).end();
    const id = await seedEvent();
    const d = dispatcher({ random: () => 1 });
    const delays: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const results = await d.runOnce();
      const r = await row(id);
      if (i < 5) {
        expect(results).toEqual(["retry"]);
        delays.push(r.next_attempt_at.getTime() - clock.now().getTime());
        clock.set(r.next_attempt_at);
      } else {
        expect(results).toEqual(["failed"]);
        expect(r).toMatchObject({ status: "failed", failure_category: "retries_exhausted", attempts: 5 });
      }
    }
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(await d.runOnce()).toEqual([]);
    expect(received).toHaveLength(5);
  });

  it("sends identical bytes on every attempt with a fresh timestamp each time", async () => {
    let calls = 0;
    handler = (_q, _b, res) => res.writeHead(++calls === 1 ? 503 : 204).end();
    const id = await seedEvent();
    const d = dispatcher({ random: () => 0 });
    await d.runOnce();
    clock.set((await row(id)).next_attempt_at);
    expect(await d.runOnce()).toEqual(["delivered"]);

    expect(received).toHaveLength(2);
    expect(received[0]!.body.equals(received[1]!.body)).toBe(true);
    expect(received[0]!.headers["x-webhook-timestamp"]).not.toBe(received[1]!.headers["x-webhook-timestamp"]);
    expect(received[0]!.headers["x-webhook-signature"]).not.toBe(received[1]!.headers["x-webhook-signature"]);
  });

  it("delivers a batch concurrently and each event exactly once to the transport", async () => {
    const ids = await Promise.all(Array.from({ length: 4 }, () => seedEvent()));
    expect(await dispatcher().runOnce()).toEqual(["delivered", "delivered", "delivered", "delivered"]);
    const sentIds = received.map((r) => JSON.parse(r.body.toString()).eventId);
    expect(new Set(sentIds)).toEqual(new Set(ids));
    expect(sentIds).toHaveLength(4);
  });
});

describe("maintenance", () => {
  it("does not count future retries as due and counts abandoned leases", async () => {
    const future = await seedEvent();
    await owner.query("UPDATE sender.outbox SET next_attempt_at=$2 WHERE event_id=$1", [future, new Date(T0.getTime()+120000)]);
    await seedEvent();
    await store.claim(clock.now(), 1);
    expect(await store.backlog(clock.now())).toEqual({ due: 0, oldestDueAgeSeconds: 0, failed: 0 });
    clock.advance(35000);
    expect(await store.backlog(clock.now())).toEqual({ due: 1, oldestDueAgeSeconds: 5, failed: 0 });
  });
  it("reports backlog and deletes only long-ended sessions and old rate-limit windows", async () => {
    await seedEvent();
    clock.advance(120_000);
    expect(await store.backlog(clock.now())).toEqual({ due: 1, oldestDueAgeSeconds: 120, failed: 0 });

    const old = new Date(T0.getTime() - 3 * 86_400_000);
    await owner.query(
      `INSERT INTO sender.sessions (user_id, token_digest, created_at, last_activity_at, idle_expires_at, absolute_expires_at, revoked_at)
       VALUES ($1, decode(repeat('aa', 32), 'hex'), $2, $2, $2, $2, NULL),
              ($1, decode(repeat('bb', 32), 'hex'), $3, $3, $4, $5, NULL)`,
      [userId, old, T0, new Date(T0.getTime() + 1_800_000), new Date(T0.getTime() + 28_800_000)],
    );
    await owner.query("INSERT INTO sender.login_attempts VALUES ('x', $1, 1), ('y', $2, 1)", [old, T0]);

    expect(await store.cleanup(clock.now())).toEqual({ sessions: 1, loginAttempts: 1 });
    const left = await owner.query("SELECT encode(token_digest, 'hex') AS d FROM sender.sessions");
    expect(left.rows).toEqual([{ d: "bb".repeat(32) }]);
  });
});

describe("destination configuration", () => {
  it.each([
    ["http://receiver.internal/x", false],
    ["http://127.0.0.1:3001/x", false],
    ["ftp://127.0.0.1/x", true],
    ["https://user:pw@receiver.internal/x", true],
    ["https://receiver.internal/x?to=evil", true],
    ["https://receiver.internal/x#frag", true],
    ["not a url", true],
    ["http://10.0.0.5/x", true],
  ])("refuses %s (insecure loopback allowed: %s)", (raw, allowLoopback) => {
    expect(() => validateReceiverUrl(raw, allowLoopback)).toThrow(/Invalid configuration/);
  });

  it("accepts https anywhere and http only on loopback when explicitly allowed", () => {
    expect(validateReceiverUrl("https://receiver.internal/internal/webhooks/orders", false).protocol).toBe("https:");
    expect(validateReceiverUrl("http://127.0.0.1:3001/internal/webhooks/orders", true).hostname).toBe("127.0.0.1");
  });
});
