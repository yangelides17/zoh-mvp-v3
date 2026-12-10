#!/usr/bin/env tsx
/**
 * Dump one tester's memory to stdout: `npm run memory:dump -- <last 4 digits>`.
 *
 * Shows the full tree with entries (sources, history), daily summaries, and
 * (once #410 lands) nightly checklist logs. Designed for the founder to pipe
 * locally: `railway ssh -e <env> -s app -- npm run memory:dump -- <last 4> > ~/zoh-audits/dump.txt`
 *
 * Never prints full phone numbers. Output is readable text, not JSON.
 */
import { like } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { testers } from "../db/schema.js";
import { maskNumber } from "../pipeline/inbound.js";

const digits = process.argv[2]?.replace(/\D/g, "");
const url = process.env.DATABASE_URL;
if (!digits || digits.length < 4 || !url) {
  console.error("Usage: npm run memory:dump -- <last 4 digits of their number>");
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
    const { renderMemory } = await import("./writer.js");
    console.log(`${tester.name ?? "(no name)"} ${maskNumber(tester.phone)} · memory through ${tester.memoryThrough ?? "(not yet)"}\n`);
    console.log(await renderMemory(db, tester, { dump: true }));
  }
} finally {
  await close();
}
