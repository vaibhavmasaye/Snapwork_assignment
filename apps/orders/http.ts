/**
 * ====================================================================================================
 * ORDERS API — reusable HTTP middleware (security checks that run before a route handler).
 * WHAT:   jsonBody            -> only application/json, max 16 KiB
 *         requireAllowedOrigin -> exact Origin header match (blocks cross-site requests)
 *         requireSession       -> reads the __Host-session cookie, validates it via session.ts
 *         requireCsrf          -> checks X-CSRF-Token matches the session
 *         set/clearSessionCookie -> writes the cookie with Secure, HttpOnly, SameSite=Lax
 * CALLED BY: session-routes.ts and order-routes.ts.
 * NEXT:   session.ts (validate / csrfMatches).
 * ====================================================================================================
 */
import type { Request, RequestHandler, Response } from "express";
import express from "express";
import { HttpError, forbidden, unauthorized } from "../../packages/http/errors.js";
import { MAX_BODY_BYTES } from "../../packages/http/common.js";
import type { SessionContext, SessionService } from "./session.js";

export const SESSION_COOKIE = "__Host-session";

declare module "express-serve-static-core" {
  interface Locals {
    session?: SessionContext;
  }
}

/** Parses a JSON body with a 16 KiB cap. Non-JSON media types are rejected with 415. */
export const jsonBody: RequestHandler[] = [
  (req, _res, next) => {
    next(req.is("application/json") ? undefined : new HttpError(415, "unsupported_media_type", "Content-Type must be application/json."));
  },
  express.json({ limit: MAX_BODY_BYTES, strict: true }),
];

/** Exact Origin match. A missing Origin is rejected. */
export function requireAllowedOrigin(allowedOrigin: string): RequestHandler {
  return (req, _res, next) => {
    const origins = req.headersDistinct.origin;
    next(origins?.length === 1 && origins[0] === allowedOrigin ? undefined : forbidden());
  };
}

/** Returns the session token only when exactly one session cookie is present in exactly one Cookie header. */
export function sessionToken(req: Request): string | undefined {
  const cookies = req.headersDistinct.cookie;
  if (cookies?.length !== 1) return undefined;
  const header = cookies[0]!;
  const values = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${SESSION_COOKIE}=`))
    .map((part) => part.slice(SESSION_COOKIE.length + 1));
  return values.length === 1 ? values[0] : undefined;
}

export function setSessionCookie(res: Response, token: string, maxAgeMs: number): void {
  res.append(
    "Set-Cookie",
    `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}; Secure; HttpOnly; SameSite=Lax`,
  );
}

export function clearSessionCookie(res: Response): void {
  res.append("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`);
}

export function requireSession(sessions: SessionService): RequestHandler {
  return async (req, res, next) => {
    const session = await sessions.validate(sessionToken(req));
    if (!session) return next(unauthorized());
    res.locals.session = session;
    next();
  };
}

/** Requires the session-bound CSRF token in exactly one X-CSRF-Token header. Run after requireSession. */
export function requireCsrf(sessions: SessionService): RequestHandler {
  return (req, _res, next) => {
    const token = sessionToken(req);
    const presented = req.headersDistinct["x-csrf-token"];
    next(token && presented?.length === 1 && sessions.csrfMatches(token, presented[0]) ? undefined : forbidden());
  };
}
