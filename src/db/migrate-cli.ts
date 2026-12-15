/**
 * Applies pending migrations from ./drizzle. Railway runs this before each deploy
 * (see railway.json), so a failed migration stops the deploy.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { assertAllMigrationsApplied } from "./check-migrations.js";
import { migrationsFolder } from "./paths.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  // #465 G10: convert memory_entry/page/message refs to 8-char hex before migration 0059
  // adds the check constraint. plan and goal kinds are left as-is (the migrate.ts code needs them).
  const { rows: tables } = await pool.query("SELECT 1 FROM pg_tables WHERE tablename = 'schedule_pointers'");
  if (tables.length > 0) {
    const { rowCount } = await pool.query(`
      UPDATE schedule_pointers
        SET ref = lower(left(regexp_replace(ref, '^[emp]:', ''), 8))
        WHERE kind IN ('memory_entry', 'memory_page', 'message')
          AND ref !~ '^[0-9a-f]{8}$'
    `);
    if (rowCount && rowCount > 0) console.log(`G10: converted ${rowCount} pointer refs to 8-char hex`);
  }
  await migrate(drizzle({ client: pool }), { migrationsFolder });
  await assertAllMigrationsApplied((text) => pool.query(text));
  console.log(`Migrations applied from ${migrationsFolder}`);
} catch (err) {
  console.error("Migration failed:", err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
