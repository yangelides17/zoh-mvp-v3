import { readFileSync } from "node:fs";
import { join } from "node:path";
import { migrationsFolder } from "./paths.js";

interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
}

/**
 * After migrate(), verifies every migration in the journal was applied.
 * Drizzle silently skips migrations whose `when` is earlier than the last applied,
 * so a misordered timestamp causes a silent gap. This makes those gaps fatal.
 */
export async function assertAllMigrationsApplied(
  query: (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>,
): Promise<void> {
  const journal: { entries: JournalEntry[] } = JSON.parse(
    readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf-8"),
  );

  const result = await query('SELECT created_at FROM "drizzle"."__drizzle_migrations"');
  const applied = new Set(result.rows.map((r) => Number(r.created_at)));

  const missing = journal.entries.filter((e) => !applied.has(e.when));
  if (missing.length > 0) {
    const names = missing.map((e) => `  ${e.tag} (idx ${e.idx}, when ${e.when})`).join("\n");
    throw new Error(
      `${missing.length} migration(s) in the journal were not applied (likely skipped due to out-of-order timestamps):\n${names}`,
    );
  }
}
