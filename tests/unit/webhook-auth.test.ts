import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseWebhookSecret, signWebhook, verifyWebhook } from "../../packages/contracts/webhook-auth.js";

const key = { id: "k1", secret: randomBytes(32) };
const keys = new Map([[key.id, key.secret]]);
const NOW = new Date("2026-12-21T10:00:00.000Z");
const body = Buffer.from('{"a":1}');

function asDistinct(h: Record<string, string>) {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, [v]]));
}

describe("webhook signatures", () => {
  it("verifies its own signature over the exact bytes", () => {
    expect(verifyWebhook(asDistinct(signWebhook(key, body, NOW)), body, keys, NOW)).toEqual({ ok: true, keyId: "k1" });
  });

  it("fails for a one-byte change, another key, or a different timestamp", () => {
    const h = signWebhook(key, body, NOW);
    expect(verifyWebhook(asDistinct(h), Buffer.from('{"a":2}'), keys, NOW).ok).toBe(false);
    expect(verifyWebhook(asDistinct(h), body, new Map([["k1", randomBytes(32)]]), NOW).ok).toBe(false);
    expect(verifyWebhook(asDistinct({ ...h, "x-webhook-timestamp": String(Number(h["x-webhook-timestamp"]) + 1) }), body, keys, NOW).ok).toBe(false);
  });

  it("signs the timestamp together with the body, so the timestamp cannot be swapped", () => {
    const a = signWebhook(key, body, NOW);
    const b = signWebhook(key, body, new Date(NOW.getTime() + 1000));
    expect(a["x-webhook-signature"]).not.toBe(b["x-webhook-signature"]);
  });

  it("rejects upper-case hex, truncated or padded signatures", () => {
    const h = signWebhook(key, body, NOW);
    const sig = h["x-webhook-signature"]!;
    for (const bad of [sig.toUpperCase(), sig.slice(0, -2), sig + "00", sig.replace("v1=", "")]) {
      expect(verifyWebhook(asDistinct({ ...h, "x-webhook-signature": bad }), body, keys, NOW).ok).toBe(false);
    }
  });

  it("rejects duplicated headers", () => {
    const h = signWebhook(key, body, NOW);
    const d = asDistinct(h);
    d["x-webhook-signature"] = [h["x-webhook-signature"]!, h["x-webhook-signature"]!];
    expect(verifyWebhook(d, body, keys, NOW)).toEqual({ ok: false, reason: "missing_or_duplicate_header" });
  });
});

describe("parseWebhookSecret", () => {
  it("refuses short or non-base64 secrets", () => {
    expect(() => parseWebhookSecret("K", randomBytes(16).toString("base64"))).toThrow(/at least 32 bytes/);
    expect(() => parseWebhookSecret("K", "not base64 at all!!".repeat(4))).toThrow();
    expect(parseWebhookSecret("K", randomBytes(32).toString("base64"))).toHaveLength(32);
  });
});
