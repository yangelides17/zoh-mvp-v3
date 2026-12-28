import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { fileChunks, files, memoryForgotten, messages, onboardingCalls, type File, type FileChunk, type FileChunkMethod, type FileStatus } from "../db/schema.js";
import { NO_TEXT_BLOCK, PLACEHOLDERS_ONLY, STRIP_GAP, type ReadResult } from "../media/reader.js";
import { memoryStart } from "./helpers.js";
import type { Tester } from "../db/schema.js";

/**
 * #411: file and chunk data layer. Every file the tester sends gets a row in `files` and
 * one or more searchable chunks in `file_chunks`. The search tools query these.
 */

export interface CreateFileInput {
  testerId: string;
  messageId?: string;
  callId?: string;
  kind: string;
  name?: string;
  pages?: number;
  summary?: string;
}

export async function createFile(db: Db, input: CreateFileInput, at: Date): Promise<File> {
  const [row] = await db.insert(files).values({
    testerId: input.testerId,
    messageId: input.messageId ?? null,
    callId: input.callId ?? null,
    kind: input.kind,
    name: input.name ?? null,
    pages: input.pages ?? null,
    summary: input.summary ?? null,
    status: "ready",
    createdAt: at,
    updatedAt: at,
  }).returning();
  if (!row) throw new Error("createFile returned no row");
  return row;
}

export interface CreateChunkInput {
  fileId: string;
  testerId: string;
  pageFrom?: number;
  pageTo?: number;
  secondsFrom?: string;
  secondsTo?: string;
  heading?: string;
  text: string;
  /** #481: how the piece was produced. */
  method?: FileChunkMethod;
}

export async function createChunk(db: Db, input: CreateChunkInput, at: Date): Promise<FileChunk> {
  const [row] = await db.insert(fileChunks).values({
    fileId: input.fileId,
    testerId: input.testerId,
    pageFrom: input.pageFrom ?? null,
    pageTo: input.pageTo ?? null,
    secondsFrom: input.secondsFrom ?? null,
    secondsTo: input.secondsTo ?? null,
    heading: input.heading ?? null,
    text: input.text,
    method: input.method ?? null,
    createdAt: at,
  }).returning();
  if (!row) throw new Error("createChunk returned no row");
  return row;
}

/**
 * #481: the one record for a text's file, made before it is read (status "reading"). Found by message, never
 * made twice. A record already "ready" is returned as `ready` (a text picked up again after a restart is not read
 * again); one left in any other state is read again from scratch, once, into the same record, with the reason noted.
 */
export async function beginFileRead(
  db: Db,
  input: { testerId: string; messageId: string; kind: string },
  at: Date,
): Promise<{ file: File; ready: boolean }> {
  const [found] = await db.select().from(files).where(eq(files.messageId, input.messageId)).orderBy(files.createdAt).limit(1);
  if (!found) {
    const [row] = await db.insert(files).values({ testerId: input.testerId, messageId: input.messageId, kind: input.kind, status: "reading", createdAt: at, updatedAt: at }).returning();
    if (!row) throw new Error("beginFileRead returned no row");
    return { file: row, ready: false };
  }
  if (found.status === "ready") return { file: found, ready: true };
  await db.delete(fileChunks).where(eq(fileChunks.fileId, found.id));
  const note = found.status === "reading" ? "read again after a restart: the earlier read never finished" : `read again: the earlier read ended as ${found.status}`;
  const [row] = await db.update(files).set({ status: "reading", note, summary: null, updatedAt: at }).where(eq(files.id, found.id)).returning();
  return { file: row ?? found, ready: false };
}

/** #506: adds a plain-words reason to the record of a file still being read; what ends the read adds its own after it. */
export async function noteOnFile(db: Db, fileId: string, why: string, at: Date): Promise<void> {
  await db.update(files).set({ note: sql`concat_ws('; ', ${files.note}, ${why}::text)`, updatedAt: at }).where(eq(files.id, fileId));
}

/** #481: closes a file's read: its final status, kind, size and summary, and the plain-words reason when it fell back or failed. */
export async function finishFileRead(
  db: Db,
  fileId: string,
  done: { status: FileStatus; kind: string; pages?: number; summary?: string; /** The reason it fell back or failed, in plain words (saved as the record's note). */ why?: string },
  at: Date,
): Promise<void> {
  await db.update(files).set({
    status: done.status,
    kind: done.kind,
    pages: done.pages ?? null,
    summary: done.summary ?? null,
    // The notes set since the read began (a restart, no stored copy) stay, with whatever this read added.
    note: sql`nullif(concat_ws('; ', ${files.note}, ${done.why ?? null}::text), '')`,
    updatedAt: at,
  }).where(eq(files.id, fileId));
}

/** Get a file by ID. */
export async function getFile(db: Db, fileId: string): Promise<File | undefined> {
  const [row] = await db.select().from(files).where(eq(files.id, fileId)).limit(1);
  return row;
}

/** #423: find the existing file row for a call (one file per call). */
export async function findFileByCall(db: Db, callId: string): Promise<File | undefined> {
  const [row] = await db.select().from(files).where(eq(files.callId, callId)).limit(1);
  return row;
}

export type Piece = Omit<CreateChunkInput, "fileId" | "testerId">;

const STRIPS_HEADING = "Transcription (strips)";
const WHOLE_HEADING = "Transcription (whole image)";

/**
 * #495: the pieces a photo's reading is saved as. When every strip was read, the whole-image transcription is only a
 * backup, saved for debugging; when some could not be read, it counts too, so nothing ZOH could read is lost. When
 * no strip gave any text it is the one transcription, exactly like a photo that was never read in strips.
 */
export function photoPieces(result: ReadResult): Piece[] {
  const { transcription, wholeImageTranscription: whole, description } = result;
  const pieces: Piece[] = [];
  if (result.tiled && transcription) {
    pieces.push({ heading: STRIPS_HEADING, text: transcription, method: "image-strips" });
    if (whole) pieces.push({ heading: WHOLE_HEADING, text: whole, method: result.stripErrors ? "image-whole" : "image-whole-backup" });
  } else if (transcription || whole) {
    pieces.push({ heading: "Transcription", text: transcription || whole!, method: "image-whole" });
  }
  if (description) pieces.push({ heading: "Description", text: description, method: "image-whole" });
  return pieces;
}

/**
 * #495: SQL for "this piece counts" (search, read_file, the nightly pass): not a whole-image transcription that is only
 * a backup of a strips reading. New rows say so in `method`. Rows from before #495 are told apart by their heading,
 * and only when the strips piece next to them is complete: no gap in it, and not just a placeholder. The rule for old
 * rows has to stay (and headings can't be renamed) until those rows are rewritten. `getFileChunks` returns everything.
 */
export const isMainChunk = sql`(${fileChunks.method} is distinct from 'image-whole-backup' and not (${fileChunks.heading} = ${WHOLE_HEADING} and exists (
  select 1 from file_chunks sib where sib.file_id = ${fileChunks.fileId} and sib.heading = ${STRIPS_HEADING}
    and position(${STRIP_GAP} in sib.text) = 0 and position(${NO_TEXT_BLOCK} in sib.text) = 0 and sib.text !~* ${PLACEHOLDERS_ONLY})))`;

/** #495: for search, after the rank: when a photo's two transcriptions match equally well, the strips come first. */
export const stripsFirst = sql`(${fileChunks.heading} is not distinct from ${STRIPS_HEADING}) desc`;

/**
 * #495: search hits, best first, with only the better-matching transcription of each photo. A photo has at most two
 * that count, so fetching twice `limit` pieces leaves enough to fill every result slot.
 */
export function onePerPhoto<T extends { fileId: string; heading: string | null }>(ranked: T[], limit: number): T[] {
  const seen = new Set<string>();
  return ranked.filter((hit) => {
    if (!hit.heading?.startsWith("Transcription")) return true;
    if (seen.has(hit.fileId)) return false;
    seen.add(hit.fileId);
    return true;
  }).slice(0, limit);
}

/** Get chunks for a file (every piece, backup included: for debugging views). */
export async function getFileChunks(db: Db, fileId: string): Promise<FileChunk[]> {
  return db.select().from(fileChunks).where(eq(fileChunks.fileId, fileId)).orderBy(fileChunks.pageFrom, fileChunks.secondsFrom);
}

/** Get files for a tester, newest first. */
export async function getTesterFiles(db: Db, testerId: string, limit = 20): Promise<File[]> {
  return db.select().from(files).where(eq(files.testerId, testerId)).orderBy(desc(files.createdAt)).limit(limit);
}

/**
 * #426: the SQL expression for when a file's source arrived (not when the row was made).
 * Requires left joins on `messages` and `onboardingCalls` in the query.
 */
export const fileSourceTime = sql<Date>`coalesce(${messages.sentAt}, ${messages.createdAt}, ${onboardingCalls.createdAt})`;

/**
 * #426: the WHERE clause and JOINs that every file-chunk query needs so forgotten and
 * pre-reset files never surface. Call `fileChunkWhere` for the where, and add the two
 * left joins (`messages` on `files.messageId`, `onboardingCalls` on `files.callId`).
 */
export function fileChunkWhere(db: Db, tester: Tester) {
  const start = memoryStart(tester);
  const forgottenMsgs = db.select({ id: memoryForgotten.messageId }).from(memoryForgotten).where(eq(memoryForgotten.testerId, tester.id));
  return and(
    eq(fileChunks.testerId, tester.id),
    isMainChunk,
    gte(fileSourceTime, start),
    sql`(${files.messageId} is null or ${files.messageId} not in (${forgottenMsgs}))`,
  );
}

/** #411: search file chunks with full-text search. Respects memoryStart and forgotten texts. */
export async function searchFiles(
  db: Db,
  tester: Tester,
  query: string,
  limit: number,
): Promise<{ fileId: string; chunkId: string; kind: string; pageFrom: number | null; pageTo: number | null; secondsFrom: string | null; secondsTo: string | null; headline: string; score: number }[]> {
  // #412: websearch_to_tsquery with sanitized input, OR fallback
  const sanitized = query.replace(/[<>:*!&|()\\]/g, " ").trim();
  if (!sanitized) return [];

  const doc = sql`${fileChunks.text}`;
  const baseWhere = fileChunkWhere(db, tester);

  async function run(q: ReturnType<typeof sql>) {
    const match = sql`to_tsvector('english', ${doc}) @@ ${q}`;
    const rank = sql<number>`ts_rank(to_tsvector('english', ${doc}), ${q})`;
    const hl = sql<string>`ts_headline('english', ${doc}, ${q}, 'MaxFragments=2,MaxWords=40')`;
    const ranked = await db
      .select({ fileId: files.id, chunkId: fileChunks.id, heading: fileChunks.heading, kind: files.kind, pageFrom: fileChunks.pageFrom, pageTo: fileChunks.pageTo, secondsFrom: fileChunks.secondsFrom, secondsTo: fileChunks.secondsTo, headline: hl, score: rank })
      .from(fileChunks)
      .innerJoin(files, eq(files.id, fileChunks.fileId))
      .leftJoin(messages, eq(files.messageId, messages.id))
      .leftJoin(onboardingCalls, eq(files.callId, onboardingCalls.id))
      .where(and(baseWhere, match))
      .orderBy(desc(rank), stripsFirst)
      .limit(limit * 2);
    return onePerPhoto(ranked, limit);
  }

  let rows = await run(sql`websearch_to_tsquery('english', ${sanitized})`);
  // OR fallback when AND finds nothing
  if (rows.length === 0) {
    const words = sanitized.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      rows = await run(sql`websearch_to_tsquery('english', ${words.join(" OR ")})`);
    }
  }
  return rows;
}

/** #411: read a file's chunks (for read_file tool). */
export async function readFileChunks(
  db: Db,
  testerId: string,
  fileId: string,
  opts?: { pageFrom?: number; pageTo?: number },
): Promise<{ heading: string | null; text: string; pageFrom: number | null; pageTo: number | null }[]> {
  const { lte } = await import("drizzle-orm");
  const conditions = [eq(fileChunks.fileId, fileId), eq(fileChunks.testerId, testerId), isMainChunk];
  if (opts?.pageFrom != null) conditions.push(gte(fileChunks.pageFrom, opts.pageFrom));
  if (opts?.pageTo != null) conditions.push(lte(fileChunks.pageTo, opts.pageTo));

  return db
    .select({ heading: fileChunks.heading, text: fileChunks.text, pageFrom: fileChunks.pageFrom, pageTo: fileChunks.pageTo })
    .from(fileChunks)
    .where(and(...conditions))
    .orderBy(fileChunks.pageFrom, fileChunks.secondsFrom);
}

/** #411: delete files and chunks for a tester (forget everything). */
export async function deleteFiles(db: Db, testerId: string): Promise<void> {
  await db.delete(files).where(eq(files.testerId, testerId));
}

/** #411: delete files and chunks for specific messages (forget a text). */
export async function deleteFilesByMessage(db: Db, testerId: string, messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return;
  const { inArray } = await import("drizzle-orm");
  await db.delete(files).where(and(eq(files.testerId, testerId), inArray(files.messageId, messageIds)));
}

/** #426: check if a file is visible (source time after memoryStart, message not forgotten). */
export async function isFileVisible(db: Db, tester: Tester, file: File): Promise<boolean> {
  const start = memoryStart(tester);
  if (file.messageId) {
    const [forgotten] = await db.select({ id: memoryForgotten.id }).from(memoryForgotten)
      .where(and(eq(memoryForgotten.testerId, tester.id), eq(memoryForgotten.messageId, file.messageId))).limit(1);
    if (forgotten) return false;
    const [msg] = await db.select({ sentAt: messages.sentAt, createdAt: messages.createdAt })
      .from(messages).where(eq(messages.id, file.messageId)).limit(1);
    if (!msg || (msg.sentAt ?? msg.createdAt) < start) return false;
  } else if (file.callId) {
    const [call] = await db.select({ createdAt: onboardingCalls.createdAt })
      .from(onboardingCalls).where(eq(onboardingCalls.id, file.callId)).limit(1);
    if (!call || call.createdAt < start) return false;
  }
  return true;
}
