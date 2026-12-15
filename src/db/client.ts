import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import { assertAllMigrationsApplied } from "./check-migrations.js";
import { migrationsFolder } from "./paths.js";
import * as schema from "./schema.js";

/** Works with both node-postgres (production) and PGlite (tests). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface DbHandle {
  db: Db;
  /** The underlying connection pool (for advisory locks and other session-pinned operations). */
  pool: pg.Pool;
  close(): Promise<void>;
  /** Applies pending migrations (idempotent). Runs at startup so the schema always matches the code. */
  migrate(): Promise<void>;
}

export function createDb(databaseUrl: string): DbHandle {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  const db = drizzle({ client: pool, schema });
  return {
    db,
    pool,
    close: () => pool.end(),
    migrate: async () => {
      // #465 G10: convert memory_entry/page/message refs to 8-char hex before migration 0059
      // adds the check constraint. Runs only when the constraint doesn't exist yet.
      await pool.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'schedule_pointers_ref_format') THEN
            UPDATE schedule_pointers
              SET ref = lower(left(regexp_replace(ref, '^[emp]:', ''), 8))
              WHERE kind IN ('memory_entry', 'memory_page', 'message')
                AND ref !~ '^[0-9a-f]{8}$';
          END IF;
        END $$;
      `).catch(() => { /* table may not exist yet on fresh DB */ });
      await migrate(drizzle({ client: pool }), { migrationsFolder });
      await assertAllMigrationsApplied((text) => pool.query(text));
    },
  };
}
