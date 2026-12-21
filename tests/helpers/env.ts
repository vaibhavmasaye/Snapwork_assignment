import { existsSync } from "node:fs";

/** Loads TEST_DATABASE_URL from .env.test. Tests never use the production branch. */
export function testDatabaseUrl(): string {
  if (!process.env.TEST_DATABASE_URL && existsSync(".env.test")) {
    process.loadEnvFile(".env.test");
  }
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error("TEST_DATABASE_URL is not set. Create .env.test pointing at a disposable database branch.");
  }
  return url;
}

/** Login URLs for the service roles on the test branch (see scripts/enable-role-login.ts). */
export function testRoleUrl(role: "orders_app" | "receiver_app"): string {
  testDatabaseUrl();
  const name = role === "orders_app" ? "TEST_ORDERS_DATABASE_URL" : "TEST_RECEIVER_DATABASE_URL";
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set. Run: npx tsx scripts/enable-role-login.ts test .env.test --prefix TEST_`);
  return url;
}
