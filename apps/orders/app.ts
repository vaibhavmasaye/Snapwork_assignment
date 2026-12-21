/**
 * ====================================================================================================
 * ORDERS API — builds the Express app (no network listening here, so tests can use it directly).
 * WHAT:   Wires middleware and routes in this order for every request:
 *           requestContext (request id, log line) -> /livez, /readyz -> session routes -> order routes
 *           -> notFound (404) -> errorHandler (turns thrown errors into JSON responses).
 * CALLED BY: server.ts, and every integration test.
 * NEXT:   session-routes.ts (login/logout) and order-routes.ts (create/get order).
 * ====================================================================================================
 */
import express from "express";
import type { Clock } from "../../packages/clock.js";
import type { Db } from "../../packages/db/pool.js";
import { errorHandler, healthRoutes, jsonLogger, notFound, requestContext, type Logger } from "../../packages/http/common.js";
import { createOrderService } from "./order-service.js";
import { orderRoutes } from "./order-routes.js";
import type { RateLimitConfig } from "./rate-limit.js";
import { createSessionService } from "./session.js";
import { sessionRoutes } from "./session-routes.js";
import { dummyPasswordHash } from "./users.js";

export interface OrdersAppConfig {
  allowedOrigin: string;
  csrfSecret: string;
  rateLimit: RateLimitConfig;
}

const SERVICE = "orders-api";

export function createOrdersApp({
  db,
  clock,
  config,
  logger = jsonLogger,
}: {
  db: Db;
  clock: Clock;
  config: OrdersAppConfig;
  logger?: Logger;
}) {
  // Compute the dummy hash now, so the first unknown-account login is not measurably slower.
  void dummyPasswordHash();

  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);
  // Client IP comes from the socket. Forwarded headers are not trusted unless a proxy is configured.
  app.set("trust proxy", false);

  app.use(requestContext(SERVICE, logger));
  healthRoutes(app, db);

  const sessions = createSessionService({ db, clock, csrfSecret: config.csrfSecret });
  const orders = createOrderService({ db, clock });
  app.use(sessionRoutes({ db, clock, sessions, allowedOrigin: config.allowedOrigin, rateLimit: config.rateLimit }));
  app.use(orderRoutes({ sessions, orders, allowedOrigin: config.allowedOrigin }));

  app.use(notFound);
  app.use(errorHandler(SERVICE, logger));
  return app;
}
