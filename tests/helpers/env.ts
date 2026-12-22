import { existsSync } from "node:fs";

const TEST_OWNER = "snapwork_test_owner";
export const TEST_DB_NAME = "snapwork_test";
export const TEST_DB_MARKER = "snapwork-disposable-test-only-v1";

function loadTestEnv(): void {
  if (existsSync(".env.test")) process.loadEnvFile(".env.test");
}

/** Refuse remote hosts, arbitrary database names, query overrides, and non-test role URLs. */
export function validateTestUrl(value: string | undefined, role: string): string {
  if (!value) throw new Error("Missing disposable test database configuration");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid disposable test database URL"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== "127.0.0.1" ||
      url.port !== "55432" || url.pathname !== "/" + TEST_DB_NAME || url.username !== role ||
      url.searchParams.getAll("sslmode").length !== 1 || url.searchParams.get("sslmode") !== "disable" ||
      [...url.searchParams.keys()].some((k) => k !== "sslmode") || url.hash) {
    throw new Error("Refusing non-disposable test database URL");
  }
  return value;
}

export function testDatabaseUrl(): string {
  loadTestEnv();
  if (process.env.SNAPWORK_TEST_DB_CONFIRM !== "disposable-local") throw new Error("Explicit disposable test DB confirmation required");
  if (process.env.ALLOW_INSECURE_LOCAL_DB !== "true" || process.env.NODE_ENV === "production") {
    throw new Error("Local test database mode required");
  }
  return validateTestUrl(process.env.TEST_DATABASE_URL, TEST_OWNER);
}

export function testRoleUrl(role: "orders_app" | "receiver_app"): string {
  testDatabaseUrl();
  return validateTestUrl(process.env[role === "orders_app" ? "TEST_ORDERS_DATABASE_URL" : "TEST_RECEIVER_DATABASE_URL"], role);
}

/** Check live database identity and the marker before migration or destructive fixture reset. */
export async function assertDisposableDatabase(db: { query: (sql: string) => Promise<{ rows: Array<{ db?: string; username?: string; marker?: string }> }> }, role = TEST_OWNER): Promise<void> {
  const result = await db.query("SELECT current_database() AS db, current_user AS username, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()");
  const row = result.rows[0];
  if (row?.db !== TEST_DB_NAME || row.username !== role || row.marker !== TEST_DB_MARKER) {
    throw new Error("Refusing database without disposable-test identity and marker");
  }
}
