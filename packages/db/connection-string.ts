/** Require verified TLS for remote PostgreSQL; only explicit local demo/test connections may disable it. */
export function withVerifiedTls(connectionString: string, env: NodeJS.ProcessEnv = process.env): string {
  let url: URL;
  try { url = new URL(connectionString); } catch { throw new Error("Invalid database URL"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username) {
    throw new Error("Invalid database URL");
  }
  // Do not permit query parameters to override authority or TLS configuration.
  const forbidden = new Set(["host", "port", "user", "password", "dbname", "database", "ssl", "uselibpqcompat", "sslrootcert", "sslcert", "sslkey"]);
  for (const name of url.searchParams.keys()) {
    if (forbidden.has(name.toLowerCase())) throw new Error("Unsupported database URL option");
  }
  const modes = url.searchParams.getAll("sslmode");
  if (modes.length > 1) throw new Error("Duplicate sslmode");
  const mode = modes[0];
  if (mode === "disable") {
    const loopback = ["127.0.0.1", "[::1]"].includes(url.hostname);
    if (!loopback || env.ALLOW_INSECURE_LOCAL_DB !== "true" || env.NODE_ENV === "production") {
      throw new Error("Database TLS required");
    }
    return url.toString();
  }
  if (mode && !["allow", "prefer", "require", "verify-ca", "verify-full"].includes(mode)) {
    throw new Error("Unsupported sslmode");
  }
  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}
