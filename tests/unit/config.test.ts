import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadOrdersConfig } from "../../apps/orders/config.js";
import { acceptedWebhookKeys, serviceDatabaseUrl } from "../../packages/config.js";

const k = () => randomBytes(32).toString("base64");

describe("orders config", () => {
  const base = { ORDERS_DATABASE_URL: "postgres://orders_app:p@h/db", ALLOWED_ORIGIN: "https://app.example", CSRF_SECRET: "s".repeat(32) };

  it("loads a valid configuration", () => {
    expect(loadOrdersConfig(base).app.allowedOrigin).toBe("https://app.example");
  });

  it.each([
    ["origin with a path", { ALLOWED_ORIGIN: "https://app.example/x" }],
    ["origin with trailing slash", { ALLOWED_ORIGIN: "https://app.example/" }],
    ["short CSRF secret", { CSRF_SECRET: "short" }],
    ["bad port", { PORT: "99999" }],
  ])("rejects %s, naming the variable but not its value", (_n, override) => {
    let message = "";
    try {
      loadOrdersConfig({ ...base, ...override });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^Invalid configuration/);
    for (const v of Object.values(override)) expect(message).not.toContain(v);
  });
});

describe("webhook keys", () => {
  it("accepts the current key alone, or with a distinct previous key", () => {
    expect([...acceptedWebhookKeys({ WEBHOOK_KEY_ID: "k2", WEBHOOK_KEY: k() }).keys()]).toEqual(["k2"]);
    const both = acceptedWebhookKeys({ WEBHOOK_KEY_ID: "k2", WEBHOOK_KEY: k(), WEBHOOK_PREVIOUS_KEY_ID: "k1", WEBHOOK_PREVIOUS_KEY: k() });
    expect([...both.keys()].sort()).toEqual(["k1", "k2"]);
  });

  it.each([
    ["missing key", { WEBHOOK_KEY_ID: "k2" }],
    ["half-configured previous key", { WEBHOOK_KEY_ID: "k2", WEBHOOK_KEY: k(), WEBHOOK_PREVIOUS_KEY_ID: "k1" }],
    ["same ID twice", { WEBHOOK_KEY_ID: "k2", WEBHOOK_KEY: k(), WEBHOOK_PREVIOUS_KEY_ID: "k2", WEBHOOK_PREVIOUS_KEY: k() }],
    ["weak key", { WEBHOOK_KEY_ID: "k2", WEBHOOK_KEY: randomBytes(8).toString("base64") }],
    ["bad key ID", { WEBHOOK_KEY_ID: "k 2", WEBHOOK_KEY: k() }],
  ])("fails closed for %s", (_n, env) => {
    expect(() => acceptedWebhookKeys(env)).toThrow(/Invalid configuration/);
  });
});

describe("service role URLs", () => {
  it("does not fall back to the owner", () => {
    expect(() => serviceDatabaseUrl({ DATABASE_URL: "postgres://owner:p@h/db" }, "ORDERS_DATABASE_URL", "orders")).toThrow();
  });
  it("rejects an owner URL even in the specific service variable", () => {
    expect(() => serviceDatabaseUrl({ ORDERS_DATABASE_URL: "postgres://owner:p@h/db" }, "ORDERS_DATABASE_URL", "orders")).toThrow();
  });
  it("requires the receiver role for receiver configuration", () => {
    expect(() => serviceDatabaseUrl({ RECEIVER_DATABASE_URL: "postgres://orders_app:p@h/db" }, "RECEIVER_DATABASE_URL", "receiver")).toThrow();
  });
});
