/**
 * Prints one tester's memory, read-only: `npm run memory -- <last 4 digits of their number>`.
 * Needs DATABASE_URL (Railway's public Postgres URL to read production). Never prints full numbers.
 */
import { like } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { testers } from "../db/schema.js";
import { maskNumber } from "../pipeline/inbound.js";

const digits = process.argv[2]?.replace(/\D/g, "");
const url = process.env.DATABASE_URL;
if (!digits || digits.length < 4 || !url) {
  console.error("Usage: DATABASE_URL=... npm run memory -- <last 4 digits of their number>");
  process.exit(1);
}

const { db, close } = createDb(url);
try {
  const found = await db.select().from(testers).where(like(testers.phone, `%${digits}`));
  if (found.length !== 1) {
    console.error(found.length ? `${found.length} testers end in ${digits}; give more digits.` : `No tester ends in ${digits}.`);
    process.exitCode = 1;
  } else {
    const tester = found[0]!;
    const { renderV2Memory } = await import("./v2-keeper.js");
    console.log(`${tester.name ?? "(no name)"} ${maskNumber(tester.phone)} · memory through ${tester.memoryV2Through ?? "(not yet)"}\n`);
    console.log(await renderV2Memory(db, tester));
  }
} finally {
  await close();
}
