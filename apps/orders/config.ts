/**
 * ====================================================================================================
 * ORDERS API — configuration.
 * WHAT:   Validates environment variables with zod and fails fast if anything is missing or wrong.
 * CALLED BY: server.ts.   NEXT: the returned object is passed into app.ts (createOrdersApp).
 * ====================================================================================================
 */
import { z } from "zod";
import { parseEnv, serviceDatabaseUrl } from "../../packages/config.js";

const Env = z.object({
  ALLOWED_ORIGIN: z.url().refine((v) => new URL(v).origin === v, "must be an origin without a path"),
  CSRF_SECRET: z.string().min(32),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

/** Fails fast on missing or invalid configuration. */
export function loadOrdersConfig(env: NodeJS.ProcessEnv = process.env) {
  const e = parseEnv(Env, env);
  return {
    databaseUrl: serviceDatabaseUrl(env, "ORDERS_DATABASE_URL", "orders-api"),
    port: e.PORT,
    app: {
      allowedOrigin: e.ALLOWED_ORIGIN,
      csrfSecret: e.CSRF_SECRET,
      rateLimit: { windowMs: 15 * 60_000, perAccount: 5, perSource: 20 },
    },
  };
}
