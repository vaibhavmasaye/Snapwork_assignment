/**
 * ====================================================================================================
 * RECEIVER — builds the Express app that accepts webhooks from the dispatcher.
 * WHAT:   requestContext -> /livez, /readyz -> webhook-route.ts -> notFound -> errorHandler.
 * CALLED BY: server.ts and tests.   NEXT: webhook-route.ts.
 * ====================================================================================================
 */
import express from "express";
import type { Clock } from "../../packages/clock.js";
import type { Db } from "../../packages/db/pool.js";
import { errorHandler, healthRoutes, jsonLogger, notFound, requestContext, type Logger } from "../../packages/http/common.js";
import { createInboxStore } from "./inbox-store.js";
import { webhookRoutes } from "./webhook-route.js";

const SERVICE = "receiver";

export function createReceiverApp({
  db,
  clock,
  keys,
  producerId = "orders-api",
  logger = jsonLogger,
}: {
  db: Db;
  clock: Clock;
  keys: ReadonlyMap<string, Buffer>;
  producerId?: string;
  logger?: Logger;
}) {
  if (keys.size === 0) throw new Error("Invalid configuration: receiver needs at least one webhook key");
  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);
  app.set("trust proxy", false);
  app.use(requestContext(SERVICE, logger));
  healthRoutes(app, db);
  app.use(webhookRoutes({ clock, inbox: createInboxStore(db), keys, producerId }));
  app.use(notFound);
  app.use(errorHandler(SERVICE, logger));
  return app;
}
