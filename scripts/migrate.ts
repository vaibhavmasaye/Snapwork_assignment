/**
 * ====================================================================================================
 * SCRIPT — `npm run db:migrate`. Runs packages/db/migrate.ts using the direct (non-pooled) Neon URL.
 * ====================================================================================================
 */
import { migrate } from "../packages/db/migrate.js";

// Migrations use the direct (non-pooled) connection, as Neon recommends.
const url = process.env.DATABASE_URL_UNPOOLED;
if (!url) {
  console.error("DATABASE_URL_UNPOOLED is not set (run `neon env pull` or check .env.local).");
  process.exit(1);
}
const applied = await migrate(url);
console.log(applied.length ? `Applied: ${applied.join(", ")}` : "No pending migrations.");
