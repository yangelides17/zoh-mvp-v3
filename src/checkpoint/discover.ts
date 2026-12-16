/**
 * #345 hotfix: discover tester-owned tables and rows from information_schema,
 * then verify coverage against #345's registry.
 *
 * Three strategies:
 *   a) Tables with a `tester_id` column → rows WHERE tester_id = $id
 *   b) Phone-keyed tables (hardcoded: messages.contact_number) → rows WHERE contact_number = $phone
 *   c) Child tables via FK to (a) or (b) → rows WHERE fk_col IN (parent IDs)
 *
 * Coverage check: every table in #345's registry that exists in the DB must be exported.
 * Any column whose name looks like a phone or storage key that isn't in the known lists fails.
 */

import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

// ---- Registry lists from origin/dev:src/checkpoint/registry.ts ----
// Not re-typed: extracted by reading the registry during development.

/** Tables #345 expects with a tester_id column. */
const REGISTRY_TESTER_ID_TABLES: Record<string, string> = {
  testers: "id",
  plan_inputs: "tester_id",
  tester_goals: "tester_id",
  plans: "tester_id",
  maintenance_checkins: "tester_id",
  suggestions: "tester_id",
  console_messages: "tester_id",
  coaching_guidance: "tester_id",
  coaching_changes: "tester_id",
  flags: "tester_id",
  pauses: "tester_id",
  step_days: "tester_id",
  takeaways: "tester_id",
  nudges: "tester_id",
  memory_forgotten: "tester_id",
  memory_pages: "tester_id",
  memory_entries: "tester_id",
  memory_daily: "tester_id",
  memory_forget_topics: "tester_id",
  memory_changes: "tester_id",
  jumps: "tester_id",
  schedule_entries: "tester_id",
  rules: "tester_id",
  schedule_needs: "tester_id",
  planner_briefs: "tester_id",
  planner_runs: "tester_id",
  person_notes: "tester_id",
  person_note_runs: "tester_id",
  onboarding_calls: "tester_id",
  step_designs: "tester_id",
};

/** Tables #345 expects with a phone column instead of tester_id. */
const REGISTRY_PHONE_TABLES: Record<string, string> = {
  messages: "contact_number",
};

/** Child tables #345 reaches through FK joins. */
const REGISTRY_CHILD_TABLES: Record<string, { parentColumn: string; parentTable: string }> = {
  memory_entry_people: { parentColumn: "entry_id", parentTable: "memory_entries" },
  memory_links: { parentColumn: "from_page_id", parentTable: "memory_pages" },
  schedule_pointers: { parentColumn: "entry_id", parentTable: "schedule_entries" },
  schedule_links: { parentColumn: "entry_id", parentTable: "schedule_entries" },
  schedule_events: { parentColumn: "entry_id", parentTable: "schedule_entries" },
};

/** Known phone columns from #345's PHONE_COLUMNS. */
const KNOWN_PHONE_COLUMNS: Set<string> = new Set([
  "testers.phone",
  "messages.contact_number",
]);

/** Known storage-key columns from #345's STORAGE_KEY_COLUMNS. */
const KNOWN_STORAGE_KEY_COLUMNS: Set<string> = new Set([
  "messages.media_key",
  "console_messages.media_key",
  "onboarding_calls.recording_key",
  "onboarding_calls.rec2_key",
]);

/** Columns ending in _key that are NOT storage keys. */
const NON_STORAGE_KEY_COLUMNS: Set<string> = new Set([
  "console_messages.event_key",
  "memory_entry_accountability.order_key", // #420: fractional order key for milestone sorting, not a storage key
  "silence_needs.attempted_for_key", // #465 F17: the silence key the attempts were counted for, not a storage key
]);

/** Columns that look like phone columns but aren't the tester's phone. */
const NON_PHONE_COLUMNS: Set<string> = new Set([
  "messages.line_number",
]);

// ---- Discovery types ----

export interface DiscoveredTable {
  tableName: string;
  kind: "tester_id" | "phone_keyed" | "child";
  /** Column used to filter rows. */
  filterColumn: string;
  /** For child tables: the parent table whose IDs we use as filter values. */
  parentTable?: string;
}

export interface DiscoveryResult {
  tables: DiscoveredTable[];
  /** Tables that only exist in the registry but not in the DB (skipped, e.g. not yet migrated). */
  skipped: string[];
}

// ---- Discovery ----

/** Discover all tester-owned tables from information_schema. */
export async function discoverTables(db: Db): Promise<DiscoveryResult> {
  const tables: DiscoveredTable[] = [];
  const skipped: string[] = [];

  // a) Tables with tester_id column
  const testerIdResult = await db.execute(sql`
    SELECT table_name FROM information_schema.columns
    WHERE column_name = 'tester_id' AND table_schema = 'public'
  `) as { rows: { table_name: string }[] };
  const testerIdTableNames = new Set(testerIdResult.rows.map((r) => r.table_name));

  // Always include testers itself (filtered by id, not tester_id)
  const testersExists = await db.execute(sql`
    SELECT 1 FROM information_schema.tables
    WHERE table_name = 'testers' AND table_schema = 'public'
  `) as { rows: unknown[] };
  if (testersExists.rows.length > 0) {
    tables.push({ tableName: "testers", kind: "tester_id", filterColumn: "id" });
  }

  for (const name of testerIdTableNames) {
    tables.push({ tableName: name, kind: "tester_id", filterColumn: "tester_id" });
  }

  // b) Phone-keyed tables (hardcoded)
  const allTables = new Set([...testerIdTableNames, "testers"]);
  for (const [table, col] of Object.entries(REGISTRY_PHONE_TABLES)) {
    // Verify the table exists
    const exists = await db.execute(sql`
      SELECT 1 FROM information_schema.columns
      WHERE table_name = ${table} AND column_name = ${col} AND table_schema = 'public'
    `) as { rows: unknown[] };
    if (exists.rows.length > 0) {
      tables.push({ tableName: table, kind: "phone_keyed", filterColumn: col });
      allTables.add(table);
    }
  }

  // c) Child tables via FK
  const fkResult = await db.execute(sql`
    SELECT
      tc.table_name,
      kcu.column_name,
      ccu.table_name AS referenced_table
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
    JOIN information_schema.constraint_column_usage ccu
      ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND tc.table_schema = 'public'
  `) as { rows: { table_name: string; column_name: string; referenced_table: string }[] };

  // Find tables not already in tester_id or phone-keyed, that FK to a tester-owned table
  const childCandidates = new Map<string, { parentColumn: string; parentTable: string }>();
  for (const row of fkResult.rows) {
    if (allTables.has(row.table_name)) continue; // already discovered
    if (allTables.has(row.referenced_table)) {
      childCandidates.set(row.table_name, {
        parentColumn: row.column_name,
        parentTable: row.referenced_table,
      });
    }
  }

  for (const [table, info] of childCandidates) {
    tables.push({
      tableName: table,
      kind: "child",
      filterColumn: info.parentColumn,
      parentTable: info.parentTable,
    });
    allTables.add(table);
  }

  // Registry coverage: every table in the registry that exists in the DB must be discovered
  const dbTableResult = await db.execute(sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
  `) as { rows: { table_name: string }[] };
  const dbTableNames = new Set(dbTableResult.rows.map((r) => r.table_name));

  const allRegistry = {
    ...REGISTRY_TESTER_ID_TABLES,
    ...REGISTRY_PHONE_TABLES,
    ...Object.fromEntries(Object.keys(REGISTRY_CHILD_TABLES).map((k) => [k, "child"])),
  };

  for (const regTable of Object.keys(allRegistry)) {
    if (!dbTableNames.has(regTable)) {
      skipped.push(regTable);
      continue;
    }
    if (!allTables.has(regTable)) {
      throw new Error(
        `Coverage gap: table "${regTable}" is in #345's registry and exists in the database, but was not discovered by information_schema. ` +
        `This means the export would miss data. Add it to the discovery logic.`,
      );
    }
  }

  return { tables, skipped };
}

// ---- Coverage check for phone and storage-key columns ----

/** Fail if any column looks like a phone or storage key but isn't in the known lists. */
export async function checkColumnCoverage(db: Db, discoveredTables: Set<string>): Promise<void> {
  const tableList = [...discoveredTables];
  const colResult = await db.execute(sql`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN (${sql.join(tableList.map((t) => sql`${t}`), sql`, `)})
  `) as { rows: { table_name: string; column_name: string }[] };

  const problems: string[] = [];
  for (const row of colResult.rows) {
    const qualified = `${row.table_name}.${row.column_name}`;

    // Phone-like: contains "phone" or equals "contact_number"
    if (
      (row.column_name.includes("phone") || row.column_name === "contact_number") &&
      !KNOWN_PHONE_COLUMNS.has(qualified) &&
      !NON_PHONE_COLUMNS.has(qualified)
    ) {
      problems.push(`Unknown phone-like column: ${qualified}`);
    }

    // Storage-key-like: ends with _key (but not event_key etc.)
    if (
      row.column_name.endsWith("_key") &&
      !KNOWN_STORAGE_KEY_COLUMNS.has(qualified) &&
      !NON_STORAGE_KEY_COLUMNS.has(qualified)
    ) {
      problems.push(`Unknown storage-key-like column: ${qualified}`);
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Column coverage check failed — these columns look like phone numbers or storage keys ` +
      `but aren't in the known lists. Add them to the registry or to the exclusion list:\n` +
      problems.map((p) => `  • ${p}`).join("\n"),
    );
  }
}

export { KNOWN_STORAGE_KEY_COLUMNS };
