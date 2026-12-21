/**
 * ====================================================================================================
 * SHARED CONTRACT — webhook signing (dispatcher) and verification (receiver).
 * HOW:    signature = "v1=" + hex(HMAC-SHA256(secret, "<unix-timestamp>." + rawBody))
 *         headers   = x-webhook-key-id, x-webhook-timestamp, x-webhook-signature
 * VERIFY: each header exactly once -> known key id -> timestamp within ±300 s (blocks old replays)
 *         -> constant-time compare (timingSafeEqual, no timing leak).
 * USED BY: dispatcher/http-delivery.ts (signWebhook), receiver/webhook-route.ts (verifyWebhook).
 * ====================================================================================================
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const HEADER_KEY_ID = "x-webhook-key-id";
export const HEADER_TIMESTAMP = "x-webhook-timestamp";
export const HEADER_SIGNATURE = "x-webhook-signature";
export const FRESHNESS_WINDOW_SECONDS = 300;
export const MIN_KEY_BYTES = 32;

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;
const SIGNATURE_PATTERN = /^v1=[0-9a-f]{64}$/;

export interface WebhookKey {
  id: string;
  secret: Buffer;
}

function mac(secret: Buffer, timestamp: string, body: Buffer): Buffer {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest();
}

/** Headers for one delivery attempt: a fresh timestamp and signature over the unchanged body bytes. */
export function signWebhook(key: WebhookKey, body: Buffer, now: Date): Record<string, string> {
  const timestamp = Math.floor(now.getTime() / 1000).toString();
  return {
    [HEADER_KEY_ID]: key.id,
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_SIGNATURE]: `v1=${mac(key.secret, timestamp, body).toString("hex")}`,
  };
}

export type VerifyResult = { ok: true; keyId: string } | { ok: false; reason: string };

/**
 * Verifies key ID, freshness and HMAC over the exact raw bytes. Each header must appear exactly once.
 * `headers` maps a lower-case header name to every value received for it.
 */
export function verifyWebhook(
  headers: Record<string, string[] | undefined>,
  body: Buffer,
  keys: ReadonlyMap<string, Buffer>,
  now: Date,
): VerifyResult {
  const one = (name: string) => {
    const values = headers[name];
    return values && values.length === 1 ? values[0] : undefined;
  };
  const keyId = one(HEADER_KEY_ID);
  const timestamp = one(HEADER_TIMESTAMP);
  const signature = one(HEADER_SIGNATURE);
  if (!keyId || !timestamp || !signature) return { ok: false, reason: "missing_or_duplicate_header" };
  if (!KEY_ID_PATTERN.test(keyId) || !TIMESTAMP_PATTERN.test(timestamp) || !SIGNATURE_PATTERN.test(signature)) {
    return { ok: false, reason: "malformed_header" };
  }
  const secret = keys.get(keyId);
  if (!secret) return { ok: false, reason: "unknown_key" };

  const skew = Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp));
  if (skew > FRESHNESS_WINDOW_SECONDS) return { ok: false, reason: "stale_timestamp" };

  const expected = mac(secret, timestamp, body);
  const presented = Buffer.from(signature.slice(3), "hex");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true, keyId };
}

/** Parses a base64 secret and refuses keys that are too short to be safe. */
export function parseWebhookSecret(name: string, base64: string): Buffer {
  const secret = Buffer.from(base64, "base64");
  if (secret.length < MIN_KEY_BYTES || secret.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "")) {
    throw new Error(`Invalid configuration: ${name} must be base64 encoding at least ${MIN_KEY_BYTES} bytes`);
  }
  return secret;
}
