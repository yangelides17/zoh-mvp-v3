#!/usr/bin/env tsx
/**
 * #411: backfill file and chunk rows for all existing media by re-reading from the bucket.
 *
 * Local:   npx tsx src/media/backfill-cli.ts [--dry-run] [--tester <last 4>]
 * Railway: railway ssh -e staging -s app -- node dist/media/backfill-cli.js [--tester <last 4>]
 *
 * Re-reads every inbound message with media from the bucket:
 * - Photos: fetched from bucket, run through the full reader (with tiling)
 * - PDFs: fetched from bucket, one chunk per page via extractText
 * - Voice notes / videos: their transcript
 * - Onboarding call recordings: transcript pieces from callPieces, like the keeper does
 *
 * Skips messages that already have a file row.
 */
import { and, eq, isNotNull, isNull, like } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { files, messages, onboardingCalls, testers } from "../db/schema.js";
import { createFile, createChunk } from "../memory/files.js";
import { mediaKind, type MediaStore } from "./storage.js";
import { prepareImageForClaude } from "./images.js";
import type { FileReader } from "./reader.js";

const dryRun = process.argv.includes("--dry-run");
const testerArg = process.argv.indexOf("--tester");
const testerDigits = testerArg >= 0 ? process.argv[testerArg + 1]?.replace(/\D/g, "") : undefined;

const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL required"); process.exit(1); }

const { db, close } = createDb(url);
let created = 0;
let chunks = 0;

// Set up the media store and file reader from env
let media: MediaStore | undefined;
let reader: FileReader | undefined;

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
    const model = createClaudeModel({ apiKey, model: process.env.CLAUDE_MODEL ?? "claude-sonnet-4-5-20250514", maxTokens: 8000, effort: "medium", timeoutMs: 90_000 });
    reader = createFileReader(model);
  }

  // Scope to one tester if --tester given
  const testerFilter = testerDigits ? like(testers.phone, `%${testerDigits}`) : undefined;

  // 1. Inbound messages with media
  const rows = await db.select()
    .from(messages)
    .innerJoin(testers, eq(testers.phone, messages.contactNumber))
    .where(and(eq(messages.direction, "inbound"), isNotNull(messages.mediaUrl), ...(testerFilter ? [testerFilter] : [])));

  for (const { messages: m, testers: t } of rows) {
    // Skip if already has a file row
    const [existing] = await db.select({ id: files.id }).from(files).where(eq(files.messageId, m.id)).limit(1);
    if (existing) continue;

    const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl ?? "");
    const now = new Date();

    if (dryRun) {
      console.log(`Would create: ${kind} for message ${m.id.slice(0, 8)} (${t.name ?? "?"})`);
      created++;
      continue;
    }

    const summary = m.description ?? m.transcript?.slice(0, 100) ?? undefined;
    const file = await createFile(db, { testerId: t.id, messageId: m.id, kind, summary }, now);
    created++;

    // Photos: fetch from bucket, run full reader
    if (kind === "image" && m.mediaKey && media && reader) {
      try {
        const stored = await media.get(m.mediaKey);
        if (stored) {
          const image = await prepareImageForClaude(stored.bytes);
          if (image) {
            const result = await reader.readPhoto(image, m.content ?? undefined, stored.bytes);
            if (result.transcription) {
              await createChunk(db, { fileId: file.id, testerId: t.id, heading: "Transcription", text: result.transcription }, now);
              chunks++;
            }
            if (result.description) {
              await createChunk(db, { fileId: file.id, testerId: t.id, heading: "Description", text: result.description }, now);
              chunks++;
            }
            console.log(`  Photo ${m.id.slice(0, 8)}: ${result.tiled ? "tiled" : "single"} read, ${result.transcription.split("\n").length} lines`);
          }
        }
      } catch (err) {
        console.error(`  Photo ${m.id.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // PDFs: fetch from bucket, one chunk per page
    else if (kind === "document" && m.mediaKey && media) {
      try {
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
        }
      } catch (err) {
        console.error(`  Document ${m.id.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Voice notes / videos: transcript
    else if (m.transcript) {
      await createChunk(db, { fileId: file.id, testerId: t.id, heading: "Transcript", text: m.transcript }, now);
      chunks++;
    }
  }

  // 2. Onboarding call recordings (transcript pieces, like the keeper does)
  const callFilter = testerDigits
    ? and(isNotNull(onboardingCalls.filedAt), like(testers.phone, `%${testerDigits}`))
    : isNotNull(onboardingCalls.filedAt);
  const calls = testerDigits
    ? await db.select({ call: onboardingCalls, tester: testers })
        .from(onboardingCalls)
        .innerJoin(testers, eq(testers.id, onboardingCalls.testerId))
        .where(and(isNotNull(onboardingCalls.filedAt), like(testers.phone, `%${testerDigits}`)))
    : await db.select({ call: onboardingCalls, tester: testers })
        .from(onboardingCalls)
        .innerJoin(testers, eq(testers.id, onboardingCalls.testerId))
        .where(isNotNull(onboardingCalls.filedAt));

  for (const { call, tester: t } of calls) {
    const [existing] = await db.select({ id: files.id }).from(files).where(eq(files.callId, call.id)).limit(1);
    if (existing) continue;

    if (dryRun) {
      console.log(`Would create: call recording for ${call.id.slice(0, 8)} (${t.name ?? "?"})`);
      created++;
      continue;
    }

    const file = await createFile(db, { testerId: call.testerId, callId: call.id, kind: "audio", summary: "Onboarding call recording" }, new Date());
    created++;

    // Use callPieces to get transcript pieces, like the keeper does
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
      }
    } catch (err) {
      console.error(`  Call ${call.id.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\n${dryRun ? "Would create" : "Created"} ${created} file(s), ${chunks} chunk(s)`);
} finally {
  await close();
}
