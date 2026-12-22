/** Runtime services require their own role URL; never silently use migration-owner credentials. */
export function serviceDatabaseUrl(env: NodeJS.ProcessEnv, name: "ORDERS_DATABASE_URL" | "RECEIVER_DATABASE_URL", _service: string): string {
  const value = env[name];
  if (!value) throw new Error(`Invalid configuration: ${name}`);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`Invalid configuration: ${name}`); }
  const role = name === "ORDERS_DATABASE_URL" ? "orders_app" : "receiver_app";
  if (url.username !== role || url.searchParams.has("user")) throw new Error(`Invalid configuration: ${name} must use ${role}`);
  return value;
}

