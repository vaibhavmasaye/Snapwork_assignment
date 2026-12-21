/**
 * ====================================================================================================
 * ORDERS API — process entry point (`npm run start:orders`).
 * WHAT:   Reads config, opens one Postgres pool, starts the Express app, and shuts down cleanly on SIGTERM/SIGINT.
 * NEXT:   config.ts (loadOrdersConfig) -> packages/db/pool.ts (createPool) -> app.ts (createOrdersApp)
 *         -> packages/http/common.ts (listenOrExit).
 * ====================================================================================================
 */
import { systemClock } from "../../packages/clock.js";
import { createPool } from "../../packages/db/pool.js";
import { listenOrExit } from "../../packages/http/common.js";
import { createOrdersApp } from "./app.js";
import { loadOrdersConfig } from "./config.js";

const config = loadOrdersConfig();
const pool = createPool(config.databaseUrl);
const server = listenOrExit(createOrdersApp({ db: pool, clock: systemClock, config: config.app }), config.port, "orders-api");

function shutdown(signal: string): void {
  console.log(JSON.stringify({ level: "info", service: "orders-api", msg: "shutting down", signal }));
  server.close(() => void pool.end().then(() => process.exit(0)));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
