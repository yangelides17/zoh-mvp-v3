#!/usr/bin/env tsx
/**
 * Dump one tester's memory to stdout.
 *
 * Local:   npm run memory:dump -- <last 4 digits>
 * Railway: railway ssh -e <env> -s app -- node dist/memory/dump-cli.js <last 4> > ~/zoh-audits/dump-<last4>.txt
 *
 * Shows the full tree with entries (sources, history), daily summaries, and
 * (once #410 lands) nightly checklist logs.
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

    // #417: list files with chunks and entry pointers
    const { files: filesTable, fileChunks: chunksTable, memoryEntrySources: srcTable } = await import("../db/schema.js");
    const { eq: eqOp, desc: descOp } = await import("drizzle-orm");
    const allFiles = await db.select().from(filesTable).where(eqOp(filesTable.testerId, tester.id)).orderBy(descOp(filesTable.createdAt));
    if (allFiles.length > 0) {
      console.log(`\nFILES (${allFiles.length})`);
      for (const f of allFiles) {
        const fChunks = await db.select().from(chunksTable).where(eqOp(chunksTable.fileId, f.id)).orderBy(chunksTable.pageFrom, chunksTable.secondsFrom);
        const entrySrcs = await db.select().from(srcTable).where(eqOp(srcTable.refId, f.id));
        const pageRange = fChunks.some((c) => c.pageFrom != null) ? ` p.${fChunks[0]?.pageFrom ?? "?"}-${fChunks.at(-1)?.pageTo ?? "?"}` : "";
        const timeRange = fChunks.some((c) => c.secondsFrom != null) ? ` ${fChunks[0]?.secondsFrom ?? "?"}s-${fChunks.at(-1)?.secondsTo ?? "?"}s` : "";
        console.log(`  f:${f.id.slice(0, 8)} [${f.kind}] ${f.status} · ${fChunks.length} chunk(s)${pageRange}${timeRange}${f.summary ? ` — ${f.summary}` : ""}`);
        for (const c of fChunks) {
          const loc = c.pageFrom != null ? `p.${c.pageFrom} ` : c.secondsFrom != null ? `${c.secondsFrom}s ` : "";
          const head = c.heading ? `${c.heading}: ` : "";
          console.log(`    ${loc}${head}${c.text.slice(0, 200).replace(/\n/g, " ")}${c.text.length > 200 ? "…" : ""}`);
        }
        if (entrySrcs.length > 0) {
          console.log(`    → entries: ${entrySrcs.map((s) => `e:${s.entryId.slice(0, 8)}${s.pages ? ` p.${s.pages}` : ""}${s.note ? ` "${s.note}"` : ""}`).join(", ")}`);
        }
      }
    }
  }
} finally {
  await close();
}
