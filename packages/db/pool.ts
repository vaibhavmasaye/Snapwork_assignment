/**
 * ====================================================================================================
 * SHARED — Postgres connection pool.
 * WHAT:   One pg.Pool per process with timeouts (connect 5 s, statement 5 s) and forced certificate checking.
 *         `Db` is a small interface so tests can pass a database that fails on purpose.
 * USED BY: every server.ts / main.ts and scripts.   NEXT: connection-string.ts.
 * ====================================================================================================
 */
import pg from "pg";
import { withVerifiedTls } from "./connection-string.js";

/** Minimal query surface the services depend on, so tests can substitute a failing database. */
export interface Db {
  query: pg.Pool["query"];
  connect?: pg.Pool["connect"];
}

/**
 * A long-running Node process keeps one pg pool for its lifetime.
 * On Neon, application traffic uses the pooled (-pooler) DATABASE_URL.
 */
export function createPool(connectionString: string, options: { max?: number } = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString: withVerifiedTls(connectionString),
    max: options.max ?? 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 5_000,
  });
  // An idle client can drop (for example when Neon scales to zero). Log it without crashing the process.
  pool.on("error", (err) => {
    console.error(JSON.stringify({ level: "error", msg: "idle database client error", error: err.message }));
  });
  return pool;
}
