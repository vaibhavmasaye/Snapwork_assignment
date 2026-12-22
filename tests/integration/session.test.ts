import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOrdersApp, type OrdersAppConfig } from "../../apps/orders/app.js";
import { createLoginRateLimiter } from "../../apps/orders/rate-limit.js";
import { createTestClock, type TestClock } from "../../packages/clock.js";
import { createRolePool, createTestPool, insertUser, resetSenderData } from "../helpers/db.js";

const ORIGIN = "https://app.snapwork.test";
const USER_A = { email: "user.a@example.test", password: "correct horse battery staple A" };
const MINUTE = 60_000;

const config: OrdersAppConfig = {
  allowedOrigin: ORIGIN,
  csrfSecret: "test-csrf-secret-that-is-at-least-32-characters",
  rateLimit: { windowMs: 15 * MINUTE, perAccount: 5, perSource: 20 },
};

let pool: Pool;
let appPool: Pool;
let clock: TestClock;
let app: ReturnType<typeof createOrdersApp>;

beforeAll(() => {
  pool = createTestPool();
  appPool = createRolePool("orders_app");
});

afterAll(async () => {
  await Promise.all([pool.end(), appPool.end()]);
});

beforeEach(async () => {
  await resetSenderData(pool);
  await insertUser(pool, USER_A.email, USER_A.password);
  clock = createTestClock(new Date("2026-12-21T10:00:00.000Z"));
  app = createOrdersApp({ db: appPool, clock, config, logger: () => {} });
});

function login(body: unknown = USER_A, origin: string | null = ORIGIN) {
  const req = request(app).post("/v1/sessions").set("Content-Type", "application/json");
  if (origin !== null) req.set("Origin", origin);
  return req.send(JSON.stringify(body));
}

function sessionCookieFrom(res: request.Response): string {
  const header = [res.headers["set-cookie"] ?? []].flat().find((c: string) => c.startsWith("__Host-session="));
  if (!header) throw new Error("no session cookie set");
  return header.split(";")[0]!;
}

async function loggedIn() {
  const res = await login();
  expect(res.status).toBe(200);
  return { cookie: sessionCookieFrom(res), csrfToken: res.body.csrfToken as string, userId: res.body.userId as string };
}

describe("POST /v1/sessions (login)", () => {
  it("creates a fresh session with secure cookie attributes and stores only a digest", async () => {
    const res = await login();

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.body).toEqual({ userId: expect.any(String), csrfToken: expect.any(String) });

    const setCookie = [res.headers["set-cookie"]].flat().join("\n");
    expect(setCookie).toMatch(/^__Host-session=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).not.toMatch(/Domain=/i);

    const rawToken = sessionCookieFrom(res).split("=")[1]!;
    expect(res.body.csrfToken).not.toBe(rawToken);
    const rows = await pool.query("SELECT row_to_json(s)::text AS row FROM sender.sessions s");
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0].row).not.toContain(rawToken);
  });

  it("ignores a cookie the client already holds, issues a new token and revokes the old session", async () => {
    const first = await loggedIn();
    const res = await login().set("Cookie", first.cookie);
    expect(res.status).toBe(200);
    expect(sessionCookieFrom(res)).not.toBe(first.cookie);
    expect((await request(app).get("/v1/session").set("Cookie", first.cookie)).status).toBe(401);
    expect((await request(app).get("/v1/session").set("Cookie", sessionCookieFrom(res))).status).toBe(200);
  });

  it("does not revoke the old session when the new login fails", async () => {
    const first = await loggedIn();
    const res = await login({ email: USER_A.email, password: "wrong" }).set("Cookie", first.cookie);
    expect(res.status).toBe(401);
    expect((await request(app).get("/v1/session").set("Cookie", first.cookie)).status).toBe(200);
  });

  it("rejects a request carrying two Origin headers", async () => {
    const res = await request(app)
      .post("/v1/sessions")
      .set("Origin", [ORIGIN, ORIGIN] as unknown as string)
      .set("Content-Type", "application/json")
      .send(USER_A);
    expect(res.status).toBe(403);
  });

  it("rejects an oversized body with 413 and a non-object JSON body with 400", async () => {
    const big = await login({ email: USER_A.email, password: "x".repeat(17 * 1024) });
    expect(big.status).toBe(413);
    expect((await login([USER_A])).status).toBe(400);
    const nullBody = await request(app).post("/v1/sessions").set("Origin", ORIGIN).set("Content-Type", "application/json").send("null");
    expect(nullBody.status).toBe(400);
    const broken = await request(app).post("/v1/sessions").set("Origin", ORIGIN).set("Content-Type", "application/json").send("{bad");
    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe("invalid_request");
  });

  it("returns the same generic 401 for a wrong password and an unknown account, without a cookie", async () => {
    const wrong = await login({ email: USER_A.email, password: "nope" });
    const unknown = await login({ email: "nobody@example.test", password: "nope" });

    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(res.body.error.code).toBe("invalid_credentials");
    }
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it("treats the email case-insensitively", async () => {
    const res = await login({ email: USER_A.email.toUpperCase(), password: USER_A.password });
    expect(res.status).toBe(200);
  });

  it("rejects a missing or unapproved Origin with 403 before checking credentials", async () => {
    expect((await login(USER_A, null)).status).toBe(403);
    expect((await login(USER_A, "https://evil.example")).status).toBe(403);
    const sessions = await pool.query("SELECT 1 FROM sender.sessions");
    expect(sessions.rowCount).toBe(0);
  });

  it("rejects malformed bodies and extra fields with 400", async () => {
    expect((await login({ email: USER_A.email })).status).toBe(400);
    expect((await login({ ...USER_A, role: "admin" })).status).toBe(400);
    const notJson = await request(app).post("/v1/sessions").set("Origin", ORIGIN).set("Content-Type", "text/plain").send("x");
    expect(notJson.status).toBe(415);
  });

  it("rate limits repeated attempts on one account with 429", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await login({ email: USER_A.email, password: "wrong" })).status).toBe(401);
    }
    expect((await login()).status).toBe(429);

    clock.advance(15 * MINUTE);
    expect((await login()).status).toBe(200);
  });
});

describe("GET /v1/session", () => {
  it("returns the user and the same CSRF token for a valid session", async () => {
    const s = await loggedIn();
    const res = await request(app).get("/v1/session").set("Cookie", s.cookie);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({ userId: s.userId, csrfToken: s.csrfToken });
  });

  it("returns 401 without a cookie, with an unknown token, or with duplicate session cookies", async () => {
    const s = await loggedIn();
    expect((await request(app).get("/v1/session")).status).toBe(401);
    expect((await request(app).get("/v1/session").set("Cookie", "__Host-session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).status).toBe(401);
    expect((await request(app).get("/v1/session").set("Cookie", `${s.cookie}; ${s.cookie}`)).status).toBe(401);
  });

  it("expires after 30 minutes idle, and activity extends the idle window", async () => {
    const s = await loggedIn();
    clock.advance(29 * MINUTE);
    expect((await request(app).get("/v1/session").set("Cookie", s.cookie)).status).toBe(200);
    clock.advance(29 * MINUTE);
    expect((await request(app).get("/v1/session").set("Cookie", s.cookie)).status).toBe(200);
    clock.advance(30 * MINUTE);
    expect((await request(app).get("/v1/session").set("Cookie", s.cookie)).status).toBe(401);
  });

  it("expires at the 8 hour absolute limit even with continuous activity", async () => {
    const s = await loggedIn();
    for (let elapsed = 0; elapsed < 8 * 60 - 20; elapsed += 20) {
      clock.advance(20 * MINUTE);
      expect((await request(app).get("/v1/session").set("Cookie", s.cookie)).status).toBe(200);
    }
    clock.advance(20 * MINUTE);
    expect((await request(app).get("/v1/session").set("Cookie", s.cookie)).status).toBe(401);
  });
});

describe("DELETE /v1/session (logout)", () => {
  function logout(cookie: string | null, csrf: string | null, origin: string | null = ORIGIN) {
    const req = request(app).delete("/v1/session");
    if (cookie) req.set("Cookie", cookie);
    if (csrf) req.set("X-CSRF-Token", csrf);
    if (origin) req.set("Origin", origin);
    return req;
  }

  it("requires an allowed Origin and a valid CSRF token", async () => {
    const s = await loggedIn();
    expect((await logout(s.cookie, s.csrfToken, null)).status).toBe(403);
    expect((await logout(s.cookie, null)).status).toBe(403);
    expect((await logout(s.cookie, "x".repeat(43))).status).toBe(403);
    // The CSRF token of a different session does not work either.
    const other = await loggedIn();
    expect((await logout(s.cookie, other.csrfToken)).status).toBe(403);
    // Two CSRF headers are rejected even if one is right.
    const dup = request(app).delete("/v1/session").set("Origin", ORIGIN).set("Cookie", s.cookie).set("X-CSRF-Token", [s.csrfToken, s.csrfToken] as unknown as string);
    expect((await dup).status).toBe(403);
    expect((await request(app).get("/v1/session").set("Cookie", s.cookie)).status).toBe(200);
  });

  it("revokes the session, clears the cookie and blocks later requests", async () => {
    const s = await loggedIn();
    const res = await logout(s.cookie, s.csrfToken);
    expect(res.status).toBe(204);
    expect([res.headers["set-cookie"]].flat().join()).toMatch(/__Host-session=;.*Max-Age=0/);
    expect((await request(app).get("/v1/session").set("Cookie", s.cookie)).status).toBe(401);
  });

  it("still clears the cookie and returns 204 when there is no session", async () => {
    const res = await logout(null, null);
    expect(res.status).toBe(204);
    expect([res.headers["set-cookie"]].flat().join()).toMatch(/Max-Age=0/);
  });
});

describe("health and failure handling", () => {
  it("serves liveness without the database and readiness with it", async () => {
    expect((await request(app).get("/livez")).status).toBe(200);
    expect((await request(app).get("/readyz")).status).toBe(200);
  });

  it("does not report ready when a required migration is missing", async () => {
    const incomplete = { query: async () => ({ rows: [{ id: "001_sender_users_sessions.sql" }] }) };
    const incompleteApp = createOrdersApp({ db: incomplete as never, clock, config, logger: () => {} });
    expect((await request(incompleteApp).get("/readyz")).status).toBe(503);
  });

  it("returns a sanitized 503 when the database is unavailable", async () => {
    const broken = { query: async () => { throw new Error("connection refused at 10.0.0.1 password=secret"); } };
    const brokenApp = createOrdersApp({ db: broken as never, clock, config, logger: () => {} });

    const res = await request(brokenApp).post("/v1/sessions").set("Origin", ORIGIN).set("Content-Type", "application/json").send(USER_A);
    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({ code: "service_unavailable", message: expect.any(String), requestId: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toMatch(/10\.0\.0\.1|secret/);
    expect((await request(brokenApp).get("/readyz")).status).toBe(503);
  });
});

describe("source rate-limit isolation", () => {
  it("a blocked source cannot exhaust a different account's quota", async () => {
    const limiter = createLoginRateLimiter({ db: appPool, clock, config: { perAccount: 1, perSource: 1, windowMs: MINUTE } });
    expect(await limiter.allowLoginAttempt("one@example.test", "source-a")).toBe(true);
    expect(await limiter.allowLoginAttempt("two@example.test", "source-a")).toBe(false);
    expect(await limiter.allowLoginAttempt("two@example.test", "source-b")).toBe(true);
  });
});
