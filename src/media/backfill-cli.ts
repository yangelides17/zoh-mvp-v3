#!/usr/bin/env tsx
/**
 * #411: backfill file and chunk rows for all existing media by re-reading from the bucket.
 *
 * Local:   npx tsx src/media/backfill-cli.ts [--dry-run] [--tester <last 4>] [--redo]
 * Railway: railway ssh -e staging -s app -- node dist/media/backfill-cli.js [--tester <last 4>]
 *
 * Re-reads every inbound message with media from the bucket. Re-runnable:
 * - Re-reads files whose only chunks came from the old copy path or that have no chunks
 * - Retries files marked status "failed" from a previous run
 * - --redo forces re-reading everything for a tester
 *
 * Photos: fetched from bucket, run through the full reader (with strip tiling)
 * PDFs: fetched from bucket, one chunk per page via extractText
 * Voice notes / videos: their transcript
 * Onboarding calls: transcript pieces from callPieces (like the keeper)
 */
import { and, count, eq, isNotNull, like } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { fileChunks, files, memoryForgotten, messages, onboardingCalls, testers } from "../db/schema.js";
import { createFile, createChunk, getFileChunks as getChunks } from "../memory/files.js";
import { memoryStart } from "../memory/helpers.js";
import { mediaKind, type MediaStore } from "./storage.js";
import { prepareImageForClaude } from "./images.js";
import type { FileReader } from "./reader.js";
import { lockTester } from "../memory/tester-lock.js";

const dryRun = process.argv.includes("--dry-run");
const redo = process.argv.includes("--redo");
const testerArg = process.argv.indexOf("--tester");
const testerDigits = testerArg >= 0 ? process.argv[testerArg + 1]?.replace(/\D/g, "") : undefined;

const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL required"); process.exit(1); }

const { db, pool, close } = createDb(url);
let created = 0;
let reread = 0;
let chunks = 0;
let failed = 0;
let cleaned = 0;

let media: MediaStore | undefined;
let reader: FileReader | undefined;
const testerUnlocks = new Map<string, () => Promise<void>>();

/** Check if a file needs (re-)reading: no chunks, only old-copy chunks, or status "failed". */
async function needsRead(fileId: string, fileSummary: string | null): Promise<boolean> {
  const existing = await getChunks(db, fileId);
  if (existing.length === 0) return true;
  // Status "failed" from a previous run
  const [f] = await db.select({ status: files.status }).from(files).where(eq(files.id, fileId)).limit(1);
  if (f?.status === "failed") return true;
  // Only old-copy chunks: a single chunk whose text matches the old one-line description
  if (existing.length === 1 && fileSummary && existing[0]!.text.trim() === fileSummary.trim()) return true;
  return false;
}

/** Delete all chunks for a file (before re-reading). */
async function clearChunks(fileId: string): Promise<void> {
  await db.delete(fileChunks).where(eq(fileChunks.fileId, fileId));
}

try {
  const bucketEndpoint = process.env.BUCKET_ENDPOINT;
  const bucketName = process.env.BUCKET_NAME;
  if (bucketEndpoint && bucketName) {
    const { createS3MediaStore } = await import("./storage.js");
    media = createS3MediaStore({
      endpoint: bucketEndpoint,
      bucket: bucketName,
      region: process.env.BUCKET_REGION ?? "auto",
      accessKeyId: process.env.BUCKET_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.BUCKET_SECRET_ACCESS_KEY ?? "",
      forcePathStyle: process.env.BUCKET_FORCE_PATH_STYLE === "true",
    });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (apiKey) {
    const { createClaudeModel } = await import("../claude/replier.js");
    const { createFileReader } = await import("./reader.js");
    // Match the app's reader settings: low effort (transcription, not reasoning), same model env var and default.
    const model = createClaudeModel({ apiKey, model: process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5", maxTokens: 8000, effort: "low", timeoutMs: 90_000 });
    reader = createFileReader(model);
  }

  const testerFilter = testerDigits ? like(testers.phone, `%${testerDigits}`) : undefined;

  // 1. Inbound messages with media
  const rows = await db.select()
    .from(messages)
    .innerJoin(testers, eq(testers.phone, messages.contactNumber))
    .where(and(eq(messages.direction, "inbound"), isNotNull(messages.mediaUrl), ...(testerFilter ? [testerFilter] : [])));

  // Per-tester advisory lock: prevent keeper from writing while we backfill files.
  async function ensureLocked(testerId: string): Promise<void> {
    if (testerUnlocks.has(testerId)) return;
    const unlock = await lockTester(pool, testerId);
    testerUnlocks.set(testerId, unlock);
  }

  for (const { messages: m, testers: t } of rows) {
    await ensureLocked(t.id);
    // #426: skip files whose source message is forgotten or before memory start
    const sourceTime = m.sentAt ?? m.createdAt;
    const start = memoryStart(t);
    const [forgotten] = await db.select({ id: memoryForgotten.id }).from(memoryForgotten)
      .where(and(eq(memoryForgotten.testerId, t.id), eq(memoryForgotten.messageId, m.id))).limit(1);
    if (sourceTime < start || forgotten) {
      const [old] = await db.select().from(files).where(eq(files.messageId, m.id)).limit(1);
      if (old) { await db.delete(files).where(eq(files.id, old.id)); cleaned++; }
      continue;
    }

    const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl ?? "");
    const now = new Date();

    // Check for existing file row
    const [existingFile] = await db.select().from(files).where(eq(files.messageId, m.id)).limit(1);

    if (existingFile && !redo && !(await needsRead(existingFile.id, existingFile.summary))) continue;

    if (dryRun) {
      console.log(`Would ${existingFile ? "re-read" : "create"}: ${kind} for message ${m.id.slice(0, 8)} (${t.name ?? "?"})`);
      created++;
      continue;
    }

    // If re-reading, clear old chunks
    if (existingFile) {
      await clearChunks(existingFile.id);
      reread++;
    }

    const summary = m.description ?? m.transcript?.slice(0, 100) ?? undefined;
    const file = existingFile ?? await createFile(db, { testerId: t.id, messageId: m.id, kind, summary }, now);

    let success = false;
    try {
      if (kind === "image" && m.mediaKey && media && reader) {
        const stored = await media.get(m.mediaKey);
        if (stored) {
          const image = await prepareImageForClaude(stored.bytes);
          if (image) {
            const result = await reader.readPhoto(image, m.content ?? undefined, stored.bytes);
            // #417: check for read failure before counting chunks
            if (result.error) {
              console.error(`  Photo ${m.id.slice(0, 8)} read failed: ${result.error}`);
              // success stays false → file marked "failed"
            } else {
              if (result.transcription) {
                await createChunk(db, { fileId: file.id, testerId: t.id, heading: result.tiled ? "Transcription (strips)" : "Transcription", text: result.transcription, method: result.tiled ? "image-strips" : "image-whole" }, now);
                chunks++;
              }
              if (result.wholeImageTranscription && result.tiled) {
                await createChunk(db, { fileId: file.id, testerId: t.id, heading: "Transcription (whole image)", text: result.wholeImageTranscription, method: result.transcription ? "image-whole-backup" : "image-whole" }, now);
                chunks++;
              }
              if (result.description) {
                await createChunk(db, { fileId: file.id, testerId: t.id, heading: "Description", text: result.description, method: "image-whole" }, now);
                chunks++;
              }
              console.log(`  Photo ${m.id.slice(0, 8)}: ${result.tiled ? "strips" : "single"}, ${result.calls ?? 1} call(s)`);
              success = true;
            }
          }
        }
      } else if (kind === "document" && m.mediaKey && media) {
        const stored = await media.get(m.mediaKey);
        if (stored) {
          const { extractText } = await import("unpdf");
          const { text: fullText } = await extractText(stored.bytes, { mergePages: false });
          const pages = typeof fullText === "string" ? [fullText] : fullText;
          for (let i = 0; i < pages.length; i++) {
            const pageText = pages[i]?.trim();
            if (pageText) {
              await createChunk(db, { fileId: file.id, testerId: t.id, pageFrom: i + 1, pageTo: i + 1, heading: `Page ${i + 1}`, text: pageText }, now);
              chunks++;
            }
          }
          console.log(`  Document ${m.id.slice(0, 8)}: ${pages.length} page(s)`);
          success = true;
        }
      } else if (m.transcript) {
        await createChunk(db, { fileId: file.id, testerId: t.id, heading: "Transcript", text: m.transcript }, now);
        chunks++;
        success = true;
      }
    } catch (err) {
      console.error(`  ${kind} ${m.id.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Mark status
    await db.update(files).set({ status: success ? "ready" : "failed", updatedAt: now }).where(eq(files.id, file.id));
    if (success) created++;
    else failed++;
  }

  // 2. Onboarding call recordings
  const callQuery = testerDigits
    ? and(isNotNull(onboardingCalls.filedAt), like(testers.phone, `%${testerDigits}`))
    : isNotNull(onboardingCalls.filedAt);
  const calls = await db.select({ call: onboardingCalls, tester: testers })
    .from(onboardingCalls)
    .innerJoin(testers, eq(testers.id, onboardingCalls.testerId))
    .where(callQuery);

  for (const { call, tester: t } of calls) {
    await ensureLocked(t.id);
    // #426: skip calls before memory start (reset or forget-everything)
    if (call.createdAt < memoryStart(t)) {
      const [old] = await db.select().from(files).where(eq(files.callId, call.id)).limit(1);
      if (old) { await db.delete(files).where(eq(files.id, old.id)); cleaned++; }
      continue;
    }

    const [existingFile] = await db.select().from(files).where(eq(files.callId, call.id)).limit(1);
    if (existingFile && !redo && !(await needsRead(existingFile.id, existingFile.summary))) continue;

    if (dryRun) {
      console.log(`Would ${existingFile ? "re-read" : "create"}: call recording for ${call.id.slice(0, 8)} (${t.name ?? "?"})`);
      created++;
      continue;
    }

    if (existingFile) {
      await clearChunks(existingFile.id);
      reread++;
    }

    const file = existingFile ?? await createFile(db, { testerId: call.testerId, callId: call.id, kind: "audio", summary: "Onboarding call recording" }, new Date());
    let success = false;

    try {
      const { callPieces, getCall } = await import("../onboarding/call.js");
      const fullCall = await getCall(db, call.testerId);
      if (fullCall) {
        const pieces = callPieces(fullCall);
        for (const p of pieces) {
          if (p.text) {
            await createChunk(db, { fileId: file.id, testerId: call.testerId, heading: p.label, text: p.text }, new Date());
            chunks++;
          }
        }
        console.log(`  Call ${call.id.slice(0, 8)}: ${pieces.length} piece(s)`);
        success = true;
      }
    } catch (err) {
      console.error(`  Call ${call.id.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    await db.update(files).set({ status: success ? "ready" : "failed", updatedAt: new Date() }).where(eq(files.id, file.id));
    if (success) created++;
    else failed++;
  }

  console.log(`\n${dryRun ? "Would process" : "Processed"}: ${created} succeeded, ${reread} re-read, ${failed} failed, ${chunks} chunk(s)${cleaned ? `, ${cleaned} cleaned up` : ""}`);
} finally {
  // Release all per-tester advisory locks (each on its pinned connection)
  for (const unlock of testerUnlocks.values()) {
    try { await unlock(); } catch { /* closing anyway */ }
  }
  await close();
}
