/**
 * ====================================================================================================
 * SHARED — environment variable helpers.
 * WHAT:   parseEnv (error names the variable, never prints its value), serviceDatabaseUrl (per-service DB role),
 *         currentWebhookKey (dispatcher signs with it), acceptedWebhookKeys (receiver accepts current + previous
 *         key during key rotation).
 * USED BY: orders/config.ts, receiver/server.ts, dispatcher/main.ts.
 * ====================================================================================================
 */
import { z } from "zod";
import { parseWebhookSecret, type WebhookKey } from "./contracts/webhook-auth.js";

export function parseEnv<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Name the variables, never their values.
    throw new Error(`Invalid configuration: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  }
  return parsed.data;
}

const KEY_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * Each service connects with its own least-privilege role. Falling back to the owner DATABASE_URL is allowed
 * for local development only and is logged as a warning.
 */
export function serviceDatabaseUrl(env: NodeJS.ProcessEnv, name: "ORDERS_DATABASE_URL" | "RECEIVER_DATABASE_URL", service: string): string {
  const url = env[name] ?? env.DATABASE_URL;
  if (!url) throw new Error(`Invalid configuration: ${name}`);
  if (!env[name]) {
    console.warn(JSON.stringify({ level: "warn", service, msg: `${name} not set; using owner DATABASE_URL (local development only)` }));
  }
  return url;
}

export function currentWebhookKey(env: NodeJS.ProcessEnv): WebhookKey {
  const e = parseEnv(z.object({ WEBHOOK_KEY_ID: KEY_ID, WEBHOOK_KEY: z.string().min(1) }), env);
  return { id: e.WEBHOOK_KEY_ID, secret: parseWebhookSecret("WEBHOOK_KEY", e.WEBHOOK_KEY) };
}

/** Current key, plus the previous key only while a rotation overlap is configured. */
export function acceptedWebhookKeys(env: NodeJS.ProcessEnv): Map<string, Buffer> {
  const current = currentWebhookKey(env);
  const keys = new Map([[current.id, current.secret]]);
  const prev = parseEnv(z.object({ WEBHOOK_PREVIOUS_KEY_ID: KEY_ID.optional(), WEBHOOK_PREVIOUS_KEY: z.string().min(1).optional() }), env);
  if (Boolean(prev.WEBHOOK_PREVIOUS_KEY_ID) !== Boolean(prev.WEBHOOK_PREVIOUS_KEY)) {
    throw new Error("Invalid configuration: WEBHOOK_PREVIOUS_KEY_ID and WEBHOOK_PREVIOUS_KEY must be set together");
  }
  if (prev.WEBHOOK_PREVIOUS_KEY_ID && prev.WEBHOOK_PREVIOUS_KEY) {
    if (prev.WEBHOOK_PREVIOUS_KEY_ID === current.id) throw new Error("Invalid configuration: previous and current key IDs must differ");
    keys.set(prev.WEBHOOK_PREVIOUS_KEY_ID, parseWebhookSecret("WEBHOOK_PREVIOUS_KEY", prev.WEBHOOK_PREVIOUS_KEY));
  }
  return keys;
}
