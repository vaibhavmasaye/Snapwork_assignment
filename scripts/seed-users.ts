/**
 * ====================================================================================================
 * SCRIPT — `npm run db:seed`. Creates/updates demo users A and B from .env.app (no sign-up endpoint exists),
 * then revokes their old sessions because the password may have changed.
 * ====================================================================================================
 */
import { hashPassword, normalizeEmail } from "../apps/orders/users.js";
import { createPool } from "../packages/db/pool.js";

/**
 * Creates or updates the synthetic demo users from DEMO_USER_*_EMAIL / DEMO_USER_*_PASSWORD.
 * Credentials live only in the untracked .env.app and are never printed.
 */
const users = ["A", "B"].map((id) => ({
  id,
  email: process.env[`DEMO_USER_${id}_EMAIL`],
  password: process.env[`DEMO_USER_${id}_PASSWORD`],
}));
const missing = users.filter((u) => !u.email || !u.password).map((u) => `DEMO_USER_${u.id}_*`);
if (missing.length) {
  console.error(`Missing demo user settings: ${missing.join(", ")}`);
  process.exit(1);
}

const pool = createPool(process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? "");
try {
  for (const u of users) {
    await pool.query(
      `INSERT INTO sender.users (email, password_hash) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
      [normalizeEmail(u.email!), await hashPassword(u.password!)],
    );
  }
  // Changing credentials revokes existing sessions (see security design).
  await pool.query(
    "UPDATE sender.sessions SET revoked_at = now() WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM sender.users WHERE email = ANY($1))",
    [users.map((u) => normalizeEmail(u.email!))],
  );
  console.log(`Seeded ${users.length} demo users.`);
} finally {
  await pool.end();
}
