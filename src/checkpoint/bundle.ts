/**
 * #345: Bundle export and import — the core checkpoint engine.
 *
 * A bundle is a JSON snapshot of one tester's entire account: every row from every
 * tester-owned table, plus pre-signed download links for their media files.
 * Export and import use the same format for staging saves and production exports.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { MediaStore } from "../media/storage.js";
import {
  TESTER_ID_TABLES,
  CHILD_TABLES,
  PHONE_KEYED_TABLES,
  STORAGE_KEY_COLUMNS,
  PHONE_COLUMNS,
  SOFT_POINTER_COLUMNS,
  TEXT_ID_COLUMNS,
  JSON_ID_REWRITERS,
  JSON_NO_IDS,
  SCHEDULE_POINTER_KINDS,
  MEMORY_SOURCE_POINTER_KINDS,
  INSERT_ORDER,
  DEFERRED_FK_COLUMNS,
} from "./registry.js";

/**
 * #345: Generate a fresh UUID that preserves the first REF_LENGTH (8) characters of the original.
 * This keeps text refs (p:1a2b3c4d, e:5f6g7h8i, m:...) working after a load, since they're
 * resolved by prefix lookup within one tester's rows. The rest of the UUID is random, so the
 * same checkpoint loaded twice produces different full IDs.
 */
const REF_LENGTH = 8;
function refPreservingId(oldId: string): string {
  const prefix = oldId.replace(/-/g, "").slice(0, REF_LENGTH);
  const fresh = randomUUID();
  // Replace the first 8 hex chars of the fresh UUID with the original's prefix
  const freshHex = fresh.replace(/-/g, "");
  const merged = prefix + freshHex.slice(REF_LENGTH);
  // Re-insert dashes in UUID format: 8-4-4-4-12
  return `${merged.slice(0, 8)}-${merged.slice(8, 12)}-${merged.slice(12, 16)}-${merged.slice(16, 20)}-${merged.slice(20, 32)}`;
}

/** Columns that are text[] (Postgres arrays), not jsonb. */
const TEXT_ARRAY_COLUMNS = new Set([
  "memory_pages.other_names",
  "memory_daily.source_message_ids",
  "memory_entry_accountability.serves_commitments",
  "memory_entry_accountability.verdict_log_ids",
  "rhythm_needs.expected_work_times",
  "rhythm_needs.met_by",
]);

/** All jsonb columns — string values round-tripped through JSON need an explicit ::jsonb cast. */
const JSONB_COLUMNS = new Set([
  ...JSON_NO_IDS.map((j) => `${j.table}.${j.column}`),
  ...JSON_ID_REWRITERS.map((j) => `${j.table}.${j.column}`),
]);

// ---- Bundle format ----

export interface Bundle {
  version: 1;
  /** The migration journal index this bundle was taken at. */
  migrationIdx: number;
  /** When the snapshot was taken (the tester's clock). */
  takenAt: string;
  /** The original tester's phone (E.164). */
  sourcePhone: string;
  /** All tester-owned rows, keyed by table name. */
  tables: Record<string, Record<string, unknown>[]>;
  /** Media files: storage key → { contentType, url (pre-signed) or base64 }. */
  media: Record<string, { contentType: string; url?: string; base64?: string }>;
}

// ---- Export ----

export interface ExportOptions {
  db: Db;
  media: MediaStore;
  testerId: string;
  testerPhone: string;
  migrationIdx: number;
  takenAt: Date;
  /** When true, embed file bytes as base64 instead of pre-signed URLs. */
  embedMedia?: boolean;
}

/**
 * Exports one tester's full account as a bundle.
 * Reads every tester-owned table and all their media files.
 */
export async function exportBundle(opts: ExportOptions): Promise<Bundle> {
  const { db, media, testerId, testerPhone, migrationIdx, takenAt } = opts;
  const tables: Record<string, Record<string, unknown>[]> = {};
  const mediaFiles: Bundle["media"] = {};

  // 1. Read tester-id tables
  for (const [tableObj, { tableName, testerIdColumn }] of TESTER_ID_TABLES) {
    if (tableName === "testers") {
      // The tester row itself: read by id
      const rows = await db.select().from(tableObj).where(eq(tableObj.id, testerId));
      tables[tableName] = rows as Record<string, unknown>[];
    } else {
      const col = tableObj[testerIdColumn.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase())];
      if (!col) {
        // Fallback: raw SQL for camelCase mismatch
        const rows = await db.execute(sql`SELECT * FROM ${sql.identifier(tableName)} WHERE ${sql.identifier(testerIdColumn)} = ${testerId}`);
        tables[tableName] = (rows as { rows: Record<string, unknown>[] }).rows;
        continue;
      }
      const rows = await db.select().from(tableObj).where(eq(col, testerId));
      tables[tableName] = rows as Record<string, unknown>[];
    }
  }

  // 2. Read phone-keyed tables
  for (const [tableObj, { tableName, phoneColumn }] of PHONE_KEYED_TABLES) {
    const col = tableObj[phoneColumn.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase())];
    if (col) {
      // Also exclude forgotten messages
      const rows = await db.select().from(tableObj).where(eq(col, testerPhone));
      tables[tableName] = rows as Record<string, unknown>[];
    } else {
      const rows = await db.execute(sql`SELECT * FROM ${sql.identifier(tableName)} WHERE ${sql.identifier(phoneColumn)} = ${testerPhone}`);
      tables[tableName] = (rows as { rows: Record<string, unknown>[] }).rows;
    }
  }

  // 3. Read child tables (via parent IDs)
  for (const [tableObj, { tableName, parentColumn, parentTable }] of CHILD_TABLES) {
    const parentRows = tables[parentTable] ?? [];
    if (parentRows.length === 0) {
      tables[tableName] = [];
      continue;
    }
    const parentIds = parentRows.map((r) => r.id as string).filter(Boolean);
    if (parentIds.length === 0) {
      tables[tableName] = [];
      continue;
    }
    const camelCol = parentColumn.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
    const col = tableObj[camelCol];
    if (col) {
      const rows = await db.select().from(tableObj).where(inArray(col, parentIds));
      tables[tableName] = rows as Record<string, unknown>[];
    } else {
      const rows = await db.execute(
        sql`SELECT * FROM ${sql.identifier(tableName)} WHERE ${sql.identifier(parentColumn)} IN (${sql.join(parentIds.map((id) => sql`${id}`), sql`, `)})`,
      );
      tables[tableName] = (rows as { rows: Record<string, unknown>[] }).rows;
    }
    // memory_links: also include links where to_page_id is one of our pages
    if (tableName === "memory_links") {
      const toCol = tableObj.toPageId;
      if (toCol) {
        const moreRows = await db.select().from(tableObj).where(inArray(toCol, parentIds));
        const existing = new Set((tables[tableName] as { id: string }[]).map((r) => r.id));
        for (const row of moreRows) {
          if (!existing.has((row as { id: string }).id)) {
            (tables[tableName] as Record<string, unknown>[]).push(row as Record<string, unknown>);
          }
        }
      }
    }
  }

  // 4. Filter out forgotten messages and their markers (the markers' FK points to the excluded messages)
  const forgottenMessageIds = new Set(
    (tables.memory_forgotten ?? []).map((r) => r.messageId ?? r.message_id).filter(Boolean) as string[],
  );
  if (forgottenMessageIds.size > 0) {
    if (tables.messages) tables.messages = tables.messages.filter((m) => !forgottenMessageIds.has((m.id ?? m.id) as string));
    tables.memory_forgotten = [];
  }

  // 5. Null out references to removed IDs across all tables.
  // Currently only forgotten messages are removed; any column referencing one becomes null.
  if (forgottenMessageIds.size > 0) {
    for (const rows of Object.values(tables)) {
      for (const row of rows) {
        for (const [key, val] of Object.entries(row)) {
          if (key === "id" || typeof val !== "string") continue;
          if (forgottenMessageIds.has(val)) row[key] = null;
        }
      }
    }
  }

  // 5. Collect media files
  for (const { table, column } of STORAGE_KEY_COLUMNS) {
    const rows = tables[table] ?? [];
    for (const row of rows) {
      const camelCol = column.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
      const key = (row[camelCol] ?? row[column]) as string | null;
      if (!key || mediaFiles[key]) continue;
      if (opts.embedMedia) {
        const file = await media.get(key);
        if (file) {
          mediaFiles[key] = {
            contentType: file.contentType,
            base64: Buffer.from(file.bytes).toString("base64"),
          };
        }
      } else {
        // Pre-signed URL (1 hour)
        try {
          const url = await media.presign(key, 3600);
          // Try to get content type from the file
          const file = await media.get(key);
          mediaFiles[key] = {
            contentType: file?.contentType ?? "application/octet-stream",
            url,
          };
        } catch {
          // File might not exist — skip it
        }
      }
    }
  }

  return {
    version: 1,
    migrationIdx,
    takenAt: takenAt.toISOString(),
    sourcePhone: testerPhone,
    tables,
    media: mediaFiles,
  };
}

// ---- Import ----

export interface ImportOptions {
  db: Db;
  media: MediaStore;
  bundle: Bundle;
  /** The founder's tester ID whose account will be replaced. */
  targetTesterId: string;
  /** The founder's phone number. */
  targetPhone: string;
  /** The checkpoint name (for media key prefixing). */
  checkpointName: string;
  /** Fetch a URL and return its bytes. For downloading media from pre-signed URLs. */
  fetchUrl?: (url: string) => Promise<Uint8Array>;
}

/**
 * Imports a bundle into the target tester's account.
 *
 * 1. Generates fresh UUIDs for every row
 * 2. Rewrites all FK, soft pointer, and JSON ID references
 * 3. Rewrites phone columns to the target's phone
 * 4. Copies media files to fresh keys
 * 5. Deletes the target's current data
 * 6. Inserts the bundle's data
 */
export async function importBundle(opts: ImportOptions): Promise<void> {
  const { db, media, bundle, targetTesterId, targetPhone, checkpointName } = opts;

  // 1. Build old→new ID map
  const idMap = new Map<string, string>();
  // The source tester's ID maps to the target tester's ID
  const sourceTesterRows = bundle.tables.testers ?? [];
  if (sourceTesterRows.length !== 1) throw new Error(`Bundle must have exactly one tester row, got ${sourceTesterRows.length}`);
  const sourceTesterId = sourceTesterRows[0]!.id as string;
  idMap.set(sourceTesterId, targetTesterId);

  // Generate fresh IDs for every other row.
  // Preserve the first REF_LENGTH (8) characters of the original UUID so that
  // text refs (p:1a2b3c4d, e:5f6g7h8i, m:...) embedded in briefs, entry why fields
  // and other text columns still resolve through prefix lookup within one tester.
  for (const [tableName, rows] of Object.entries(bundle.tables)) {
    if (tableName === "testers") continue; // already mapped
    for (const row of rows) {
      const oldId = row.id as string;
      if (oldId && !idMap.has(oldId)) {
        idMap.set(oldId, refPreservingId(oldId));
      }
    }
  }

  // 2. Build storage key map (old key → new key)
  const keyMap = new Map<string, string>();
  for (const [oldKey, fileInfo] of Object.entries(bundle.media)) {
    const ext = oldKey.includes(".") ? oldKey.slice(oldKey.lastIndexOf(".")) : "";
    const newKey = `checkpoints/${checkpointName}/${randomUUID()}${ext}`;
    keyMap.set(oldKey, newKey);
  }

  // 3. Download/copy media files
  for (const [oldKey, fileInfo] of Object.entries(bundle.media)) {
    const newKey = keyMap.get(oldKey)!;
    let bytes: Uint8Array;
    if (fileInfo.base64) {
      bytes = Buffer.from(fileInfo.base64, "base64");
    } else if (fileInfo.url && opts.fetchUrl) {
      bytes = await opts.fetchUrl(fileInfo.url);
    } else if (fileInfo.url) {
      // Default fetch
      const resp = await fetch(fileInfo.url);
      if (!resp.ok) throw new Error(`Failed to download ${fileInfo.url}: ${resp.status}`);
      bytes = new Uint8Array(await resp.arrayBuffer());
    } else {
      continue; // No data available
    }
    await media.put(newKey, bytes, fileInfo.contentType);
  }

  // 4. Heal old bundles: drop memory_forgotten rows whose messages were excluded,
  // and null out any reference to a removed ID (e.g. messages.in_reply_to → a forgotten message).
  // Build the set of IDs present in the bundle to detect orphaned forgotten markers.
  const bundleMessageIds = new Set((bundle.tables.messages ?? []).map((m) => (m.id ?? m.id) as string));
  if (bundle.tables.memory_forgotten) {
    // Collect IDs of messages that memory_forgotten references but that aren't in the bundle
    const removedIds = new Set<string>();
    bundle.tables.memory_forgotten = bundle.tables.memory_forgotten.filter((r) => {
      const mid = (r.messageId ?? r.message_id) as string | undefined;
      if (mid && !bundleMessageIds.has(mid)) { removedIds.add(mid); return false; }
      return true;
    });
    // Null out references to removed messages in every table (e.g. in_reply_to, source_message_id)
    if (removedIds.size > 0) {
      for (const rows of Object.values(bundle.tables)) {
        for (const row of rows) {
          for (const [key, val] of Object.entries(row)) {
            if (key === "id" || typeof val !== "string") continue;
            if (removedIds.has(val)) row[key] = null;
          }
        }
      }
    }
  }

  // 5. Rewrite all rows
  const rewrittenTables: Record<string, Record<string, unknown>[]> = {};
  for (const [tableName, rows] of Object.entries(bundle.tables)) {
    rewrittenTables[tableName] = rows.map((row) => rewriteRow(tableName, row, idMap, keyMap, targetPhone, bundle.sourcePhone));
  }

  // 5b. Remap references to shared tables (rule_defaults): UUIDs differ between envs,
  // so match by title and null out any that don't exist on the target.
  if (rewrittenTables.rules?.length) {
    const targetDefaults = await db.select().from(schema.ruleDefaults);
    const titleToId = new Map(targetDefaults.map((d) => [d.title, d.id]));
    // Build source default_id → title from the bundle's rules + their original defaults.
    // The bundle doesn't include rule_defaults, so look up each rule's default title from
    // the bundle's rule title (they start as copies of the default's title).
    for (const rule of rewrittenTables.rules) {
      const did = (rule.defaultId ?? rule.default_id) as string | null;
      if (!did) continue;
      // The rule's title matches its default's title (rules are copies of defaults)
      const ruleTitle = (rule.title ?? rule.title) as string;
      const targetId = titleToId.get(ruleTitle);
      const key = "defaultId" in rule ? "defaultId" : "default_id";
      if (targetId) {
        rule[key] = targetId;
      } else {
        // No matching default on target — null it out (onDelete: "set null" semantics)
        rule[key] = null;
      }
    }
  }

  // 6. Delete + insert in one transaction so a failure leaves the account unchanged.
  // Self-referencing FKs need special handling so the referenced row exists at insert time:
  //   "defer": nullable — inserted as NULL, set in a second UPDATE pass.
  //   "sort":  has a NOT NULL constraint — rows are topologically sorted (parents first).
  const deferSet = new Set(
    DEFERRED_FK_COLUMNS.filter((d) => d.strategy === "defer").map((d) => `${d.table}.${d.column}`),
  );
  const sortCols = new Map(
    DEFERRED_FK_COLUMNS.filter((d) => d.strategy === "sort").map((d) => [d.table, d.column]),
  );
  const deferred: { table: string; id: string; column: string; value: string }[] = [];

  await db.transaction(async (tx) => {
    await deleteTargetData(tx, targetTesterId, targetPhone);

    for (const tableName of INSERT_ORDER) {
      let rows = rewrittenTables[tableName];
      if (!rows || rows.length === 0) continue;

      if (tableName === "testers") {
        const testerData = { ...rows[0]! };
        delete testerData.id;
        delete testerData.phone;
        for (const [k, v] of Object.entries(testerData)) {
          if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}[T ]/.test(v)) testerData[k] = new Date(v);
        }
        await tx.update(schema.testers).set(testerData).where(eq(schema.testers.id, targetTesterId));
        continue;
      }

      // Sort strategy: topological sort so parents come before children.
      const sortCol = sortCols.get(tableName);
      if (sortCol) {
        const camelCol = sortCol.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
        rows = topoSort(rows, camelCol);
      }

      for (const row of rows) {
        const snakeRow = toSnakeCase(row);
        const rowId = snakeRow.id as string;
        const columns = Object.keys(snakeRow);
        const values = columns.map((c) => {
          // Defer nullable self-referencing FK columns to a second pass
          if (deferSet.has(`${tableName}.${c}`) && snakeRow[c] != null) {
            deferred.push({ table: tableName, id: rowId, column: c, value: snakeRow[c] as string });
            return sql`${null}`;
          }
          const v = snakeRow[c];
          if (v === null || v === undefined) return sql`${v}`;
          if (Array.isArray(v) && TEXT_ARRAY_COLUMNS.has(`${tableName}.${c}`)) {
            if (v.length === 0) return sql`'{}'::text[]`;
            return sql`${`{${v.map((s: string) => `"${String(s).replace(/"/g, '\\"')}"`).join(",")}}`}::text[]`;
          }
          if (typeof v === "object" && !(v instanceof Date) && !ArrayBuffer.isView(v)) {
            return sql`${JSON.stringify(v)}::jsonb`;
          }
          // A jsonb column that held a string/number/boolean: after JSON round-trip it's
          // a JS primitive, but Postgres still needs the ::jsonb cast.
          if (JSONB_COLUMNS.has(`${tableName}.${c}`)) {
            return sql`${JSON.stringify(v)}::jsonb`;
          }
          if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}[T ]/.test(v)) {
            return sql`${new Date(v)}`;
          }
          return sql`${v}`;
        });
        await tx.execute(
          sql`INSERT INTO ${sql.identifier(tableName)} (${sql.join(columns.map((c) => sql.identifier(c)), sql`, `)}) VALUES (${sql.join(values, sql`, `)})`,
        );
      }
    }

    // Second pass: set the deferred FK columns now that every row exists.
    // Skip values whose target was removed from the bundle (the rewrite left the old ID).
    const newIds = new Set(idMap.values());
    for (const d of deferred) {
      if (!newIds.has(d.value)) continue;
      await tx.execute(
        sql`UPDATE ${sql.identifier(d.table)} SET ${sql.identifier(d.column)} = ${d.value} WHERE id = ${d.id}`,
      );
    }
  });
}

/** Topological sort: rows without a ref come first, then rows whose ref is already placed. */
function topoSort(rows: Record<string, unknown>[], refColumn: string): Record<string, unknown>[] {
  const placed = new Set<string>();
  const result: Record<string, unknown>[] = [];
  const remaining = [...rows];
  // Keep placing rows whose ref is null or already placed, until all are done or stuck.
  while (remaining.length > 0) {
    const before = remaining.length;
    for (let i = remaining.length - 1; i >= 0; i--) {
      const row = remaining[i]!;
      const ref = row[refColumn] as string | null | undefined;
      if (!ref || placed.has(ref)) {
        result.push(row);
        placed.add(row.id as string);
        remaining.splice(i, 1);
      }
    }
    if (remaining.length === before) {
      // Cycle or missing ref — just append the rest (the FK will fail, but that's a data problem).
      result.push(...remaining);
      break;
    }
  }
  return result;
}

/** Convert camelCase object keys to snake_case for raw SQL. */
function toSnakeCase(row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const snakeKey = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    result[snakeKey] = value;
  }
  return result;
}

/** Rewrite a single row: IDs, FKs, soft pointers, phone, storage keys. */
function rewriteRow(
  tableName: string,
  row: Record<string, unknown>,
  idMap: Map<string, string>,
  keyMap: Map<string, string>,
  targetPhone: string,
  sourcePhone: string,
): Record<string, unknown> {
  const result = { ...row };

  // Rewrite the row's own ID
  if (result.id && idMap.has(result.id as string)) {
    result.id = idMap.get(result.id as string);
  }

  // Rewrite declared FK columns (any uuid column that's in the idMap)
  for (const [key, value] of Object.entries(result)) {
    if (key === "id") continue;
    if (typeof value === "string" && idMap.has(value)) {
      result[key] = idMap.get(value);
    }
  }

  // Rewrite soft pointer columns
  for (const pointer of SOFT_POINTER_COLUMNS) {
    if (pointer.table === tableName) {
      const camelCol = pointer.column.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
      const val = result[camelCol] ?? result[pointer.column];
      if (typeof val === "string" && idMap.has(val)) {
        if (camelCol in result) result[camelCol] = idMap.get(val);
        else result[pointer.column] = idMap.get(val);
      }
    }
  }

  // Rewrite text ID columns (schedule_pointers.ref)
  for (const textId of TEXT_ID_COLUMNS) {
    if (textId.table === tableName) {
      const camelCol = textId.column.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
      const val = (result[camelCol] ?? result[textId.column]) as string | undefined;
      if (val && textId.referencesTable === "_dynamic") {
        // Dynamic: look up what kind of pointer this is
        const kind = (result.kind ?? result.kind) as string;
        const kindMap = tableName === "schedule_pointers" ? SCHEDULE_POINTER_KINDS
          : tableName === "memory_entry_sources" ? MEMORY_SOURCE_POINTER_KINDS : undefined;
        const targetTable = kindMap?.[kind];
        if (targetTable && targetTable !== "goals") {
          // goals refs are slugs, not UUIDs — don't rewrite
          if (idMap.has(val)) {
            // Full UUID ref: remap and normalize to 8-char
            const newId = idMap.get(val)!;
            const normalized = newId.slice(0, 8).toLowerCase();
            if (camelCol in result) result[camelCol] = normalized;
            else result[textId.column] = normalized;
          } else if (val.length === 8 && /^[0-9a-f]{8}$/.test(val)) {
            // #465 G10: 8-char ref — find the old ID by prefix and remap
            for (const [oldId, newId] of idMap) {
              if (oldId.startsWith(val)) {
                const normalized = newId.slice(0, 8).toLowerCase();
                if (camelCol in result) result[camelCol] = normalized;
                else result[textId.column] = normalized;
                break;
              }
            }
          } else if (val.length > 8 && /^[0-9a-f]/.test(val)) {
            // Old full-length ref without e:/p: prefix: normalize to 8-char
            const normalized = val.slice(0, 8).toLowerCase();
            if (camelCol in result) result[camelCol] = normalized;
            else result[textId.column] = normalized;
          }
        }
      } else if (val && idMap.has(val)) {
        if (camelCol in result) result[camelCol] = idMap.get(val);
        else result[textId.column] = idMap.get(val);
      }
    }
  }

  // Rewrite JSON columns with IDs
  for (const rewriter of JSON_ID_REWRITERS) {
    if (rewriter.table === tableName) {
      const camelCol = rewriter.column.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
      const val = result[camelCol] ?? result[rewriter.column];
      if (val != null) {
        const rewritten = rewriter.rewrite(val, idMap);
        if (camelCol in result) result[camelCol] = rewritten;
        else result[rewriter.column] = rewritten;
      }
    }
  }

  // Rewrite phone columns
  for (const phone of PHONE_COLUMNS) {
    if (phone.table === tableName) {
      const camelCol = phone.column.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
      const val = result[camelCol] ?? result[phone.column];
      if (val === sourcePhone) {
        if (camelCol in result) result[camelCol] = targetPhone;
        else result[phone.column] = targetPhone;
      }
    }
  }

  // Rewrite event_key (console_messages): contains embedded tester IDs
  if (tableName === "console_messages" && result.eventKey) {
    let ek = result.eventKey as string;
    for (const [oldId, newId] of idMap) {
      ek = ek.replaceAll(oldId, newId);
    }
    result.eventKey = ek;
  }

  // Rewrite sendblue_handle (unique constraints): give each a fresh value
  if (result.sendblueHandle && typeof result.sendblueHandle === "string") {
    result.sendblueHandle = `ckpt_${randomUUID()}`;
  }

  // Rewrite storage key columns
  for (const sk of STORAGE_KEY_COLUMNS) {
    if (sk.table === tableName) {
      const camelCol = sk.column.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
      const val = (result[camelCol] ?? result[sk.column]) as string | null;
      if (val && keyMap.has(val)) {
        if (camelCol in result) result[camelCol] = keyMap.get(val);
        else result[sk.column] = keyMap.get(val);
      }
    }
  }

  return result;
}

/** Delete all tester-owned data for the target, in reverse INSERT_ORDER. */
async function deleteTargetData(db: Db, testerId: string, phone: string): Promise<void> {
  // Reverse order: children first, then parents
  const reversed = [...INSERT_ORDER].reverse();
  for (const tableName of reversed) {
    if (tableName === "testers") continue; // We update, not delete, the tester row

    // Check if this table is phone-keyed
    const phoneKeyed = [...PHONE_KEYED_TABLES.values()].find((v) => v.tableName === tableName);
    if (phoneKeyed) {
      await db.execute(
        sql`DELETE FROM ${sql.identifier(tableName)} WHERE ${sql.identifier(phoneKeyed.phoneColumn)} = ${phone}`,
      );
      continue;
    }

    // Check if this is a child table
    const child = [...CHILD_TABLES.values()].find((v) => v.tableName === tableName);
    if (child) {
      // Child table rows cascade when parent is deleted, but delete explicitly for safety
      const parentInfo = [...TESTER_ID_TABLES.values()].find((v) => v.tableName === child.parentTable);
      if (parentInfo) {
        await db.execute(
          sql`DELETE FROM ${sql.identifier(tableName)} WHERE ${sql.identifier(child.parentColumn)} IN (
            SELECT id FROM ${sql.identifier(child.parentTable)} WHERE ${sql.identifier(parentInfo.testerIdColumn)} = ${testerId}
          )`,
        );
      }
      continue;
    }

    // Tester-id table
    const testerIdInfo = [...TESTER_ID_TABLES.values()].find((v) => v.tableName === tableName);
    if (testerIdInfo) {
      await db.execute(
        sql`DELETE FROM ${sql.identifier(tableName)} WHERE ${sql.identifier(testerIdInfo.testerIdColumn)} = ${testerId}`,
      );
    }
  }
}

/** Get the current migration index from the journal. */
export function currentMigrationIdx(migrationsFolder: string): number {
  const journalPath = join(migrationsFolder, "meta", "_journal.json");
  const journal: { entries: { idx: number }[] } = JSON.parse(readFileSync(journalPath, "utf-8"));
  return journal.entries[journal.entries.length - 1]!.idx;
}
