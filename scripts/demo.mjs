import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Synthetic local demonstration. No external URL or live database is accepted.
const origin = "http://localhost:3000";
const base = "http://127.0.0.1:3000";
if (process.env.ALLOWED_ORIGIN !== origin || !process.env.ORDERS_DATABASE_URL?.includes("@127.0.0.1:55433/snapwork_demo?")) {
  throw new Error("Run the demo only with the local demo configuration");
}
async function call(path, options = {}) {
  return fetch(base + path, { ...options, headers: { Origin: origin, ...options.headers }, signal: AbortSignal.timeout(5000) });
}
const login = await call("/v1/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: process.env.DEMO_USER_A_EMAIL, password: process.env.DEMO_USER_A_PASSWORD }) });
assert.equal(login.status, 200);
const cookie = login.headers.get("set-cookie")?.split(";")[0];
assert.ok(cookie);
const { csrfToken } = await login.json();
const headers = { Cookie: cookie, "X-CSRF-Token": csrfToken, "Idempotency-Key": randomUUID(), "Content-Type": "application/json" };
const body = JSON.stringify({ sku: "DEMO-1", quantity: 1 });
const created = await call("/v1/orders", { method: "POST", headers, body });
assert.equal(created.status, 201);
const order = await created.json();
const repeated = await call("/v1/orders", { method: "POST", headers, body });
assert.equal(repeated.status, 201);
assert.equal(repeated.headers.get("idempotent-replayed"), "true");
assert.equal((await repeated.json()).id, order.id);
const conflict = await call("/v1/orders", { method: "POST", headers, body: JSON.stringify({ sku: "DEMO-1", quantity: 2 }) });
assert.equal(conflict.status, 409);
const noCsrf = await call("/v1/orders", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", "Idempotency-Key": randomUUID() }, body });
assert.equal(noCsrf.status, 403);
let delivered = false;
for (let i = 0; i < 30; i++) {
  const res = await call("/v1/orders/" + order.id, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  const state = (await res.json()).deliveryStatus;
  if (state === "delivered") { delivered = true; break; }
  assert.notEqual(state, "failed");
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
assert.ok(delivered, "Webhook did not become delivered before deadline");
assert.equal((await call("/v1/session", { method: "DELETE", headers })).status, 204);
assert.equal((await call("/v1/session", { headers: { Cookie: cookie } })).status, 401);
console.log("PASS: login, create, replay, conflict, CSRF rejection, webhook delivery, logout");
