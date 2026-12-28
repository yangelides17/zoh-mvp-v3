/**
 * Prints the file health checks, read-only (#481): `npm run file-health`. Each count should be zero.
 * Needs DATABASE_URL; for production, run it inside a read-only login (never write there by hand).
 */
import { createDb } from "../db/client.js";
import { fileHealth } from "./file-health.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Usage: DATABASE_URL=... npm run file-health");
  process.exit(1);
}
const { db, close } = createDb(url);
try {
  const h = await fileHealth(db);
  console.log(`Dense photos not read in strips: ${h.densePhotosNotInStrips}\nFiles with an empty summary: ${h.emptySummary}`);
} finally {
  await close();
}
