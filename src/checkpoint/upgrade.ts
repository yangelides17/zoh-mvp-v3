/**
 * #345: Version upgrade for checkpoint bundles.
 *
 * When a bundle was taken at an older migration, its data needs to be upgraded:
 * 1. Load into a temporary PGlite at the bundle's migration version
 * 2. Run the remaining migrations forward
 * 3. Read the upgraded rows back out
 *
 * Data migrations like 0040 (scrub stale memory changes) and 0042 (cancel pre-dispatcher
 * entries) apply to the data exactly as they would in production. Note: data migrations
 * that use "now" run at import time, not at the checkpoint's moment — documented in
 * reference.md.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Bundle } from "./bundle.js";
import { INSERT_ORDER, STORAGE_KEY_COLUMNS, PHONE_COLUMNS } from "./registry.js";

/** Columns that are text[] (Postgres arrays), not jsonb. Must match bundle.ts. */
const TEXT_ARRAY_COLUMNS = new Set([
  "memory_pages.other_names",
  "memory_daily.source_message_ids",
]);

interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
}

/**
 * Upgrades a bundle's data from its migration version to the current version.
 * Returns the bundle with upgraded table data.
 *
 * Uses PGlite in-process: no external database needed.
 */
export async function upgradeBundle(bundle: Bundle, migrationsFolder: string): Promise<Bundle> {
  // Read the journal to find which migrations to apply
  const journalPath = join(migrationsFolder, "meta", "_journal.json");
  const journal: { entries: JournalEntry[] } = JSON.parse(readFileSync(journalPath, "utf-8"));

  const currentIdx = journal.entries[journal.entries.length - 1]!.idx;
  if (bundle.migrationIdx >= currentIdx) {
    // Already at the current version
    return bundle;
  }

  // Dynamic import PGlite (it's a dev/test dependency)
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();

  try {
    // 1. Apply migrations up to the bundle's version
    const migrationsUpTo = journal.entries.filter((e) => e.idx <= bundle.migrationIdx);
    for (const entry of migrationsUpTo) {
      const sqlFile = join(migrationsFolder, `${entry.tag}.sql`);
      const sqlText = readFileSync(sqlFile, "utf-8");
      // Split on statement breakpoints and execute each
      const statements = sqlText.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
      for (const stmt of statements) {
        await pg.exec(stmt);
      }
    }

    // 2. Shared tables (goals, rule_defaults) are seeded at app startup, not by migrations,
    // so they're empty here. Disable FK checks for the data insert — this PGlite is temporary
    // and only used to run data migrations forward; referential integrity is enforced at import.
    await pg.exec("SET session_replication_role = 'replica'");

    // 2b. Discover jsonb columns so we can JSON.stringify scalar JSONB values (e.g. "step_days")
    const jsonbResult = await pg.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type = 'jsonb'`,
    );
    const jsonbColumns = new Set(
      (jsonbResult.rows as { table_name: string; column_name: string }[]).map((r) => `${r.table_name}.${r.column_name}`),
    );

    // 3. Insert the bundle's data (snake_case column names)
    for (const tableName of INSERT_ORDER) {
      const rows = bundle.tables[tableName];
      if (!rows || rows.length === 0) continue;

      for (const row of rows) {
        const snakeRow = toSnakeCase(row);
        const columns = Object.keys(snakeRow);
        const placeholders = columns.map((_, i) => `$${i + 1}`);
        const values = columns.map((c) => {
          const v = snakeRow[c];
          if (v === null || v === undefined) return v;
          // text[] columns: convert JS array to Postgres array literal
          if (Array.isArray(v) && TEXT_ARRAY_COLUMNS.has(`${tableName}.${c}`)) {
            if (v.length === 0) return "{}";
            return `{${v.map((s: string) => `"${String(s).replace(/"/g, '\\"')}"`).join(",")}}`;
          }
          // JSONB columns: always stringify (handles objects, arrays, and scalar strings like "step_days")
          if (jsonbColumns.has(`${tableName}.${c}`)) {
            return JSON.stringify(v);
          }
          if (typeof v === "object" && !(v instanceof Date)) {
            return JSON.stringify(v);
          }
          return v;
        });

        try {
          await pg.query(
            `INSERT INTO "${tableName}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${placeholders.join(", ")})`,
            values as unknown[],
          );
        } catch (err) {
          // Some rows may fail on FK constraints if shared tables changed — log and continue
          console.warn(`  Upgrade: skipped row in ${tableName}: ${(err as Error).message?.slice(0, 100)}`);
        }
      }
    }

    // Re-enable FK checks before running migrations (they may need constraints)
    await pg.exec("SET session_replication_role = 'origin'");

    // 4. Apply remaining migrations (the upgrade)
    const remaining = journal.entries.filter((e) => e.idx > bundle.migrationIdx);
    for (const entry of remaining) {
      const sqlFile = join(migrationsFolder, `${entry.tag}.sql`);
      try {
        const sqlText = readFileSync(sqlFile, "utf-8");
        const statements = sqlText.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
        for (const stmt of statements) {
          await pg.exec(stmt);
        }
      } catch (err) {
        console.warn(`  Upgrade: migration ${entry.tag} had issues: ${(err as Error).message?.slice(0, 100)}`);
      }
    }

    // 5. Read the upgraded data back
    const upgraded: Record<string, Record<string, unknown>[]> = {};
    for (const tableName of INSERT_ORDER) {
      if (!bundle.tables[tableName]) continue;
      const result = await pg.query(`SELECT * FROM "${tableName}" WHERE TRUE`);
      // PGlite returns rows with snake_case keys; convert to camelCase to match bundle format
      upgraded[tableName] = (result.rows as Record<string, unknown>[]).map(toCamelCase);
    }

    return {
      ...bundle,
      migrationIdx: currentIdx,
      tables: upgraded,
    };
  } finally {
    await pg.close();
  }
}

function toSnakeCase(row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    result[key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = value;
  }
  return result;
}

function toCamelCase(row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    result[key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  return result;
}
