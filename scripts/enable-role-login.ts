/**
 * ====================================================================================================
 * SCRIPT — one-time setup per Neon branch: gives the orders_app / receiver_app roles a password and LOGIN,
 * and writes their connection URLs into an untracked env file (never printed).
 * ====================================================================================================
 */
/**
 * Enables login for the least-privilege service roles on one Neon branch and writes their connection URLs
 * into an untracked env file. Passwords are never printed.
 *
 *   npx tsx scripts/enable-role-login.ts <branch> <env-file> [--prefix TEST_] [--pooled]
 *
 * Follows Neon's guidance for SQL-created roles: reset the password with the Neon CLI, then ALTER ROLE ... LOGIN.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import pg from "pg";
import { withVerifiedTls } from "../packages/db/connection-string.js";

const [branch, envFile, ...rest] = process.argv.slice(2);
if (!branch || !envFile) {
  console.error("usage: enable-role-login.ts <branch> <env-file> [--prefix TEST_] [--pooled]");
  process.exit(1);
}
const prefix = rest.includes("--prefix") ? rest[rest.indexOf("--prefix") + 1] ?? "" : "";
const pooled = rest.includes("--pooled");

const neon = (...args: string[]) => execFileSync("neon", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const ownerUrl = neon("connection-string", branch);
const roles = { orders_app: `${prefix}ORDERS_DATABASE_URL`, receiver_app: `${prefix}RECEIVER_DATABASE_URL` } as const;

const owner = new pg.Client({ connectionString: withVerifiedTls(ownerUrl) });
await owner.connect();
const values: Record<string, string> = {};
try {
  for (const [role, variable] of Object.entries(roles)) {
    // Neon only resets the password of a role that has one: set a throwaway random one first.
    const placeholder = randomBytes(24).toString("hex");
    await owner.query(`ALTER ROLE ${role} PASSWORD '${placeholder}'`);
    neon("roles", "reset-password", role, "--branch", branch); // output contains the password: discarded
    await owner.query(`ALTER ROLE ${role} LOGIN`);
    values[variable] = neon("connection-string", branch, "--role-name", role, ...(pooled ? ["--pooled"] : []));
  }
} finally {
  await owner.end();
}

const lines = existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n").filter((l) => l && !Object.values(roles).some((v) => l.startsWith(`${v}=`))) : [];
for (const [k, v] of Object.entries(values)) lines.push(`${k}=${v}`);
writeFileSync(envFile, lines.join("\n") + "\n");
chmodSync(envFile, 0o600);
console.log(`Enabled login for ${Object.keys(roles).join(", ")} on branch ${branch}; wrote ${Object.values(roles).join(", ")} to ${envFile}`);
