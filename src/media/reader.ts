import type { ClaudeModel } from "../claude/replier.js";
import { CallStoppedError, withTimeLimit } from "../claude/time-limit.js";
import type { ClaudeImage } from "./images.js";

/**
 * #411: full photo reading — verbatim text transcription plus a description as long as the
 * image warrants. For dense images (many lines of text), reads the EXIF-rotated original in
 * full-width horizontal strips at full resolution, side by side (#524), and merges the
 * transcriptions with overlap-aware deduplication.
 */

export interface FileReader {
  readPhoto(image: ClaudeImage, caption?: string, originalBytes?: Uint8Array): Promise<ReadResult>;
  readDocumentPage(text: string, page: number): Promise<{ heading: string; text: string }>;
}

export interface ReadResult {
  /** All readable text, in reading order. After strips, what they gave: empty when none gave any text. */
  transcription: string;
  /** The whole-image transcription (kept even when strips produced a better one). */
  wholeImageTranscription?: string;
  /** What the image shows, as long as it needs. */
  description: string;
  /** Whether the reading was cut off (stop_reason !== "end_turn") and strips didn't make up for it. */
  cutOff: boolean;
  /** Whether reading in strips was tried. */
  tiled?: boolean;
  /** Number of model calls made. */
  calls?: number;
  /** Set when the read failed — the caller should mark the file "failed" and log this. */
  error?: string;
  /** Number of strips that could not be read. */
  stripErrors?: number;
  /** #524: those of them that were stopped for taking too long, and the reason in words. */
  stripsTimedOut?: { count: number; why: string };
  /** #495: why reading in strips stopped altogether, when it did. */
  stripsStopped?: string;
}

const READ_PHOTO_INSTRUCTIONS = `Read this photo in full for a coach's long-term notes about the person who sent it.

1. TRANSCRIPTION: transcribe every line of readable text verbatim, in reading order, preserving structure (headings, numbering, columns, indentation). Do not paraphrase or summarize. Mark any part you cannot read as [unreadable]. Never guess at text you cannot see clearly. If there's no text, say "(no readable text)".
2. DESCRIPTION: what the image shows, in as much detail as it warrants. A simple selfie needs a line; a table of contents, a schedule, or handwritten notes need every item listed.

Return your answer in exactly this format:
TRANSCRIPTION:
<the text>

DESCRIPTION:
<the description>`;

const READ_STRIP_INSTRUCTIONS = `Transcribe every line of readable text in this horizontal strip of a larger image, verbatim, in reading order. Preserve structure (headings, numbering, columns). Do not paraphrase or summarize. Mark any part you cannot read as [unreadable]. Never guess at text you cannot see clearly. If there's no text, say "(no readable text)". Return only the transcription, nothing else.`;

/** How many lines of text in a transcription suggest the image is dense enough to strip-read. */
export const DENSE_LINE_THRESHOLD = 15;
/** Height of each horizontal strip in pixels. */
const STRIP_HEIGHT = 1000;
/** Vertical overlap between strips as a fraction. */
const STRIP_OVERLAP = 0.25;
/** Claude's max image edge: strips wider than this are scaled down. */
const MAX_EDGE = 1568;

/**
 * #524: how many photo calls (whole images and strips) run at once, counted for the whole app: people send several
 * screenshots within seconds. More at once risks Claude refusing some, and a strip refused twice is a gap.
 */
const MAX_PHOTO_CALLS = 8;
let running = 0;
/** Calls waiting for a turn, first come, first served. */
const waiting: (() => void)[] = [];

/** Waits for a turn. `readInTurn` gives it back, so call that right after, with nothing in between that can throw. */
async function takeTurn(): Promise<void> {
  if (running < MAX_PHOTO_CALLS) running++;
  else await new Promise<void>((next) => waiting.push(next));
}

function giveTurnBack(): void {
  const next = waiting.shift();
  if (next) next(); // the turn passes on, so as many run as before
  else running--;
}

/**
 * #495: a text made only of what the reader or the prompts write when there is nothing to read. A pattern (any
 * capitals) shared with the SQL that recognises old saved pieces (`isMainChunk` in memory/files.ts).
 */
export const PLACEHOLDERS_ONLY = String.raw`^(\s|\.|\(no readable text\.?\)|\[unreadable\]|\(could not read image dimensions\))*$`;
/** Marks where a strip could not be read. */
export const STRIP_GAP = "[unreadable strip]";
/** Starts what `readSingle` gives back when Claude's answer had no text. */
export const NO_TEXT_BLOCK = "[no text block";

const hasText = (text: string) => !new RegExp(PLACEHOLDERS_ONLY, "i").test(text) && !text.startsWith(NO_TEXT_BLOCK);

function parseResponse(text: string, cutOff: boolean): { transcription: string; description: string } {
  const transMatch = text.match(/TRANSCRIPTION:\s*([\s\S]*?)(?=\nDESCRIPTION:)/);
  // #495: cut off before the description began: all of it is transcription, not a description.
  const unfinished = cutOff && !transMatch ? text.match(/TRANSCRIPTION:\s*([\s\S]*)$/) : null;
  if (unfinished) return { transcription: unfinished[1]!.trim(), description: "" };
  const descMatch = text.match(/DESCRIPTION:\s*([\s\S]*?)$/);
  return {
    transcription: (transMatch?.[1] ?? "").trim(),
    description: (descMatch?.[1] ?? text).trim(),
  };
}

function lineCount(text: string): number {
  return text.split("\n").filter((l) => l.trim()).length;
}

/**
 * Merge strip transcriptions with overlap-aware deduplication.
 * Only removes lines a strip repeats from the *end* of the previous strip's text.
 * Does NOT deduplicate globally — a line like "Introduction" appearing in two
 * different sections must survive.
 */
export function mergeStrips(strips: string[]): string {
  if (strips.length === 1) return strips[0]!;

  const result: string[] = [];
  for (let i = 0; i < strips.length; i++) {
    const lines = strips[i]!.split("\n").filter((l) => l.trim());
    if (i === 0) {
      result.push(...lines);
      continue;
    }
    // Find the overlap: lines at the start of this strip that match lines at the end of `result`.
    // Walk backwards from the end of result to find the longest suffix match.
    const prevTail = result.slice(-Math.min(result.length, 15)); // look at up to 15 trailing lines
    let overlapEnd = 0;
    for (let startAt = 0; startAt < lines.length && startAt < prevTail.length; startAt++) {
      // Check if lines[0..startAt] matches prevTail[prevTail.length - startAt - 1 ..]
      let match = true;
      for (let j = 0; j <= startAt; j++) {
        if (lines[j]!.trim().toLowerCase() !== prevTail[prevTail.length - startAt - 1 + j]!.trim().toLowerCase()) {
          match = false;
          break;
        }
      }
      if (match) overlapEnd = startAt + 1;
    }
    // Append only the non-overlapping lines
    result.push(...lines.slice(overlapEnd));
  }
  return result.join("\n");
}

/** One photo's reading: its calls are counted here, as other photos are read at the same time. */
interface Reading {
  caption?: string;
  calls: number;
}

/** What came of one strip: its text, if any, and whether some or all of it could not be read. */
interface StripRead {
  text?: string;
  failed: boolean;
  /** Why it was stopped, when it took too long. */
  timedOut?: string;
}

/** `limitMs`: how long one turn may take, its second try included (tests pass a short one). */
export function createFileReader(model: ClaudeModel, limitMs?: number): FileReader {
  async function readSingle(image: ClaudeImage, system: string, reading: Reading, signal: AbortSignal): Promise<{ text: string; cutOff: boolean }> {
    const caption = reading.caption?.trim();
    const ask = (effort?: "low") => {
      reading.calls++;
      return model.create({
        system: [{ type: "text", text: system }],
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } },
            ...(caption ? [{ type: "text" as const, text: `Their caption: ${caption}` }] : []),
          ],
        }],
        tools: [],
        toolChoice: "none",
        ...(effort ? { effort } : {}),
        signal,
      });
    };
    let response = await ask();
    let textBlock = response.content.find((b) => b.type === "text");
    // #417b: if the response has no text block (e.g. thinking-only at higher effort), retry once
    // with effort explicitly dropped. The model already runs at low effort, but this guards against
    // upstream changes. If the retry also has no text, return a diagnostic.
    if (!textBlock) {
      signal.throwIfAborted();
      response = await ask("low");
      textBlock = response.content.find((b) => b.type === "text");
    }
    const cutOff = response.stopReason !== "end_turn";
    if (textBlock) return { text: textBlock.text, cutOff };
    const blockTypes = response.content.map((b) => b.type).join(", ");
    return { text: `${NO_TEXT_BLOCK}: stop=${response.stopReason}, blocks=${blockTypes || "none"}]`, cutOff };
  }

  /** Reads once `takeTurn` has given a turn, and gives it back however that ends. The time limit starts here. */
  async function readInTurn(image: ClaudeImage, system: string, reading: Reading) {
    try {
      return await withTimeLimit((signal) => readSingle(image, system, reading, signal), limitMs);
    } finally {
      giveTurnBack();
    }
  }

  /** Never throws: a strip that fails is counted and marked, and the others go on. */
  async function readStrip(image: ClaudeImage, reading: Reading): Promise<StripRead> {
    try {
      const { text, cutOff } = await readInTurn(image, READ_STRIP_INSTRUCTIONS, reading);
      const trimmed = text.trim();
      if (hasText(trimmed)) return { text: trimmed, failed: cutOff };
      return { failed: cutOff || !/^\(no readable text/i.test(trimmed) }; // not failed: read, and blank
    } catch (err) {
      return { failed: true, ...(err instanceof CallStoppedError ? { timedOut: err.message } : {}) };
    }
  }

  /**
   * Read in full-width horizontal strips, with overlap-aware merge. #524: side by side, joined in page order whichever
   * finishes first. Each is cut only once the one before has its turn, so a photo has at most one waiting (a tall one
   * can't hold back the others, or fill the memory). #495: says honestly what came of it: the text (empty when no strip
   * gave any), and how many strips failed, each marked in the text where it belongs.
   */
  async function readStrips(originalBytes: Uint8Array, reading: Reading): Promise<{ text: string; strips: StripRead[] }> {
    const sharp = (await import("sharp")).default;
    // EXIF-rotate first so portrait phone photos are upright
    const rotated = await sharp(Buffer.from(originalBytes)).rotate().toBuffer();
    const meta = await sharp(rotated).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) throw new Error("could not read image dimensions");

    const step = Math.round(STRIP_HEIGHT * (1 - STRIP_OVERLAP));
    const reads: Promise<StripRead>[] = [];
    let strips: StripRead[];
    try {
      for (let y = 0; y < h; y += step) {
        const stripH = Math.min(STRIP_HEIGHT, h - y);
        if (stripH < 50) break; // skip tiny residual strips

        let buf = await sharp(rotated).extract({ left: 0, top: y, width: w, height: stripH }).jpeg({ quality: 90 }).toBuffer();

        // Scale down if wider than Claude's limit
        if (w > MAX_EDGE) {
          buf = await sharp(buf).resize({ width: MAX_EDGE, withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        }

        const image: ClaudeImage = { mediaType: "image/jpeg", data: buf.toString("base64"), format: "jpeg" };
        await takeTurn();
        reads.push(readStrip(image, reading));
      }
    } finally {
      // Also when cutting fails partway: nothing is left running, and every call is counted.
      strips = await Promise.all(reads);
    }

    const texts = strips.flatMap((s) => [...(s.text ? [s.text] : []), ...(s.failed ? [STRIP_GAP] : [])]);
    return { text: strips.some((s) => s.text) ? mergeStrips(texts) : "", strips };
  }

  return {
    async readPhoto(image, caption, originalBytes) {
      const reading: Reading = { caption, calls: 0 };
      try {
        // First pass: read the downscaled image (whole-image read)
        await takeTurn();
        const first = await readInTurn(image, READ_PHOTO_INSTRUCTIONS, reading);

        const parsed = parseResponse(first.text, first.cutOff);
        const result: ReadResult = { ...parsed, cutOff: first.cutOff };

        // Dense or cut off: re-read in strips at full resolution for completeness, if we have the original
        if (originalBytes && (first.cutOff || lineCount(parsed.transcription) >= DENSE_LINE_THRESHOLD)) {
          result.tiled = true;
          result.wholeImageTranscription = parsed.transcription || undefined;
          try {
            const { text, strips } = await readStrips(originalBytes, reading);
            const failed = strips.filter((s) => s.failed).length;
            const timedOut = strips.flatMap((s) => s.timedOut ?? []);
            result.transcription = text;
            result.stripErrors = failed || undefined;
            if (timedOut[0]) result.stripsTimedOut = { count: timedOut.length, why: timedOut[0] };
            result.cutOff = first.cutOff && (!text || failed > 0);
          } catch (err) {
            // #495: the whole-image reading is kept.
            result.transcription = "";
            result.stripsStopped = err instanceof Error ? err.message : String(err);
          }
        }
        result.calls = reading.calls;

        // #417: a read with no usable content is failed. "(no readable text)" from the prompt instructions counts as empty.
        if (![result.transcription, parsed.transcription, parsed.description].some(hasText)) {
          return { ...result, transcription: "", description: "", error: `Empty read: stop=${first.cutOff ? "cutoff" : "end_turn"}, raw=${first.text.slice(0, 500)}` };
        }
        return result;
      } catch (err) {
        return { transcription: "", description: "", cutOff: false, calls: reading.calls, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async readDocumentPage(text, page) {
      return { heading: `Page ${page}`, text: text.trim() };
    },
  };
}
