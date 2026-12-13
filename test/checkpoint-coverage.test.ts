/**
 * #345: Coverage tests for checkpoint registries.
 *
 * These tests introspect the Drizzle schema and fail if a new tester table,
 * uuid/id column, JSON column, phone column or storage-key column isn't
 * accounted for in the registry.
 */
import { describe, expect, it } from "vitest";
import { getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "../src/db/schema.js";
import {
  TESTER_ID_TABLES,
  CHILD_TABLES,
  PHONE_KEYED_TABLES,
  SHARED_TABLES,
  META_TABLES,
  PHONE_COLUMNS,
  STORAGE_KEY_COLUMNS,
  SOFT_POINTER_COLUMNS,
  TEXT_ID_COLUMNS,
  JSON_NO_IDS,
  JSON_ID_REWRITERS,
  KNOWN_NON_FK_UUID_COLUMNS,
  INSERT_ORDER,
  DEFERRED_FK_COLUMNS,
} from "../src/checkpoint/registry.js";

/** All Drizzle table objects exported from the schema. */
function allTables(): { name: string; table: unknown }[] {
  const tables: { name: string; table: unknown }[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (value && typeof value === "object" && Symbol.for("drizzle:IsDrizzleTable") in (value as object)) {
      tables.push({ name: getTableName(value as Parameters<typeof getTableName>[0]), table: value });
    }
  }
  return tables;
}

/** Get column info from a Drizzle table. */
function columnsOf(table: unknown): { name: string; dataType: string; columnType: string; notNull: boolean; hasDefault: boolean; references?: unknown }[] {
  const config = getTableConfig(table as Parameters<typeof getTableConfig>[0]);
  return config.columns.map((c) => ({
    name: c.name,
    dataType: c.dataType,
    columnType: c.columnType,
    notNull: c.notNull,
    hasDefault: c.hasDefault,
  }));
}

/** Get foreign keys from a Drizzle table. */
function foreignKeysOf(table: unknown): { columns: string[]; foreignTableName: string; foreignColumns: string[] }[] {
  const config = getTableConfig(table as Parameters<typeof getTableConfig>[0]);
  return config.foreignKeys.map((fk) => {
    const ref = fk.reference();
    return {
      columns: ref.columns.map((c) => c.name),
      foreignTableName: getTableName(ref.foreignTable),
      foreignColumns: ref.foreignColumns.map((c) => c.name),
    };
  });
}

describe("checkpoint registry coverage", () => {
  const registeredTesterIdTables = new Set(
    [...TESTER_ID_TABLES.values()].map((v) => v.tableName),
  );
  const registeredChildTables = new Set(
    [...CHILD_TABLES.values()].map((v) => v.tableName),
  );
  const registeredPhoneKeyedTables = new Set(
    [...PHONE_KEYED_TABLES.values()].map((v) => v.tableName),
  );
  const allRegistered = new Set([
    ...registeredTesterIdTables,
    ...registeredChildTables,
    ...registeredPhoneKeyedTables,
    ...SHARED_TABLES,
    ...META_TABLES,
  ]);

  it("every table in the schema is accounted for", () => {
    const tables = allTables();
    const unaccounted: string[] = [];
    for (const { name } of tables) {
      if (!allRegistered.has(name)) {
        unaccounted.push(name);
      }
    }
    expect(unaccounted, `Unaccounted tables — add them to the checkpoint registry: ${unaccounted.join(", ")}`).toEqual([]);
  });

  it("every table with a tester_id column is in TESTER_ID_TABLES", () => {
    const tables = allTables();
    const missing: string[] = [];
    for (const { name, table } of tables) {
      if (SHARED_TABLES.has(name) || META_TABLES.has(name)) continue;
      const cols = columnsOf(table);
      const hasTesterId = cols.some((c) => c.name === "tester_id") || (name === "testers" && cols.some((c) => c.name === "id"));
      if (hasTesterId && !registeredTesterIdTables.has(name)) {
        missing.push(name);
      }
    }
    expect(missing, `Tables with tester_id not in TESTER_ID_TABLES: ${missing.join(", ")}`).toEqual([]);
  });

  it("every uuid column is a PK, declared FK, soft pointer, or explicitly non-FK", () => {
    const tables = allTables();
    // Build sets of known columns
    const declaredFks = new Set<string>();
    const softPointers = new Set(SOFT_POINTER_COLUMNS.map((p) => `${p.table}.${p.column}`));
    const textIdCols = new Set(TEXT_ID_COLUMNS.map((p) => `${p.table}.${p.column}`));
    const knownNonFk = new Set(KNOWN_NON_FK_UUID_COLUMNS.map((p) => `${p.table}.${p.column}`));

    for (const { name, table } of tables) {
      const fks = foreignKeysOf(table);
      for (const fk of fks) {
        for (const col of fk.columns) {
          declaredFks.add(`${name}.${col}`);
        }
      }
    }

    const unaccounted: string[] = [];
    for (const { name, table } of tables) {
      const cols = columnsOf(table);
      const config = getTableConfig(table as Parameters<typeof getTableConfig>[0]);
      const pkCols = new Set(config.columns.filter((c) => c.primary).map((c) => c.name));

      for (const col of cols) {
        if (col.columnType !== "PgUUID") continue;
        const key = `${name}.${col.name}`;
        if (pkCols.has(col.name)) continue; // primary key
        if (declaredFks.has(key)) continue; // declared FK
        if (softPointers.has(key)) continue; // soft pointer
        if (knownNonFk.has(key)) continue; // explicitly non-FK
        unaccounted.push(key);
      }
    }
    expect(
      unaccounted,
      `UUID columns not accounted for in the checkpoint registry: ${unaccounted.join(", ")}`,
    ).toEqual([]);
  });

  it("every jsonb column is in JSON_NO_IDS or JSON_ID_REWRITERS", () => {
    const tables = allTables();
    const noIds = new Set(JSON_NO_IDS.map((j) => `${j.table}.${j.column}`));
    const hasIds = new Set(JSON_ID_REWRITERS.map((j) => `${j.table}.${j.column}`));

    const unaccounted: string[] = [];
    for (const { name, table } of tables) {
      const cols = columnsOf(table);
      for (const col of cols) {
        if (col.columnType !== "PgJsonb") continue;
        const key = `${name}.${col.name}`;
        if (!noIds.has(key) && !hasIds.has(key)) {
          unaccounted.push(key);
        }
      }
    }
    expect(
      unaccounted,
      `JSON columns not accounted for — add to JSON_NO_IDS or JSON_ID_REWRITERS: ${unaccounted.join(", ")}`,
    ).toEqual([]);
  });

  it("every column with 'phone' or 'number' in the name that holds a tester's phone is in PHONE_COLUMNS", () => {
    // This is a heuristic check: columns named contact_number, phone, etc.
    const registered = new Set(PHONE_COLUMNS.map((p) => `${p.table}.${p.column}`));
    const tables = allTables();
    const suspicious: string[] = [];
    for (const { name, table } of tables) {
      // Never copied into a bundle (#432: the blocked list's phone isn't a tester's data).
      if (META_TABLES.has(name)) continue;
      const cols = columnsOf(table);
      for (const col of cols) {
        if (col.dataType !== "string") continue;
        // Heuristic: columns that might hold a tester's phone
        if (col.name === "phone" || col.name === "contact_number") {
          const key = `${name}.${col.name}`;
          if (!registered.has(key)) {
            suspicious.push(key);
          }
        }
      }
    }
    expect(
      suspicious,
      `Phone columns not in PHONE_COLUMNS: ${suspicious.join(", ")}`,
    ).toEqual([]);
  });

  it("every column with 'key' in the name that holds a storage key is in STORAGE_KEY_COLUMNS", () => {
    const registered = new Set(STORAGE_KEY_COLUMNS.map((s) => `${s.table}.${s.column}`));
    const tables = allTables();
    const suspicious: string[] = [];
    for (const { name, table } of tables) {
      const cols = columnsOf(table);
      for (const col of cols) {
        if (col.dataType !== "string") continue;
        // Heuristic: columns named *_key that hold bucket keys (not API keys, event keys, etc.)
        if (
          (col.name === "media_key" || col.name === "recording_key" || col.name === "rec2_key") &&
          !registered.has(`${name}.${col.name}`)
        ) {
          suspicious.push(`${name}.${col.name}`);
        }
      }
    }
    expect(
      suspicious,
      `Storage-key columns not in STORAGE_KEY_COLUMNS: ${suspicious.join(", ")}`,
    ).toEqual([]);
  });

  it("INSERT_ORDER includes every registered table", () => {
    const ordered = new Set(INSERT_ORDER);
    const all = new Set([
      ...registeredTesterIdTables,
      ...registeredChildTables,
      ...registeredPhoneKeyedTables,
    ]);
    const missing = [...all].filter((t) => !ordered.has(t));
    expect(missing, `Tables not in INSERT_ORDER: ${missing.join(", ")}`).toEqual([]);
  });

  it("every self-referencing FK is in DEFERRED_FK_COLUMNS", () => {
    const registered = new Set(DEFERRED_FK_COLUMNS.map((d) => `${d.table}.${d.column}`));
    const tables = allTables();
    const orderIdx = new Map(INSERT_ORDER.map((t, i) => [t, i]));
    const missing: string[] = [];
    for (const { name, table } of tables) {
      const config = getTableConfig(table as Parameters<typeof getTableConfig>[0]);
      for (const fk of config.foreignKeys) {
        const cols = fk.reference().columns;
        const refCols = fk.reference().foreignColumns;
        for (let i = 0; i < cols.length; i++) {
          const refTable = getTableName(refCols[i]!.table);
          const colName = cols[i]!.name;
          // Self-referencing FK
          const isSelfRef = refTable === name;
          // Forward reference: FK target is later in INSERT_ORDER
          const sourceIdx = orderIdx.get(name) ?? -1;
          const targetIdx = orderIdx.get(refTable) ?? -1;
          const isForwardRef = sourceIdx >= 0 && targetIdx >= 0 && targetIdx > sourceIdx;
          if ((isSelfRef || isForwardRef) && !registered.has(`${name}.${colName}`)) {
            missing.push(`${name}.${colName} -> ${refTable}`);
          }
        }
      }
    }
    expect(
      missing,
      `Self/forward-referencing FKs not in DEFERRED_FK_COLUMNS: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("INSERT_ORDER has no duplicates", () => {
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const t of INSERT_ORDER) {
      if (seen.has(t)) dupes.push(t);
      seen.add(t);
    }
    expect(dupes).toEqual([]);
  });
});
