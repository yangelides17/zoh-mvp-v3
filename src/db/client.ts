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
      // #465 G10: convert existing pointer refs to 8-char hex before the check constraint lands.
      // Also handles checkpoint restores that may insert full UUIDs.
      await pool.query(`UPDATE schedule_pointers SET ref = lower(left(regexp_replace(ref, '^[emp]:', ''), 8)) WHERE ref !~ '^[0-9a-f]{8}$'`).catch(() => { /* table may not exist yet */ });
      await migrate(drizzle({ client: pool }), { migrationsFolder });
      await assertAllMigrationsApplied((text) => pool.query(text));
    },
  };
}
