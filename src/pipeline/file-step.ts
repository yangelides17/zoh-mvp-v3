import type { PreparedMedia } from "./conversation.js";
import type { PipelineDeps } from "./inbound.js";
import { updateMessage } from "../db/messages.js";
import type { File, FileStatus, Message, Tester } from "../db/schema.js";
import { createChunk, finishFileRead, getFile, type CreateChunkInput } from "../memory/files.js";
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
  /** The stored original's bytes, handed along (never fetched back): strips need the full-size photo. */
  original?: Uint8Array;
}

type Piece = Omit<CreateChunkInput, "fileId" | "testerId">;

/**
 * #481: the one step that reads a file in full and saves it, before the reply: a one-line description,
 * then the pieces ZOH searches (photo whole and in strips, PDF by page, transcript, document text, a video's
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
  const caption = inbound.content?.trim() || undefined;
  const doc = media.document;
  const notes: string[] = [];
  const pieces: Piece[] = [];
  let status: FileStatus = "ready";
  const fail = (why: string) => {
    status = "failed";
    notes.push(why);
  };

  // The one line memory and later replies show for it.
  let description: string | undefined;
  try {
    const t0 = Date.now();
    if (media.image && deps.describer) {
      description = await deps.describer.describe(media.image, caption);
      timings.describe_ms = Date.now() - t0;
    } else if (doc && doc.kind !== "unsupported" && deps.describer) {
      description = await deps.describer.describeDocument(doc.kind === "pdf" ? { pdf: doc.pdf } : { text: doc.text }, caption);
      timings.describe_ms = Date.now() - t0;
    } else if (media.video && "summary" in media.video && media.video.summary) {
      // #163: Gemini's one line, written while it watched.
      description = media.video.summary;
    } else if (got.kind === "video") {
      description = caption ? `A video: ${caption}` : "A video (not watchable here)";
    }
  } catch (err) {
    notes.push(`no description: ${safeError(err).message.slice(0, 200)}`);
    log.error({ messageId: inbound.id, err: safeError(err) }, "Describing media failed");
  }

  const noOriginal = deps.media ? "no stored copy found" : "media storage is not set up";
  if (media.image) {
    if (!deps.fileReader) {
      fail("photo not read in full: no file reader is set up");
    } else {
      if (!got.original) notes.push(`read without the original: ${noOriginal}`);
      let result = await deps.fileReader.readPhoto(media.image, inbound.content ?? undefined, got.original);
      if (result.cutOff) result = await deps.fileReader.readPhoto(media.image, inbound.content ?? undefined, got.original);
      if (result.error) {
        log.error({ messageId: inbound.id, err: result.error }, "photo.read.failed");
        fail(`photo read failed: ${result.error.slice(0, 300)}`);
      } else {
        if (result.cutOff) notes.push("the reading was cut off and is incomplete");
        if (result.transcription) {
          pieces.push(result.tiled ? { heading: "Transcription (strips)", text: result.transcription, method: "image-strips" } : { heading: "Transcription", text: result.transcription, method: "image-whole" });
        }
        // #495: the whole-image reading stays saved for debugging. With a strips reading it is only a backup
        // (search and read_file skip it); with no strips text it is the one transcription and counts.
        if (result.wholeImageTranscription && result.tiled) {
          pieces.push({ heading: "Transcription (whole image)", text: result.wholeImageTranscription, method: result.transcription ? "image-whole-backup" : "image-whole" });
        }
        if (result.description) pieces.push({ heading: "Description", text: result.description, method: "image-whole" });
        if (result.stripErrors) notes.push(`${result.stripErrors} strip(s) could not be read`);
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
