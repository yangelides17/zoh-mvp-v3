#!/usr/bin/env node
/**
 * #345: Production export CLI.
 *
 * Run via: railway ssh -e production -- node dist/checkpoint/export-cli.js <phone_last_4>
 *
 * Writes the bundle to production's bucket under exports/<name>.json and prints a
 * pre-signed download link (1 hour). The bundle is deleted after 24 hours.
 */

import { createDb } from "../db/client.js";
import { loadConfig } from "../config.js";
import { makeMedia } from "../wiring.js";
import { exportBundle, currentMigrationIdx } from "./bundle.js";
import { migrationsFolder } from "../db/paths.js";
import { testerNow } from "../testers/clock.js";
import { like } from "drizzle-orm";
import { testers, consoleMessages } from "../db/schema.js";
import { maskNumber } from "../pipeline/inbound.js";

async function main() {
  const phoneSuffix = process.argv[2];
  if (!phoneSuffix || phoneSuffix.length < 4) {
    console.error("Usage: node dist/checkpoint/export-cli.js <phone_last_4>");
    process.exit(1);
  }

  const config = loadConfig();
  const dbHandle = createDb(config.databaseUrl);
  await dbHandle.migrate();

  const media = makeMedia(config);
  if (!media) {
    console.error("Bucket is not configured (BUCKET_* variables missing).");
    process.exit(1);
  }

  try {
    // Find the tester by phone suffix
    const rows = await dbHandle.db
      .select()
      .from(testers)
      .where(like(testers.phone, `%${phoneSuffix}`));

    if (rows.length === 0) {
      console.error(`No tester found with phone ending in ${phoneSuffix}`);
      process.exit(1);
    }
    if (rows.length > 1) {
      console.error(`Multiple testers match ${phoneSuffix}: ${rows.map((r) => maskNumber(r.phone)).join(", ")}`);
      process.exit(1);
    }

    const tester = rows[0]!;
    if (!tester.checkpointOk) {
      console.error(`Tester ${maskNumber(tester.phone)} does not have checkpoint_ok set. Set it first.`);
      process.exit(1);
    }

    const now = new Date();
    const testerAt = testerNow(tester, now);
    const migrationIdx = currentMigrationIdx(migrationsFolder);
    // utc-ok: server-side export filename
    const exportName = `export-${tester.phone.slice(-4)}-${now.toISOString().slice(0, 10)}`;

    console.log(`Exporting ${tester.name ?? maskNumber(tester.phone)} (checkpoint_ok: ${tester.checkpointOk})...`);

    const bundle = await exportBundle({
      db: dbHandle.db,
      media,
      testerId: tester.id,
      testerPhone: tester.phone,
      migrationIdx,
      takenAt: testerAt,
    });

    // Write to production bucket under exports/
    const bundleKey = `exports/${exportName}.json`;
    const bundleBytes = new TextEncoder().encode(JSON.stringify(bundle));
    await media.put(bundleKey, bundleBytes, "application/json");

    // Generate a pre-signed URL (1 hour)
    const url = await media.presign(bundleKey, 3600);

    // Record in console log
    await dbHandle.db.insert(consoleMessages).values({
      testerId: tester.id,
      kind: "alert",
      body: `Checkpoint exported for ${tester.name ?? maskNumber(tester.phone)}`,
      topic: "checkpoint_export",
      eventKey: `checkpoint_export_${tester.id}_${now.toISOString()}`,
    });

    console.log(`\nExport complete: ${bundle.tables.messages?.length ?? 0} messages, ${Object.keys(bundle.media).length} files`);
    console.log(`\nPre-signed URL (valid 1 hour):\n${url}`);
    console.log(`\nTo import on staging:\n  railway ssh -e staging -- node dist/checkpoint/import-cli.js "<name>" "${url}"`);
    console.log(`\nThe export will be deleted from production's bucket after 24 hours.`);
  } finally {
    await dbHandle.close();
  }
}

main().catch((err) => {
  console.error("Export failed:", err);
  process.exit(1);
});
