/**
 * ====================================================================================================
 * SHARED — Express plumbing used by both HTTP services.
 * WHAT:   requestContext -> request id, no-store + nosniff headers, ONE JSON log line per request (no secrets)
 *         errorHandler   -> converts thrown errors into {error:{code,message,requestId}} JSON (500s never leak details)
 *         healthRoutes   -> /livez (process alive) and /readyz (database reachable + migrated)
 *         listenOrExit   -> starts the server; exits with code 1 if the port is busy (Express 5 would hide it)
 * USED BY: orders/app.ts, receiver/app.ts, server.ts files.
 * ====================================================================================================
 */
import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";
import { DependencyUnavailableError, HttpError } from "./errors.js";

export type Logger = (entry: Record<string, unknown>) => void;
export const jsonLogger: Logger = (entry) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));
export const silentLogger: Logger = () => {};

export const MAX_BODY_BYTES = 16 * 1024;

declare module "express-serve-static-core" {
  interface Locals {
    requestId: string;
  }
}

/** Request ID, no-store caching and one structured log line per request (no bodies, cookies or tokens). */
export function requestContext(service: string, logger: Logger): RequestHandler {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    res.locals.requestId = randomUUID();
    res.setHeader("X-Request-Id", res.locals.requestId);
    res.setHeader("Cache-Control", "no-store");
    // Browsers must not guess a different content type than the one we send (MIME sniffing).
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.on("finish", () => {
      logger({
        level: "info",
        service,
        requestId: res.locals.requestId,
        method: req.method,
        route: req.route?.path ?? "unmatched",
        status: res.statusCode,
        durationMs: Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10,
        ...(res.locals.logFields ?? {}),
      });
    });
    next();
  };
}

declare module "express-serve-static-core" {
  interface Locals {
    logFields?: Record<string, unknown>;
  }
}

export const notFound: RequestHandler = (_req, _res, next) => next(new HttpError(404, "not_found", "Not found."));

export function errorHandler(service: string, logger: Logger): ErrorRequestHandler {
  return (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    let status = 500;
    let code = "internal_error";
    let message = "Something went wrong.";

    if (err instanceof HttpError) {
      ({ status, code, message } = err);
    } else if (err instanceof DependencyUnavailableError) {
      status = 503;
      code = "service_unavailable";
      message = "Service temporarily unavailable.";
    } else if (isBodyParserError(err)) {
      status = err.type === "entity.too.large" ? 413 : 400;
      code = status === 413 ? "payload_too_large" : "invalid_request";
      message = status === 413 ? "Request body too large." : "Malformed request body.";
    }

    if (status >= 500) {
      const cause = err instanceof DependencyUnavailableError ? err.cause : err;
      logger({
        level: "error",
        service,
        requestId: res.locals.requestId,
        code,
        error: cause instanceof Error ? cause.name : "unknown",
        // pg error codes (e.g. 57P01) are safe to log; messages can contain host names, so they are not logged.
        dbCode: typeof (cause as { code?: unknown })?.code === "string" ? (cause as { code: string }).code : undefined,
      });
    }
    if (res.headersSent) return;
    res.status(status).json({ error: { code, message, requestId: res.locals.requestId } });
  };
}

function isBodyParserError(err: unknown): err is { type: string } {
  return typeof err === "object" && err !== null && typeof (err as { type?: unknown }).type === "string";
}

/** Liveness never touches the database; readiness checks the database answers and migrations ran. */
export function healthRoutes(app: import("express").Express, db: { query: (sql: string) => Promise<{ rows: Array<{ id: string }> }> }): void {
  app.get("/livez", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get("/readyz", async (_req, res) => {
    try {
      const expected = ["001_sender_users_sessions.sql", "002_sender_orders_outbox.sql", "003_receiver_inbox_notifications.sql", "004_service_roles.sql", "005_dto_integrity.sql"];
      const result = await db.query("SELECT id FROM public.schema_migrations");
      const applied = new Set(result.rows.map((row) => row.id));
      if (!expected.every((id) => applied.has(id))) throw new Error("Required migration missing");
    } catch (err) {
      throw new DependencyUnavailableError(err);
    }
    res.json({ status: "ready" });
  });
}

/** Starts an HTTP server and fails loudly (exit 1) if the port cannot be bound. */
export function listenOrExit(app: import("express").Express, port: number, service: string) {
  const server = app.listen(port, process.env.HTTP_BIND_HOST ?? "127.0.0.1", (err?: Error) => {
    if (err) {
      console.error(JSON.stringify({ level: "fatal", service, msg: "cannot listen", port, error: (err as NodeJS.ErrnoException).code ?? err.name }));
      process.exit(1);
    }
    console.log(JSON.stringify({ level: "info", service, msg: "listening", port }));
  });
  return server;
}
