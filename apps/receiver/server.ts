/**
 * ====================================================================================================
 * RECEIVER — process entry point (`npm run start:receiver`).
 * WHAT:   Reads RECEIVER_PORT and the webhook keys, opens its own pool (receiver_app role), starts app.ts.
 * NEXT:   app.ts (createReceiverApp).
 * ====================================================================================================
 */
import { z } from "zod";
import { systemClock } from "../../packages/clock.js";
import { acceptedWebhookKeys, parseEnv, serviceDatabaseUrl } from "../../packages/config.js";
import { createPool } from "../../packages/db/pool.js";
import { listenOrExit } from "../../packages/http/common.js";
import { createReceiverApp } from "./app.js";

const env = parseEnv(z.object({ RECEIVER_PORT: z.coerce.number().int().min(1).max(65535).default(3001) }), process.env);
const pool = createPool(serviceDatabaseUrl(process.env, "RECEIVER_DATABASE_URL", "receiver"));
const app = createReceiverApp({ db: pool, clock: systemClock, keys: acceptedWebhookKeys(process.env) });
const server = listenOrExit(app, env.RECEIVER_PORT, "receiver");

function shutdown(signal: string): void {
  console.log(JSON.stringify({ level: "info", service: "receiver", msg: "shutting down", signal }));
  server.close(() => void pool.end().then(() => process.exit(0)));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
