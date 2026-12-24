import type { ClaudeModel } from "../claude/replier.js";
import type { ClaudeImage } from "./images.js";

/**
 * #411: full photo reading — verbatim text transcription plus a description as long as the
 * image warrants. For dense images (many lines of text), reads the EXIF-rotated original in
 * full-width horizontal strips at full resolution and merges the transcriptions with
 * overlap-aware deduplication.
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

export function createFileReader(model: ClaudeModel): FileReader {
  let callCount = 0;

  async function readSingle(
    image: ClaudeImage,
    system: string,
    caption?: string,
  ): Promise<{ text: string; cutOff: boolean }> {
    callCount++;
    const response = await model.create({
      system: [{ type: "text", text: system }],
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } },
          ...(caption?.trim() ? [{ type: "text" as const, text: `Their caption: ${caption.trim()}` }] : []),
        ],
      }],
      tools: [],
      toolChoice: "none",
    });
    const textBlock = response.content.find((b) => b.type === "text");
    // #417b: if the response has no text block (e.g. thinking-only at higher effort), retry once
    // with effort explicitly dropped. The model already runs at low effort, but this guards against
    // upstream changes. If the retry also has no text, return a diagnostic.
    if (!textBlock) {
      callCount++;
      const retry = await model.create({
        system: [{ type: "text", text: system }],
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } },
            ...(caption?.trim() ? [{ type: "text" as const, text: `Their caption: ${caption.trim()}` }] : []),
          ],
        }],
        tools: [],
        toolChoice: "none",
        effort: "low",
      });
      const retryText = retry.content.find((b) => b.type === "text");
      if (!retryText) {
        const blockTypes = retry.content.map((b) => b.type).join(", ");
        return { text: `${NO_TEXT_BLOCK}: stop=${retry.stopReason}, blocks=${blockTypes || "none"}]`, cutOff: retry.stopReason !== "end_turn" };
      }
      return { text: retryText.text, cutOff: retry.stopReason !== "end_turn" };
    }
    return {
      text: textBlock.text,
      cutOff: response.stopReason !== "end_turn",
    };
  }

  /**
   * Read in full-width horizontal strips, top to bottom, with overlap-aware merge. #495: says honestly what came of
   * it: the text (empty when no strip gave any), and how many strips failed, each marked in the text where it belongs.
   */
  async function readStrips(originalBytes: Uint8Array, caption?: string): Promise<{ text: string; failed: number }> {
    const sharp = (await import("sharp")).default;
    // EXIF-rotate first so portrait phone photos are upright
    const rotated = await sharp(Buffer.from(originalBytes)).rotate().toBuffer();
    const meta = await sharp(rotated).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) throw new Error("could not read image dimensions");

    const step = Math.round(STRIP_HEIGHT * (1 - STRIP_OVERLAP));
    const stripTexts: string[] = [];
    let failed = 0;
    let anyText = false;

    for (let y = 0; y < h; y += step) {
      const stripH = Math.min(STRIP_HEIGHT, h - y);
      if (stripH < 50) break; // skip tiny residual strips

      let buf = await sharp(rotated).extract({ left: 0, top: y, width: w, height: stripH }).jpeg({ quality: 90 }).toBuffer();

      // Scale down if wider than Claude's limit
      if (w > MAX_EDGE) {
        buf = await sharp(buf).resize({ width: MAX_EDGE, withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
      }

      const image: ClaudeImage = { mediaType: "image/jpeg", data: buf.toString("base64"), format: "jpeg" };
      try {
        const { text, cutOff } = await readSingle(image, READ_STRIP_INSTRUCTIONS, caption);
        const trimmed = text.trim();
        if (hasText(trimmed)) {
          anyText = true;
          stripTexts.push(trimmed);
          if (!cutOff) continue;
        } else if (!cutOff && /^\(no readable text/i.test(trimmed)) continue; // read, and blank
      } catch {
        // Counted and marked below, like any strip that could not be read.
      }
      failed++;
      stripTexts.push(STRIP_GAP);
    }

    return { text: anyText ? mergeStrips(stripTexts) : "", failed };
  }

  return {
    async readPhoto(image, caption, originalBytes) {
      callCount = 0;
      try {
        // First pass: read the downscaled image (whole-image read)
        const first = await readSingle(image, READ_PHOTO_INSTRUCTIONS, caption);

        const parsed = parseResponse(first.text, first.cutOff);
        const result: ReadResult = { ...parsed, cutOff: first.cutOff };

        // Dense or cut off: re-read in strips at full resolution for completeness, if we have the original
        if (originalBytes && (first.cutOff || lineCount(parsed.transcription) >= DENSE_LINE_THRESHOLD)) {
          result.tiled = true;
          result.wholeImageTranscription = parsed.transcription || undefined;
          try {
            const strips = await readStrips(originalBytes, caption);
            result.transcription = strips.text;
            result.stripErrors = strips.failed || undefined;
            result.cutOff = first.cutOff && (!strips.text || strips.failed > 0);
          } catch (err) {
            // #495: the whole-image reading is kept.
            result.transcription = "";
            result.stripsStopped = err instanceof Error ? err.message : String(err);
          }
        }
        result.calls = callCount;

        // #417: a read with no usable content is failed. "(no readable text)" from the prompt instructions counts as empty.
        if (![result.transcription, parsed.transcription, parsed.description].some(hasText)) {
          return { ...result, transcription: "", description: "", error: `Empty read: stop=${first.cutOff ? "cutoff" : "end_turn"}, raw=${first.text.slice(0, 500)}` };
        }
        return result;
      } catch (err) {
        return { transcription: "", description: "", cutOff: false, calls: callCount, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async readDocumentPage(text, page) {
      return { heading: `Page ${page}`, text: text.trim() };
    },
  };
}
