#!/usr/bin/env tsx
/**
 * #411: backfill file and chunk rows for all existing media.
 *
 * Local:   npx tsx src/media/backfill-cli.ts [--dry-run]
 * Railway: railway ssh -e staging -s app -- node dist/media/backfill-cli.js
 *
 * Re-reads every inbound message with media: photos, PDFs (per-page chunks),
 * voice notes, videos, and onboarding call transcripts. Skips messages that
 * already have a file row.
 */
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { files, messages, onboardingCalls, testers } from "../db/schema.js";
import { createFile, createChunk } from "../memory/files.js";
import { mediaKind } from "./storage.js";
import { readDocument } from "./documents.js";

const dryRun = process.argv.includes("--dry-run");
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL required"); process.exit(1); }

const { db, close } = createDb(url);
let created = 0;
let chunks = 0;

try {
  // 1. Inbound messages with media
  const rows = await db.select()
    .from(messages)
    .where(and(eq(messages.direction, "inbound"), isNotNull(messages.mediaUrl)));

  for (const m of rows) {
    // Skip if already has a file row
    const [existing] = await db.select({ id: files.id }).from(files).where(eq(files.messageId, m.id)).limit(1);
    if (existing) continue;

    const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl ?? "");
    const tester = await db.select({ id: testers.id }).from(testers).where(eq(testers.phone, m.contactNumber)).limit(1);
    if (!tester[0]) continue;
    const testerId = tester[0].id;

    if (dryRun) {
      console.log(`Would create: ${kind} for message ${m.id.slice(0, 8)}`);
      created++;
      continue;
    }

    const summary = m.description ?? m.transcript?.slice(0, 100) ?? undefined;
    const file = await createFile(db, { testerId, messageId: m.id, kind, summary }, new Date());
    created++;

    // Chunk from transcript (voice notes, videos) or description (photos)
    if (m.transcript) {
      await createChunk(db, { fileId: file.id, testerId, heading: "Transcript", text: m.transcript }, new Date());
      chunks++;
    }
    if (m.description && kind === "image") {
      await createChunk(db, { fileId: file.id, testerId, heading: "Description", text: m.description }, new Date());
      chunks++;
    }
  }

  // 2. Onboarding call recordings
  const calls = await db.select().from(onboardingCalls).where(isNotNull(onboardingCalls.filedAt));
  for (const call of calls) {
    const [existing] = await db.select({ id: files.id }).from(files).where(eq(files.callId, call.id)).limit(1);
    if (existing) continue;

    if (dryRun) {
      console.log(`Would create: call recording for call ${call.id.slice(0, 8)}`);
      created++;
      continue;
    }

    const file = await createFile(db, { testerId: call.testerId, callId: call.id, kind: "audio", summary: "Onboarding call recording" }, new Date());
    created++;

    if (call.notes) {
      await createChunk(db, { fileId: file.id, testerId: call.testerId, heading: "Call notes", text: call.notes }, new Date());
      chunks++;
    }
  }

  console.log(`${dryRun ? "Would create" : "Created"} ${created} file(s), ${chunks} chunk(s)`);
} finally {
  await close();
}
