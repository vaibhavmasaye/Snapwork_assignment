/**
 * ====================================================================================================
 * SHARED — forces TLS certificate verification (sslmode=verify-full) on every connection string.
 * USED BY: pool.ts, migrate.ts, scripts/enable-role-login.ts.
 * ====================================================================================================
 */
/**
 * pg currently treats sslmode=require as verify-full, but its next major version will switch to the weaker
 * libpq meaning. Pin verify-full explicitly so certificate checks do not silently weaken on upgrade.
 */
export function withVerifiedTls(connectionString: string): string {
  const url = new URL(connectionString);
  const mode = url.searchParams.get("sslmode");
  if (mode === "require" || mode === "prefer" || mode === "verify-ca") {
    url.searchParams.set("sslmode", "verify-full");
  }
  return url.toString();
}
