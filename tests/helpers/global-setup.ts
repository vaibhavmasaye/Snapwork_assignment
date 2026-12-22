import { migrate } from "../../packages/db/migrate.js";
import { createPool } from "../../packages/db/pool.js";
import { assertDisposableDatabase, testDatabaseUrl, testRoleUrl } from "./env.js";

export default async function setup(): Promise<void> {
  const url = testDatabaseUrl();
  const owner = createPool(url);
  try { await assertDisposableDatabase(owner); } finally { await owner.end(); }
  // Verify both role URLs before any migration.
  for (const role of ["orders_app", "receiver_app"] as const) {
    const pool = createPool(testRoleUrl(role));
    try { await assertDisposableDatabase(pool, role); } finally { await pool.end(); }
  }
  await migrate(url);
}
