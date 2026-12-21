/**
 * ====================================================================================================
 * SHARED — tiny migration runner.
 * WHAT:   Applies db/migrations/*.sql in name order, each in its own transaction, records them in
 *         public.schema_migrations, and holds an advisory lock so two runs never migrate at the same time.
 * USED BY: scripts/migrate.ts (`npm run db:migrate`) and tests/helpers/global-setup.ts.
 * ====================================================================================================
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { withVerifiedTls } from "./connection-string.js";

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
const SOURCE_MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
// Arbitrary constant: serializes concurrent migration runs.
const LOCK_ID = 727_211;

async function migrationsDir(): Promise<string> {
  for (const dir of [SOURCE_MIGRATIONS_DIR, MIGRATIONS_DIR]) {
    try {
      await readdir(dir);
      return dir;
    } catch {
      // try next location (source tree vs compiled dist/)
    }
  }
  throw new Error("db/migrations directory not found");
}

/**
 * Applies pending SQL migrations in filename order, each in its own transaction.
 * Use a direct (non-pooled) connection string: migrations hold a session-level advisory lock.
 */
export async function migrate(connectionString: string): Promise<string[]> {
  const dir = await migrationsDir();
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const client = new pg.Client({ connectionString: withVerifiedTls(connectionString) });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS public.schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set((await client.query<{ id: string }>("SELECT id FROM public.schema_migrations")).rows.map((r) => r.id));
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(path.join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (id) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    await client.end();
  }
  return applied;
}
