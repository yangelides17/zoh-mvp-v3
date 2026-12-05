#!/usr/bin/env node
/**
 * #345: Staging import CLI.
 *
 * Run via: railway ssh -e staging -- node dist/checkpoint/import-cli.js <name> <url>
 *
 * Downloads the bundle from the pre-signed URL, downloads media, creates a
 * named checkpoint on staging.
 */

import { createDb } from "../db/client.js";
import { loadConfig } from "../config.js";
import { makeMedia } from "../wiring.js";
import type { Bundle } from "./bundle.js";
import { eq } from "drizzle-orm";
import { checkpoints } from "../db/schema.js";

async function main() {
  const name = process.argv[2];
  const url = process.argv[3];
  if (!name || !url) {
    console.error("Usage: node dist/checkpoint/import-cli.js <name> <url>");
    process.exit(1);
  }

  if (!/^[a-zA-Z0-9-]+$/.test(name)) {
    console.error("Name must be one word: letters, digits and dashes only.");
    process.exit(1);
  }

  const config = loadConfig();
  if (config.appEnv !== "staging") {
    console.error("Import is only allowed on staging.");
    process.exit(1);
  }

  const dbHandle = createDb(config.databaseUrl);
  await dbHandle.migrate();

  const media = makeMedia(config);
  if (!media) {
    console.error("Bucket is not configured (BUCKET_* variables missing).");
    process.exit(1);
  }

  try {
    // Check name isn't taken
    const existing = await dbHandle.db.select().from(checkpoints).where(eq(checkpoints.name, name));
    if (existing.length > 0) {
      console.error(`Checkpoint "${name}" already exists. Choose a different name or delete it first.`);
      process.exit(1);
    }

    // Download the bundle
    console.log("Downloading bundle...");
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Failed to download bundle: ${resp.status} ${resp.statusText}`);
    const bundle: Bundle = await resp.json() as Bundle;

    console.log(`Bundle: ${bundle.tables.messages?.length ?? 0} messages, ${Object.keys(bundle.media).length} files, migration ${bundle.migrationIdx}`);

    // Store the bundle in staging's bucket
    const bundleKey = `checkpoints/${name}/bundle.json`;
    const bundleBytes = new TextEncoder().encode(JSON.stringify(bundle));
    await media.put(bundleKey, bundleBytes, "application/json");

    // Download and store media files
    let copied = 0;
    for (const [oldKey, fileInfo] of Object.entries(bundle.media)) {
      if (fileInfo.url) {
        try {
          const fileResp = await fetch(fileInfo.url);
          if (!fileResp.ok) {
            console.warn(`  Warning: couldn't download ${oldKey}: ${fileResp.status}`);
            continue;
          }
          const bytes = new Uint8Array(await fileResp.arrayBuffer());
          const newKey = `checkpoints/${name}/${oldKey.split("/").pop() ?? oldKey}`;
          await media.put(newKey, bytes, fileInfo.contentType);
          // Update the bundle's media reference to the local key
          bundle.media[oldKey] = { contentType: fileInfo.contentType, base64: Buffer.from(bytes).toString("base64") };
          copied++;
        } catch (err) {
          console.warn(`  Warning: couldn't download ${oldKey}: ${err}`);
        }
      }
    }
    console.log(`Copied ${copied} media files to staging's bucket`);

    // Re-store the updated bundle with embedded media
    const updatedBytes = new TextEncoder().encode(JSON.stringify(bundle));
    await media.put(bundleKey, updatedBytes, "application/json");

    // Record the checkpoint
    await dbHandle.db.insert(checkpoints).values({
      name,
      note: `Imported from production (${bundle.sourcePhone.slice(-4)})`,
      takenAt: new Date(bundle.takenAt),
      migrationIdx: bundle.migrationIdx,
      sourcePhone: bundle.sourcePhone,
      bundleKey,
      createdBy: "import",
    });

    console.log(`\nCheckpoint "${name}" created. Use "load ${name}" on staging to load it.`);
  } finally {
    await dbHandle.close();
  }
}

main().catch((err) => {
  console.error("Import failed:", err);
  process.exit(1);
});
