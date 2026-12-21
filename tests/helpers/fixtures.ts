import { randomBytes } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import type { OrdersAppConfig } from "../../apps/orders/app.js";

export const ORIGIN = "https://app.snapwork.test";
export const USER_A = { email: "user.a@example.test", password: "correct horse battery staple A" };
export const USER_B = { email: "user.b@example.test", password: "correct horse battery staple B" };
export const MINUTE = 60_000;
export const T0 = new Date("2026-12-21T10:00:00.000Z");

export const ordersConfig: OrdersAppConfig = {
  allowedOrigin: ORIGIN,
  csrfSecret: "test-csrf-secret-that-is-at-least-32-characters",
  rateLimit: { windowMs: 15 * MINUTE, perAccount: 5, perSource: 1000 },
};

export const KEY_CURRENT = { id: "k2", secret: randomBytes(32) };
export const KEY_PREVIOUS = { id: "k1", secret: randomBytes(32) };

export interface Session {
  cookie: string;
  csrfToken: string;
  userId: string;
}

export async function loginAs(app: Express, user: { email: string; password: string }): Promise<Session> {
  const res = await request(app).post("/v1/sessions").set("Origin", ORIGIN).set("Content-Type", "application/json").send(user);
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  const cookie = [res.headers["set-cookie"]].flat().find((c) => c?.startsWith("__Host-session="))!.split(";")[0]!;
  return { cookie, csrfToken: res.body.csrfToken, userId: res.body.userId };
}

export function createOrder(app: Express, s: Session, body: unknown, key: string | null = "key-1") {
  const req = request(app)
    .post("/v1/orders")
    .set("Origin", ORIGIN)
    .set("Cookie", s.cookie)
    .set("X-CSRF-Token", s.csrfToken)
    .set("Content-Type", "application/json");
  if (key !== null) req.set("Idempotency-Key", key);
  return req.send(JSON.stringify(body));
}
