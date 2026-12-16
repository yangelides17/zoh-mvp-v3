/**
 * #345: Schema-driven registries for checkpoint export/import.
 *
 * Every tester-owned table, FK, soft pointer, phone column, storage-key column and
 * JSON-with-IDs column is declared here. The coverage test (`test/checkpoint-coverage.test.ts`)
 * introspects the Drizzle schema and fails if any uuid/id column, JSON column, phone column
 * or storage-key column isn't accounted for.
 */

import * as schema from "../db/schema.js";

// ---- Tester-owned tables ----

/**
 * Tables with a direct `tester_id` column. Export reads all rows for the tester.
 * The key is the Drizzle table object; the value is the column name holding the tester_id.
 */
export const TESTER_ID_TABLES = new Map<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle table types are complex
  any,
  { tableName: string; testerIdColumn: string }
>([
  [schema.testers, { tableName: "testers", testerIdColumn: "id" }],
  [schema.planInputs, { tableName: "plan_inputs", testerIdColumn: "tester_id" }],
  [schema.testerGoals, { tableName: "tester_goals", testerIdColumn: "tester_id" }],
  [schema.plans, { tableName: "plans", testerIdColumn: "tester_id" }],
  [schema.maintenanceCheckins, { tableName: "maintenance_checkins", testerIdColumn: "tester_id" }],
  [schema.suggestions, { tableName: "suggestions", testerIdColumn: "tester_id" }],
  [schema.consoleMessages, { tableName: "console_messages", testerIdColumn: "tester_id" }],
  [schema.coachingGuidance, { tableName: "coaching_guidance", testerIdColumn: "tester_id" }],
  [schema.coachingChanges, { tableName: "coaching_changes", testerIdColumn: "tester_id" }],
  [schema.flags, { tableName: "flags", testerIdColumn: "tester_id" }],
  [schema.pauses, { tableName: "pauses", testerIdColumn: "tester_id" }],
  [schema.stepDays, { tableName: "step_days", testerIdColumn: "tester_id" }],
  [schema.takeaways, { tableName: "takeaways", testerIdColumn: "tester_id" }],
  [schema.nudges, { tableName: "nudges", testerIdColumn: "tester_id" }],
  [schema.memoryForgotten, { tableName: "memory_forgotten", testerIdColumn: "tester_id" }],
  [schema.memoryPages, { tableName: "memory_pages", testerIdColumn: "tester_id" }],
  [schema.memoryEntries, { tableName: "memory_entries", testerIdColumn: "tester_id" }],
  [schema.memoryDaily, { tableName: "memory_daily", testerIdColumn: "tester_id" }],
  [schema.memoryForgetTopics, { tableName: "memory_forget_topics", testerIdColumn: "tester_id" }],
  [schema.memoryChanges, { tableName: "memory_changes", testerIdColumn: "tester_id" }],
  [schema.jumps, { tableName: "jumps", testerIdColumn: "tester_id" }],
  [schema.scheduleEntries, { tableName: "schedule_entries", testerIdColumn: "tester_id" }],
  [schema.rules, { tableName: "rules", testerIdColumn: "tester_id" }],
  [schema.scheduleNeeds, { tableName: "schedule_needs", testerIdColumn: "tester_id" }],
  [schema.plannerBriefs, { tableName: "planner_briefs", testerIdColumn: "tester_id" }],
  [schema.plannerRuns, { tableName: "planner_runs", testerIdColumn: "tester_id" }],
  [schema.personNotes, { tableName: "person_notes", testerIdColumn: "tester_id" }],
  [schema.personNoteRuns, { tableName: "person_note_runs", testerIdColumn: "tester_id" }],
  [schema.onboardingCalls, { tableName: "onboarding_calls", testerIdColumn: "tester_id" }],
  [schema.stepDesigns, { tableName: "step_designs", testerIdColumn: "tester_id" }],
  [schema.memoryEntrySources, { tableName: "memory_entry_sources", testerIdColumn: "tester_id" }],
  [schema.memoryEntryAccountability, { tableName: "memory_entry_accountability", testerIdColumn: "tester_id" }],
  [schema.files, { tableName: "files", testerIdColumn: "tester_id" }],
  [schema.fileChunks, { tableName: "file_chunks", testerIdColumn: "tester_id" }],
  [schema.rhythmNeeds, { tableName: "rhythm_needs", testerIdColumn: "tester_id" }],
  [schema.silenceNeeds, { tableName: "silence_needs", testerIdColumn: "tester_id" }],
  [schema.goalProposals, { tableName: "goal_proposals", testerIdColumn: "tester_id" }],
]);

/**
 * Tables found through FK chains, not by tester_id. Export reads them by joining through
 * the parent table. Import inserts them after the parent.
 */
export const CHILD_TABLES = new Map<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  any,
  { tableName: string; parentColumn: string; parentTable: string }
>([
  [schema.memoryEntryPeople, { tableName: "memory_entry_people", parentColumn: "entry_id", parentTable: "memory_entries" }],
  [schema.memoryLinks, { tableName: "memory_links", parentColumn: "from_page_id", parentTable: "memory_pages" }],
  [schema.schedulePointers, { tableName: "schedule_pointers", parentColumn: "entry_id", parentTable: "schedule_entries" }],
  [schema.scheduleLinks, { tableName: "schedule_links", parentColumn: "entry_id", parentTable: "schedule_entries" }],
  [schema.scheduleEvents, { tableName: "schedule_events", parentColumn: "entry_id", parentTable: "schedule_entries" }],
]);

/**
 * Tables keyed by the tester's phone number, not by tester_id.
 * The phone registry drives both row discovery (which rows to copy) and rewriting.
 */
export const PHONE_KEYED_TABLES = new Map<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  any,
  { tableName: string; phoneColumn: string }
>([
  [schema.messages, { tableName: "messages", phoneColumn: "contact_number" }],
]);

/** Shared/reference tables: never copied, references matched by key on the target. */
export const SHARED_TABLES = new Set(["goals", "rule_defaults"]);

/** Never copied into a bundle: the checkpoints table itself, the app's own blocked list (#432) and its blasts (#435). */
export const META_TABLES = new Set(["checkpoints", "blocked_numbers", "blasts"]);

// ---- Phone columns ----

/** Every column that can hold the tester's phone number. Rewritten on load. */
export const PHONE_COLUMNS: { table: string; column: string }[] = [
  { table: "testers", column: "phone" },
  { table: "messages", column: "contact_number" },
];

// ---- Storage-key columns ----

/** Every column that holds a bucket storage key. Files are copied and keys rewritten on load. */
export const STORAGE_KEY_COLUMNS: { table: string; column: string }[] = [
  { table: "messages", column: "media_key" },
  { table: "console_messages", column: "media_key" },
  { table: "onboarding_calls", column: "recording_key" },
  { table: "onboarding_calls", column: "rec2_key" },
];

// ---- Soft pointer columns (non-FK uuid references) ----

/**
 * UUID columns that reference other rows but aren't declared as FKs.
 * Each gets an ID rewrite rule during import.
 */
export const SOFT_POINTER_COLUMNS: { table: string; column: string; referencesTable: string }[] = [
  // schedule_events.rule_id → rules.id (no FK declared)
  { table: "schedule_events", column: "rule_id", referencesTable: "rules" },
  // schedule_needs.rule_id is a declared FK, but schedule_entries.rule_id is not
  { table: "schedule_entries", column: "rule_id", referencesTable: "rules" },
  // step_designs.message_id — no .references() declared
  { table: "step_designs", column: "message_id", referencesTable: "messages" },
];

// ---- JSON columns with IDs ----

/**
 * JSON columns that contain IDs needing rewrite, with a function to do the rewrite.
 * Columns not listed here are marked as "no IDs" in the coverage test.
 */
export interface JsonIdRewriter {
  table: string;
  column: string;
  /** Rewrites IDs inside the JSON value using the old→new map. Returns the updated value. */
  rewrite: (value: unknown, idMap: Map<string, string>) => unknown;
}

/** Text columns containing IDs — handled as soft pointers. "_dynamic" means the target table depends on a kind column. */
export const TEXT_ID_COLUMNS: { table: string; column: string; referencesTable: string }[] = [
  { table: "schedule_pointers", column: "ref", referencesTable: "_dynamic" },
  { table: "memory_entry_sources", column: "ref_id", referencesTable: "_dynamic" },
];

/**
 * JSON columns known NOT to contain IDs (safe to copy as-is).
 * The coverage test requires every jsonb column to be in either JSON_ID_REWRITERS or JSON_NO_IDS.
 */
export const JSON_NO_IDS: { table: string; column: string }[] = [
  { table: "messages", column: "timings" },
  { table: "messages", column: "raw" },
  { table: "testers", column: "extra" }, // doesn't exist yet, placeholder removed below
  { table: "plan_inputs", column: "extra_notes" },
  { table: "plans", column: "days" },
  { table: "suggestions", column: "plan_changes" },
  { table: "console_messages", column: "draft_input" },
  // #435: a blast is never copied into a bundle (META_TABLES); its files and names hold no ids.
  { table: "blasts", column: "files" },
  { table: "blasts", column: "not_queued" },
  { table: "onboarding_calls", column: "suggested" },
  { table: "onboarding_calls", column: "box" },
  { table: "onboarding_calls", column: "touched" },
  // planner_briefs.refs contains ref prefixes (p:1a2b3c4d) not full IDs; safe because
  // importBundle uses refPreservingId which keeps the first 8 chars of every UUID.
  { table: "planner_briefs", column: "refs" },
  { table: "planner_runs", column: "rejected" },
  { table: "step_designs", column: "result" },
  { table: "rule_defaults", column: "days" },
  { table: "rule_defaults", column: "window" },
  { table: "rules", column: "days" },
  { table: "rules", column: "window" },
  { table: "memory_pages", column: "other_names" }, // text[] stored as array, but declared via sql
  { table: "memory_daily", column: "source_message_ids" }, // text[] of message IDs — but these are for search, not FK
  { table: "memory_daily", column: "metadata" }, // #421: atom records with ref prefixes, not full IDs
  { table: "goals", column: "plan_questions" },
  { table: "schedule_needs", column: "declined" }, // text, not jsonb, but in case
  // #442: goal_proposals.refs contains ref prefixes (m:abc12345), not full IDs
  { table: "goal_proposals", column: "refs" },
  // #465 F27: atoms the writer didn't file, stored as disposition records with no IDs.
  { table: "person_note_runs", column: "unfiled_atoms" },
];

/**
 * JSON columns that DO contain IDs. Each has a rewriter function.
 * memory_daily.source_message_ids is a text[] of message IDs used only for forget-search;
 * we rewrite them so a forget after load still works.
 */
export const JSON_ID_REWRITERS: JsonIdRewriter[] = [
  {
    table: "memory_daily",
    column: "source_message_ids",
    rewrite: (value, idMap) => {
      if (!Array.isArray(value)) return value;
      return value.map((id: string) => idMap.get(id) ?? id);
    },
  },
];

// ---- Dynamic pointer: schedule_pointers.ref ----

/**
 * schedule_pointers has a `kind` that determines what `ref` points to.
 * This maps kind → the table whose IDs `ref` contains.
 */
export const SCHEDULE_POINTER_KINDS: Record<string, string> = {
  memory_entry: "memory_entries",
  memory_page: "memory_pages",
  message: "messages",
  plan: "plans",
  goal: "goals", // shared table — ref is a slug, not a UUID; skip rewrite
};

/** #410: memory_entry_sources.ref_id target depends on kind. */
export const MEMORY_SOURCE_POINTER_KINDS: Record<string, string> = {
  file: "files",        // will exist after #411
  step_day: "step_days",
  design_run: "step_designs",
};

// ---- Self-referencing and forward-referencing FKs ----

/**
 * Self-referencing or forward-referencing FK columns that need special handling
 * during import so the referenced row exists when the FK is set.
 *
 * - `defer`: nullable. Inserted as NULL, then set in a second UPDATE pass.
 * - `sort`: has a NOT NULL check constraint. Rows are topologically sorted
 *   so parents/targets are inserted before rows that reference them.
 *
 * Schema-driven: found from the Drizzle schema's .references() declarations.
 */
export const DEFERRED_FK_COLUMNS: { table: string; column: string; strategy: "defer" | "sort" }[] = [
  { table: "messages", column: "in_reply_to", strategy: "defer" },
  // memory_pages.parent_id has a check constraint: non-root pages must have a parent.
  { table: "memory_pages", column: "parent_id", strategy: "sort" },
  { table: "memory_entries", column: "replaces_id", strategy: "defer" },
  // #420: linked_goal_page_id is a self-ref on memory_pages (nullable)
  { table: "memory_pages", column: "linked_goal_page_id", strategy: "defer" },
  // #420: accountability detail table FKs that reference memory_entries (which may be inserted later)
  { table: "memory_entry_accountability", column: "commitment_id", strategy: "defer" },
  { table: "memory_entry_accountability", column: "closed_by_log_id", strategy: "defer" },
  { table: "memory_entry_accountability", column: "rhythm_version_id", strategy: "defer" },
  { table: "memory_entry_accountability", column: "milestone_id", strategy: "defer" },
  { table: "memory_entry_accountability", column: "todo_id", strategy: "defer" },
  { table: "memory_entry_accountability", column: "step_id", strategy: "defer" },
  { table: "memory_entry_accountability", column: "log_milestone_id", strategy: "defer" },
  // #442: rules.scope references memory_entries (may be inserted later)
  { table: "rules", column: "scope", strategy: "defer" },
  // #442: rhythm_needs and silence_needs reference memory_entries
  { table: "rhythm_needs", column: "rhythm_id", strategy: "defer" },
  { table: "rhythm_needs", column: "commitment_id", strategy: "defer" },
  { table: "rhythm_needs", column: "step_id", strategy: "defer" },
  { table: "silence_needs", column: "commitment_id", strategy: "defer" },
  { table: "silence_needs", column: "milestone_id", strategy: "defer" },
  { table: "silence_needs", column: "next_wakeup_entry_id", strategy: "defer" },
];

// ---- Columns explicitly known not to be FK or pointer ----

/**
 * UUID/ID columns that are NOT FKs, NOT soft pointers, and NOT primary keys.
 * They're explicitly marked as safe to skip during ID rewriting.
 * The coverage test requires every uuid column to be: a PK, a declared FK,
 * in SOFT_POINTER_COLUMNS, or in KNOWN_NON_FK_UUID_COLUMNS.
 */
export const KNOWN_NON_FK_UUID_COLUMNS: { table: string; column: string; reason: string }[] = [
  // planner_briefs.run_id is a text column (not uuid), used as a trace ID
  // schedule_entries.created_by_ref is text, not uuid
];

/**
 * The insertion order for tester-owned tables. Parents before children,
 * so FK constraints are satisfied.
 */
/**
 * Insertion order: parents before children, so FK constraints are satisfied.
 * messages is early because memory_entries, nudges, console_messages etc. reference it.
 */
export const INSERT_ORDER: string[] = [
  "testers",
  // Phone-keyed tables — messages must come before anything referencing messages.id
  "messages",
  "onboarding_calls",
  "plans",
  "plan_inputs",
  "tester_goals",
  "suggestions",
  "console_messages",
  "coaching_guidance",
  "coaching_changes",
  "flags",
  "pauses",
  "step_days",
  "maintenance_checkins",
  "takeaways",
  "nudges",
  "memory_forgotten",
  "memory_pages",
  "memory_entries",
  "memory_entry_sources",
  "files",
  "file_chunks",
  "memory_entry_accountability",
  "memory_daily",
  "memory_forget_topics",
  "memory_changes",
  "jumps",
  "rules",
  "schedule_entries",
  "schedule_needs",
  "rhythm_needs",
  "silence_needs",
  "goal_proposals",
  "planner_briefs",
  "planner_runs",
  "person_notes",
  "person_note_runs",
  "step_designs",
  // Child tables (no tester_id, reached via parent FK)
  "memory_entry_people",
  "memory_links",
  "schedule_pointers",
  "schedule_links",
  "schedule_events",
];
