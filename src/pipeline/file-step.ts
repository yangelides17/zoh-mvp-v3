import type { PreparedMedia } from "./conversation.js";
import type { PipelineDeps } from "./inbound.js";
import { updateMessage } from "../db/messages.js";
import type { File, FileStatus, Message, Tester } from "../db/schema.js";
import { createChunk, finishFileRead, getFile, photoPieces, type Piece } from "../memory/files.js";
import { safeError } from "../errors.js";

/**
 * #481: what the arrival step learned about a text's file: handed to the file step (and on to the reply),
 * so nothing later reads the text's stored row to find out what the first step did.
 */
export interface Received {
  media: PreparedMedia;
  /** The kind after correction (an unlabeled PDF is a document, whatever the CDN said). */
  kind: string;
  /** The private copy's key and type once stored (the type as corrected on arrival). */
  mediaKey?: string;
  mediaContentType?: string;
  /** The original's bytes, handed along (never fetched back), stored or not (#506): strips need the full-size photo. */
  original?: Uint8Array;
}

/**
 * #481: the one step that reads a file in full and saves it, before the reply: a one-line description
 * and the pieces ZOH searches (photo whole and in strips, PDF by page, transcript, document text, a video's
 * account). Every fallback and failure leaves its reason on the file's record. Returns what it learned,
 * added to what the arrival step handed in, for the reply and every later step.
 */
export async function readAndSaveFile(
  deps: PipelineDeps,
  tester: Tester,
  inbound: Message,
  file: File,
  got: Received,
  timings: Record<string, string | number>,
): Promise<PreparedMedia> {
  const { db, log } = deps;
  const at = deps.now?.() ?? new Date();
  const { media } = got;
  const doc = media.document;
  const notes: string[] = [];
  const pieces: Piece[] = [];
  let status: FileStatus = "ready";
  const fail = (why: string) => {
    status = "failed";
    notes.push(why);
  };

  // #524: the one line memory and later replies show for it, written while the file is read.
  const describing = describeFile(deps, inbound, got, timings);

  const noOriginal = "media storage is not set up";
  if (media.image) {
    if (!deps.fileReader) {
      fail("photo not read in full: no file reader is set up");
    } else {
      if (!got.original) notes.push(`read without the original: ${noOriginal}`);
      const t0 = Date.now();
      let result = await deps.fileReader.readPhoto(media.image, inbound.content ?? undefined, got.original);
      // Strips already read the photo again; only a photo without them is worth a second try.
      if (result.cutOff && !result.tiled) result = await deps.fileReader.readPhoto(media.image, inbound.content ?? undefined, got.original);
      timings.photo_read_ms = Date.now() - t0;
      if (result.error) {
        log.error({ messageId: inbound.id, err: result.error }, "photo.read.failed");
        fail(`photo read failed: ${result.error.slice(0, 300)}`);
      } else {
        if (result.cutOff) notes.push("the reading was cut off and is incomplete");
        pieces.push(...photoPieces(result));
        if (result.stripsStopped) notes.push(`reading in strips failed: ${result.stripsStopped.slice(0, 200)}`);
        else if (result.stripErrors) {
          const late = result.stripsTimedOut;
          notes.push(`${result.stripErrors} strip(s) could not be read${late ? ` (${late.count} ${late.why})` : ""}`);
        } else if (result.tiled && !result.transcription) notes.push("reading in strips found no text");
        log.info({ messageId: inbound.id, calls: result.calls, tiled: !!result.tiled }, "photo.read");
      }
    }
  } else if (doc?.kind === "pdf") {
    let pages: string[] = [];
    if (got.original) {
      try {
        const { extractText } = await import("unpdf");
        const { text } = await extractText(got.original, { mergePages: false });
        pages = typeof text === "string" ? [text] : text;
      } catch (err) {
        notes.push(`PDF saved as one block: page-by-page reading failed (${safeError(err).message.slice(0, 120)})`);
      }
    } else {
      notes.push(`PDF saved as one block: ${noOriginal}`);
    }
    pages.forEach((page, i) => {
      if (page.trim()) pieces.push({ pageFrom: i + 1, pageTo: i + 1, heading: `Page ${i + 1}`, text: page.trim(), method: "pdf-text" });
    });
    if (!pieces.length && doc.text) pieces.push({ pageFrom: 1, pageTo: doc.pages, text: doc.text, method: "pdf-text" });
    if (!pieces.length) fail("the PDF had no text to save");
  } else if (doc?.kind === "text") {
    if (doc.text) pieces.push({ text: doc.text, method: "document-text" });
    else fail("the document had no text to save");
  } else if (doc?.kind === "unsupported") {
    fail(doc.reason);
  } else if (got.kind === "audio") {
    if (media.transcript) pieces.push({ heading: "Transcript", text: media.transcript, method: "speech-to-text" });
    else fail(deps.transcriber ? "no transcript: speech-to-text returned nothing" : "no transcript: speech-to-text is not set up");
  } else if (got.kind === "video") {
    if (media.video && "account" in media.video) pieces.push({ heading: "Transcript", text: media.video.account, method: "video-watch" });
    else fail(`video not watched: ${timings.watch_error ?? "no video watcher is set up"}`);
  } else {
    fail("this kind of file is not read");
  }

  const { description, why } = await describing;
  if (why) notes.unshift(why);

  // Forgotten (which removes the record) or the person deleted while it was read: nothing more is written for it.
  if (!(await getFile(db, file.id))) {
    log.info({ messageId: inbound.id }, "The text was forgotten or removed while its file was read; not saving it");
    return handedAlong(media, file, got, description);
  }
  if (description) await updateMessage(db, inbound.id, { description });
  for (const piece of pieces) await createChunk(db, { ...piece, fileId: file.id, testerId: tester.id }, at);
  const words = media.transcript ?? (doc && doc.kind !== "unsupported" ? doc.text : undefined) ?? (media.video && "account" in media.video ? media.video.account : undefined);
  const summary = description ?? words?.slice(0, 100);
  const pages = doc?.kind === "pdf" || doc?.kind === "text" ? doc.pages : undefined;
  await finishFileRead(db, file.id, { status, kind: got.kind, ...(pages ? { pages } : {}), ...(summary ? { summary } : {}), ...(notes.length ? { why: notes.join("; ") } : {}) }, at);
  return handedAlong(media, file, got, description);
}

/** One line on what a file is, or why there is none. Never throws, so it can run while the file is read. */
async function describeFile(
  { describer, log }: PipelineDeps,
  inbound: Message,
  { media, kind }: Received,
  timings: Record<string, string | number>,
): Promise<{ description?: string; why?: string }> {
  const caption = inbound.content?.trim() || undefined;
  const doc = media.document;
  try {
    const t0 = Date.now();
    if (media.image && describer) {
      const description = await describer.describe(media.image, caption);
      timings.describe_ms = Date.now() - t0;
      return { description };
    }
    if (doc && doc.kind !== "unsupported" && describer) {
      const description = await describer.describeDocument(doc.kind === "pdf" ? { pdf: doc.pdf } : { text: doc.text }, caption);
      timings.describe_ms = Date.now() - t0;
      return { description };
    }
    // #163: Gemini's one line, written while it watched.
    if (media.video && "summary" in media.video && media.video.summary) return { description: media.video.summary };
    if (kind === "video") return { description: caption ? `A video: ${caption}` : "A video (not watchable here)" };
    return {};
  } catch (err) {
    log.error({ messageId: inbound.id, err: safeError(err) }, "Describing media failed");
    return { why: `no description: ${safeError(err).message.slice(0, 200)}` };
  }
}

/** What the file step hands on: the prepared media plus everything it learned about the file. */
export function handedAlong(media: PreparedMedia, file: File, got: Received, description?: string): PreparedMedia {
  return {
    ...media,
    fileId: file.id,
    kind: got.kind,
    ...(got.mediaKey ? { mediaKey: got.mediaKey } : {}),
    ...(got.mediaContentType ? { mediaContentType: got.mediaContentType } : {}),
    ...(description ? { description } : {}),
  };
}
