/**
 * One-off: turn testers' stored HEIC photos into JPEGs (see heic-backfill.ts). Runs where the app's database and bucket
 * are reachable, i.e. inside the app on Railway, after a deploy:
 *   node dist/media/heic-backfill-cli.js           lists them
 *   node dist/media/heic-backfill-cli.js --write   converts them
 */
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { makeMedia } from "../wiring.js";
import { convertStoredHeic } from "./heic-backfill.js";

const config = loadConfig();
const media = makeMedia(config);
if (!media) {
  console.error("No bucket configured (BUCKET_*).");
  process.exit(1);
}
const handle = createDb(config.databaseUrl);
try {
  const result = await convertStoredHeic(handle.db, media, { write: process.argv.includes("--write"), log: (line) => console.log(line) });
  process.exitCode = result.failed ? 1 : 0;
} finally {
  await handle.close();
}
