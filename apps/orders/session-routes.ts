/**
 * ====================================================================================================
 * ORDERS API — login / current session / logout endpoints.
 * FLOW (POST /v1/sessions — login):
 *   1. requireAllowedOrigin + jsonBody (http.ts)
 *   2. zod validates {email, password}
 *   3. rate-limit.ts counts the attempt (per account and per source IP) -> 429 if over the limit
 *   4. session.ts login() checks the Argon2 password and creates a session row
 *   5. Set-Cookie + {userId, csrfToken} returned to the browser
 * GET /v1/session    -> returns the CSRF token again for a live session.
 * DELETE /v1/session -> logout; needs Origin + CSRF, then session.ts revoke().
 * CALLED BY: app.ts.   NEXT: rate-limit.ts, session.ts, users.ts.
 * ====================================================================================================
 */
import { Router } from "express";
import { z } from "zod";
import type { Clock } from "../../packages/clock.js";
import type { Db } from "../../packages/db/pool.js";
import { HttpError, forbidden } from "../../packages/http/errors.js";
import {
  clearSessionCookie,
  jsonBody,
  requireAllowedOrigin,
  requireSession,
  sessionToken,
  setSessionCookie,
} from "./http.js";
import { createLoginRateLimiter, type RateLimitConfig } from "./rate-limit.js";
import { ABSOLUTE_TIMEOUT_MS, type SessionService } from "./session.js";
import { normalizeEmail } from "./users.js";

const LoginBody = z.strictObject({
  email: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(1024),
});

export function sessionRoutes(deps: {
  db: Db;
  clock: Clock;
  sessions: SessionService;
  allowedOrigin: string;
  rateLimit: RateLimitConfig;
}): Router {
  const { sessions } = deps;
  const limiter = createLoginRateLimiter({ db: deps.db, clock: deps.clock, config: deps.rateLimit });
  const router = Router();
  const sameOrigin = requireAllowedOrigin(deps.allowedOrigin);

  router.post("/v1/sessions", sameOrigin, ...jsonBody, async (req, res) => {
    const parsed = LoginBody.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "invalid_request", "Request body is invalid.");
    const { email, password } = parsed.data;

    if (!(await limiter.allowLoginAttempt(normalizeEmail(email), req.socket.remoteAddress ?? "unknown"))) {
      throw new HttpError(429, "rate_limited", "Too many attempts. Try again later.");
    }

    const session = await sessions.login(email, password, sessionToken(req));
    if (!session) throw new HttpError(401, "invalid_credentials", "Email or password is incorrect.");

    setSessionCookie(res, session.token, ABSOLUTE_TIMEOUT_MS);
    res.status(200).json({ userId: session.userId, csrfToken: session.csrfToken });
  });

  router.get("/v1/session", requireSession(sessions), (_req, res) => {
    const session = res.locals.session!;
    res.json({ userId: session.userId, csrfToken: session.csrfToken });
  });

  router.delete("/v1/session", sameOrigin, async (req, res) => {
    const token = sessionToken(req);
    const session = await sessions.validate(token);
    if (session) {
      // A live session can only be ended by a request that proves it came from our page.
      const presented = req.headersDistinct["x-csrf-token"];
      if (!token || presented?.length !== 1 || !sessions.csrfMatches(token, presented[0])) throw forbidden();
      await sessions.revoke(token);
    }
    clearSessionCookie(res);
    res.status(204).end();
  });

  return router;
}
