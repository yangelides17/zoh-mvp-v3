#!/usr/bin/env node
/**
 * Export for production versions before the checkpoint release; delete once production
 * runs #345's export.
 *
 * #345 hotfix: production export CLI.
 * Exports one tester's account as a checkpoint bundle compatible with #345's import.
 * Discovers tables dynamically from information_schema, writes the bundle to the bucket
 * under exports/, and prints a pre-signed download link (1 hour).
 *
 * Usage:
 *   node dist/checkpoint/export-legacy-cli.js --tester <last4> --consent "<note>"
 *   node dist/checkpoint/export-legacy-cli.js --cleanup
 *
 * Run via: railway ssh -e production
 */

import { sql, like, inArray } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { loadConfig } from "../config.js";
import { createS3MediaStore, type MediaStore } from "../media/storage.js";
import { testerNow } from "../testers/clock.js";
import { maskNumber } from "../pipeline/inbound.js";
import { discoverTables, checkColumnCoverage, KNOWN_STORAGE_KEY_COLUMNS, type DiscoveredTable } from "./discover.js";
import type { Db } from "../db/client.js";

// ---- Bundle format (matches #345's Bundle interface) ----

interface Bundle {
  version: 1;
  migrationIdx: number;
  takenAt: string;
  sourcePhone: string;
  tables: Record<string, Record<string, unknown>[]>;
  media: Record<string, { contentType: string; url?: string }>;
}

// ---- Arg parsing ----

function parseArgs(argv: string[]): { tester?: string; consent?: string; cleanup: boolean } {
  let tester: string | undefined;
  let consent: string | undefined;
  let cleanup = false;

  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--tester" && i + 1 < argv.length) {
      tester = argv[++i];
    } else if (argv[i] === "--consent" && i + 1 < argv.length) {
      consent = argv[++i];
    } else if (argv[i] === "--cleanup") {
      cleanup = true;
    }
  }

  return { tester, consent, cleanup };
}

// ---- Read migrationIdx from __drizzle_migrations ----

async function readMigrationIdx(db: Db): Promise<number> {
  // Drizzle puts its migration journal in the "drizzle" schema
  const countResult = await db.execute(
    sql`SELECT COUNT(*)::int AS n FROM "drizzle"."__drizzle_migrations"`,
  ) as { rows: { n: number }[] };
  const n = countResult.rows[0]!.n;
  if (n === 0) throw new Error("No migrations found in drizzle.__drizzle_migrations");
  // idx is 0-based: total applied - 1
  return n - 1;
}

// ---- Export logic ----

async function exportTester(
  db: Db,
  media: MediaStore,
  discovered: DiscoveredTable[],
  testerId: string,
  testerPhone: string,
  migrationIdx: number,
  takenAt: Date,
): Promise<Bundle> {
  const tables: Record<string, Record<string, unknown>[]> = {};

  // Collect parent rows first (needed for child table lookups)
  const parentRows: Record<string, Record<string, unknown>[]> = {};

  // 1. tester_id tables and phone-keyed tables
  for (const t of discovered) {
    if (t.kind === "child") continue;

    let rows: Record<string, unknown>[];
    if (t.kind === "tester_id") {
      const colName = t.filterColumn;
      const value = colName === "id" ? testerId : testerId;
      const result = await db.execute(
        sql`SELECT * FROM ${sql.identifier(t.tableName)} WHERE ${sql.identifier(colName)} = ${value}`,
      );
      rows = (result as { rows: Record<string, unknown>[] }).rows;
    } else {
      // phone_keyed
      const result = await db.execute(
        sql`SELECT * FROM ${sql.identifier(t.tableName)} WHERE ${sql.identifier(t.filterColumn)} = ${testerPhone}`,
      );
      rows = (result as { rows: Record<string, unknown>[] }).rows;
    }

    // Convert snake_case keys to camelCase (matching Drizzle's output format for #345 compatibility)
    tables[t.tableName] = rows.map(toCamelCase);
    parentRows[t.tableName] = tables[t.tableName]!;
  }

  // 2. Child tables via parent IDs
  for (const t of discovered) {
    if (t.kind !== "child") continue;

    const parents = parentRows[t.parentTable!] ?? [];
    if (parents.length === 0) {
      tables[t.tableName] = [];
      continue;
    }

    const parentIds = parents.map((r) => r.id as string).filter(Boolean);
    if (parentIds.length === 0) {
      tables[t.tableName] = [];
      continue;
    }

    const result = await db.execute(
      sql`SELECT * FROM ${sql.identifier(t.tableName)} WHERE ${sql.identifier(t.filterColumn)} IN (${sql.join(parentIds.map((id) => sql`${id}`), sql`, `)})`,
    );
    const rows = (result as { rows: Record<string, unknown>[] }).rows.map(toCamelCase);

    // memory_links: also include rows where to_page_id is one of our pages
    if (t.tableName === "memory_links" && t.parentTable === "memory_pages") {
      const toResult = await db.execute(
        sql`SELECT * FROM ${sql.identifier(t.tableName)} WHERE to_page_id IN (${sql.join(parentIds.map((id) => sql`${id}`), sql`, `)})`,
      );
      const toRows = (toResult as { rows: Record<string, unknown>[] }).rows.map(toCamelCase);
      const existing = new Set(rows.map((r) => r.id as string));
      for (const row of toRows) {
        if (!existing.has(row.id as string)) rows.push(row);
      }
    }

    tables[t.tableName] = rows;
  }

  // 3. Filter out forgotten messages and clear memory_forgotten (matching #345's export behavior:
  // the referenced messages aren't in the bundle, so the FK would break on import)
  const forgottenIds = new Set(
    (tables.memory_forgotten ?? [])
      .map((r) => (r.messageId ?? r.message_id) as string | undefined)
      .filter(Boolean) as string[],
  );
  if (forgottenIds.size > 0) {
    if (tables.messages) {
      tables.messages = tables.messages.filter((m) => !forgottenIds.has(m.id as string));
    }
    tables.memory_forgotten = [];
    // Null out references to forgotten message IDs across all tables
    for (const rows of Object.values(tables)) {
      for (const row of rows) {
        for (const [key, val] of Object.entries(row)) {
          if (key === "id" || typeof val !== "string") continue;
          if (forgottenIds.has(val)) row[key] = null;
        }
      }
    }
  }

  // 4. Collect media files via pre-signed URLs
  const mediaFiles: Bundle["media"] = {};
  for (const spec of KNOWN_STORAGE_KEY_COLUMNS) {
    const [table, column] = spec.split(".");
    const rows = tables[table!] ?? [];
    for (const row of rows) {
      const camelCol = column!.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      const key = (row[camelCol] ?? row[column!]) as string | null;
      if (!key || mediaFiles[key]) continue;
      try {
        const url = await media.presign(key, 3600);
        const file = await media.get(key);
        mediaFiles[key] = {
          contentType: file?.contentType ?? "application/octet-stream",
          url,
        };
      } catch {
        // File may not exist — skip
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

// ---- Cleanup ----

async function cleanup(media: MediaStore): Promise<void> {
  const keys = await media.list("exports/");
  if (keys.length === 0) {
    console.log("No exports to clean up.");
    return;
  }

  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let deleted = 0;

  for (const key of keys) {
    // Parse date from filename: exports/export-XXXX-YYYY-MM-DD.json
    const match = key.match(/(\d{4}-\d{2}-\d{2})\.json$/);
    if (!match) continue;
    const fileDate = new Date(match[1]! + "T23:59:59Z"); // generous: end of that day
    if (fileDate.getTime() < cutoff) {
      await media.delete(key);
      console.log(`  Deleted: ${key}`);
      deleted++;
    }
  }

  console.log(`Cleanup done: ${deleted} export(s) deleted, ${keys.length - deleted} remaining.`);
}

// ---- Helpers ----

function toCamelCase(row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    result[key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  return result;
}

// ---- Main ----

async function main() {
  const args = parseArgs(process.argv);

  if (args.cleanup) {
    const config = loadConfig();
    const b = config.bucket;
    if (!b.endpoint || !b.name || !b.accessKeyId || !b.secretAccessKey) {
      console.error("Bucket is not configured (BUCKET_* variables missing).");
      process.exit(1);
    }
    const media = createS3MediaStore({
      endpoint: b.endpoint,
      bucket: b.name,
      region: b.region,
      accessKeyId: b.accessKeyId,
      secretAccessKey: b.secretAccessKey,
      forcePathStyle: b.forcePathStyle,
    });
    await cleanup(media);
    return;
  }

  if (!args.tester || args.tester.length < 4) {
    console.error("Usage: node dist/checkpoint/export-cli.js --tester <last4> --consent \"<note>\"");
    console.error("       node dist/checkpoint/export-cli.js --cleanup");
    process.exit(1);
  }
  if (!args.consent) {
    console.error("Missing --consent flag. You must provide a consent note.");
    console.error("Usage: node dist/checkpoint/export-cli.js --tester <last4> --consent \"<note>\"");
    process.exit(1);
  }

  const config = loadConfig();
  const dbHandle = createDb(config.databaseUrl);
  await dbHandle.migrate();

  const b = config.bucket;
  if (!b.endpoint || !b.name || !b.accessKeyId || !b.secretAccessKey) {
    console.error("Bucket is not configured (BUCKET_* variables missing).");
    await dbHandle.close();
    process.exit(1);
  }
  const media = createS3MediaStore({
    endpoint: b.endpoint,
    bucket: b.name,
    region: b.region,
    accessKeyId: b.accessKeyId,
    secretAccessKey: b.secretAccessKey,
    forcePathStyle: b.forcePathStyle,
  });

  try {
    // Find tester
    const testerResult = await dbHandle.db.execute(
      sql`SELECT * FROM testers WHERE phone LIKE ${`%${args.tester}`}`,
    ) as { rows: Record<string, unknown>[] };

    if (testerResult.rows.length === 0) {
      console.error(`No tester found with phone ending in ${args.tester}`);
      process.exit(1);
    }
    if (testerResult.rows.length > 1) {
      console.error(`Multiple testers match ${args.tester}: ${testerResult.rows.map((r) => maskNumber(r.phone as string)).join(", ")}`);
      process.exit(1);
    }

    const tester = toCamelCase(testerResult.rows[0]!);
    const testerId = tester.id as string;
    const testerPhone = tester.phone as string;
    const testerName = (tester.name as string) ?? maskNumber(testerPhone);

    // Discover tables
    const { tables: discovered, skipped } = await discoverTables(dbHandle.db);
    const discoveredNames = new Set(discovered.map((t) => t.tableName));

    // Column coverage check
    await checkColumnCoverage(dbHandle.db, discoveredNames);

    if (skipped.length > 0) {
      console.log(`Skipped (not in DB yet): ${skipped.join(", ")}`);
    }

    // Read migration index from live DB
    const migrationIdx = await readMigrationIdx(dbHandle.db);
    const now = new Date();
    const at = testerNow({ clockOffsetMs: Number(tester.clockOffsetMs) || 0 }, now);

    // Console log entry (stdout only — no DB write)
    const operator = process.env.USER ?? "unknown";
    console.log(`EXPORT: ${operator} exported ${maskNumber(testerPhone)} at ${now.toISOString()}; consent: "${args.consent}"`);

    console.log(`Exporting ${testerName}...`);

    const bundle = await exportTester(dbHandle.db, media, discovered, testerId, testerPhone, migrationIdx, at);

    // utc-ok: server-side export filename
    const exportName = `export-${testerPhone.slice(-4)}-${now.toISOString().slice(0, 10)}`;
    const bundleKey = `exports/${exportName}.json`;
    const bundleBytes = new TextEncoder().encode(JSON.stringify(bundle));
    await media.put(bundleKey, bundleBytes, "application/json");

    // Pre-signed URL for the bundle (1 hour)
    const url = await media.presign(bundleKey, 3600);

    const msgCount = bundle.tables.messages?.length ?? 0;
    const mediaCount = Object.keys(bundle.media).length;
    const tableCount = Object.keys(bundle.tables).filter((t) => (bundle.tables[t]?.length ?? 0) > 0).length;

    console.log(`\nExport complete: ${tableCount} tables, ${msgCount} messages, ${mediaCount} media files`);
    console.log(`Migration index: ${migrationIdx}`);
    console.log(`\nPre-signed URL (valid 1 hour):\n${url}`);
    console.log(`\nThe export is under exports/ in the bucket. Run --cleanup after import to remove old exports.`);
  } finally {
    await dbHandle.close();
  }
}

// Only run main when executed directly (not when imported by tests)
const isMain = process.argv[1]?.endsWith("export-legacy-cli.js") || process.argv[1]?.endsWith("export-legacy-cli.ts");
if (isMain) {
  main().catch((err) => {
    console.error("Export failed:", err);
    process.exit(1);
  });
}

export { exportTester, readMigrationIdx, cleanup, parseArgs, type Bundle };
