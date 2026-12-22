import pg from "pg";
import { createPool } from "../../packages/db/pool.js";
import { hashPassword } from "../../apps/orders/users.js";
import { assertDisposableDatabase, testDatabaseUrl, testRoleUrl } from "./env.js";

/** Owner connection, for fixtures and assertions only. */
export function createTestPool(): pg.Pool {
  return createPool(testDatabaseUrl());
}

/** Logs in as a service role, exactly as the deployed service does, so every test exercises that role's grants. */
export function createRolePool(role: "orders_app" | "receiver_app"): pg.Pool {
  return createPool(testRoleUrl(role));
}

export async function resetAll(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await assertDisposableDatabase(client);
    await client.query(`TRUNCATE receiver.notifications, receiver.inbox, sender.outbox, sender.order_requests,
                    sender.orders, sender.login_attempts, sender.sessions, sender.users CASCADE`);
  } finally { client.release(); }
}

/** Kept for the session tests. */
export const resetSenderData = resetAll;

export async function insertUser(pool: pg.Pool, email: string, password: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "INSERT INTO sender.users (email, password_hash) VALUES ($1, $2) RETURNING id",
    [email.toLowerCase(), await hashPassword(password)],
  );
  return result.rows[0]!.id;
}

export async function count(pool: pg.Pool, table: string): Promise<number> {
  const r = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
  return Number(r.rows[0]!.n);
}

/**
 * Wraps a pool so that the first query matching `pattern` on a transaction client fails,
 * simulating a storage failure in the middle of a transaction.
 */
export function failingOn(pool: pg.Pool, pattern: RegExp): pg.Pool {
  return {
    query: pool.query.bind(pool),
    connect: async () => {
      const client = await pool.connect();
      const original = client.query;
      const originalRelease = client.release;
      (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => {
        if (typeof text === "string" && pattern.test(text)) return Promise.reject(new Error("injected failure"));
        return (original as (...a: unknown[]) => unknown).call(client, text, ...rest);
      };
      // Undo the patch before the client goes back to the shared pool.
      client.release = (err?: Error | boolean) => {
        client.query = original;
        client.release = originalRelease;
        return originalRelease.call(client, err);
      };
      return client;
    },
  } as unknown as pg.Pool;
}
