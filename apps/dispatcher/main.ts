/**
 * ====================================================================================================
 * DISPATCHER — process entry point (`npm run start:dispatcher`). A background worker, no HTTP server.
 * WHAT:   Validates RECEIVER_URL and the signing key, opens a small pool (orders_app role), builds the pieces and
 *         starts the polling loop.
 * NEXT:   outbox-store.ts (database queue) + http-delivery.ts (HTTP sender) -> worker.ts (startLoop).
 * ====================================================================================================
 */
import { z } from "zod";
import { systemClock } from "../../packages/clock.js";
import { currentWebhookKey, parseEnv, serviceDatabaseUrl } from "../../packages/config.js";
import { createPool } from "../../packages/db/pool.js";
import { jsonLogger } from "../../packages/http/common.js";
import { createHttpDelivery, validateReceiverUrl } from "./http-delivery.js";
import { createOutboxStore } from "./outbox-store.js";
import { createDispatcher, startLoop } from "./worker.js";

const env = parseEnv(
  z.object({
    RECEIVER_URL: z.string().min(1),
    ALLOW_INSECURE_LOOPBACK_RECEIVER: z.enum(["true", "false"]).default("false"),
  }),
  process.env,
);
// Invalid destination or key configuration stops the process before any network call.
const receiverUrl = validateReceiverUrl(env.RECEIVER_URL, env.ALLOW_INSECURE_LOOPBACK_RECEIVER === "true" && process.env.NODE_ENV !== "production");
const key = currentWebhookKey(process.env);
const pool = createPool(serviceDatabaseUrl(process.env, "ORDERS_DATABASE_URL", "dispatcher"), { max: 5 });

const store = createOutboxStore(pool);
const dispatcher = createDispatcher({
  store,
  delivery: createHttpDelivery({ receiverUrl, key, clock: systemClock }),
  clock: systemClock,
  logger: jsonLogger,
});
const loop = startLoop(dispatcher, { store, clock: systemClock, logger: jsonLogger });
console.log(JSON.stringify({ level: "info", service: "dispatcher", msg: "started", receiver: receiverUrl.origin, keyId: key.id }));

async function shutdown(signal: string): Promise<void> {
  console.log(JSON.stringify({ level: "info", service: "dispatcher", msg: "shutting down", signal }));
  await loop.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
