import type { ClaudeModel } from "../claude/replier.js";
import type { ClaudeImage } from "./images.js";

/**
 * #411: full photo reading — verbatim text transcription plus a description as long as the
 * image warrants. For dense images (many lines of text), reads in overlapping tiles at full
 * resolution and merges the transcriptions.
 */

export interface FileReader {
  /** Read a photo in full: verbatim text transcription + description. Never throws. */
  readPhoto(image: ClaudeImage, caption?: string, originalBytes?: Uint8Array): Promise<ReadResult>;
  /** Read a document page as a chunk. Never throws. */
  readDocumentPage(text: string, page: number): Promise<{ heading: string; text: string }>;
}

export interface ReadResult {
  /** All readable text, in reading order. */
  transcription: string;
  /** What the image shows, as long as it needs. */
  description: string;
  /** Whether the reading was cut off (stop_reason !== "end_turn"). */
  cutOff: boolean;
  /** Whether tiling was used. */
  tiled?: boolean;
}

const READ_PHOTO_INSTRUCTIONS = `Read this photo in full for a coach's long-term notes about the person who sent it.

1. TRANSCRIPTION: transcribe every line of readable text verbatim, in reading order, preserving structure (headings, numbering, columns, indentation). Do not paraphrase or summarize. Mark any part you cannot read as [unreadable]. If there's no text, say "(no readable text)".
2. DESCRIPTION: what the image shows, in as much detail as it warrants. A simple selfie needs a line; a table of contents, a schedule, or handwritten notes need every item listed.

Return your answer in exactly this format:
TRANSCRIPTION:
<the text>

DESCRIPTION:
<the description>`;

const READ_TILE_INSTRUCTIONS = `Transcribe every line of readable text in this tile of a larger image, verbatim, in reading order. Preserve structure (headings, numbering, columns). Do not paraphrase or summarize. Mark any part you cannot read as [unreadable]. If there's no text, say "(no readable text)". Return only the transcription, nothing else.`;

/** How many lines of text in a transcription suggest the image is dense enough to tile. */
const DENSE_LINE_THRESHOLD = 15;
/** Tile size in pixels (each tile is this × this, overlapping by 25%). */
const TILE_SIZE = 1200;
/** Overlap between tiles as a fraction. */
const TILE_OVERLAP = 0.25;

function parseResponse(text: string): { transcription: string; description: string } {
  const transMatch = text.match(/TRANSCRIPTION:\s*([\s\S]*?)(?=\nDESCRIPTION:)/);
  const descMatch = text.match(/DESCRIPTION:\s*([\s\S]*?)$/);
  return {
    transcription: (transMatch?.[1] ?? "").trim(),
    description: (descMatch?.[1] ?? text).trim(),
  };
}

/** Count non-empty lines in a transcription to judge density. */
function lineCount(text: string): number {
  return text.split("\n").filter((l) => l.trim()).length;
}

export function createFileReader(model: ClaudeModel): FileReader {
  /** Single-image read (the downscaled 1568px version or one tile). */
  async function readSingle(
    image: ClaudeImage,
    system: string,
    caption?: string,
  ): Promise<{ text: string; cutOff: boolean }> {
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
    return {
      text: response.content.find((b) => b.type === "text")?.text ?? "",
      cutOff: response.stopReason !== "end_turn",
    };
  }

  /** Cut an image into overlapping tiles and read each one. */
  async function readTiled(originalBytes: Uint8Array, caption?: string): Promise<{ transcription: string; description: string }> {
    const sharp = (await import("sharp")).default;
    const meta = await sharp(Buffer.from(originalBytes)).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) return { transcription: "(could not read image dimensions)", description: "" };

    const step = Math.round(TILE_SIZE * (1 - TILE_OVERLAP));
    const tiles: { left: number; top: number; width: number; height: number }[] = [];
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        tiles.push({
          left: x,
          top: y,
          width: Math.min(TILE_SIZE, w - x),
          height: Math.min(TILE_SIZE, h - y),
        });
      }
    }

    const transcriptions: string[] = [];
    for (const tile of tiles) {
      const buf = await sharp(Buffer.from(originalBytes))
        .extract(tile)
        .jpeg({ quality: 90 })
        .toBuffer();
      const image: ClaudeImage = { mediaType: "image/jpeg", data: buf.toString("base64"), format: "jpeg" };
      try {
        const { text } = await readSingle(image, READ_TILE_INSTRUCTIONS, caption);
        const trimmed = text.trim();
        if (trimmed && trimmed !== "(no readable text)") transcriptions.push(trimmed);
      } catch {
        transcriptions.push("[unreadable tile]");
      }
    }

    // Deduplicate overlapping lines (simple: keep unique lines in order)
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const chunk of transcriptions) {
      for (const line of chunk.split("\n")) {
        const key = line.trim().toLowerCase();
        if (key && !seen.has(key)) {
          seen.add(key);
          merged.push(line);
        }
      }
    }

    return {
      transcription: merged.join("\n") || "(no readable text)",
      description: `Dense image read in ${tiles.length} overlapping tiles at full resolution`,
    };
  }

  return {
    async readPhoto(image, caption, originalBytes) {
      try {
        // First pass: read the downscaled image
        const first = await readSingle(image, READ_PHOTO_INSTRUCTIONS, caption);

        if (first.cutOff) {
          // Cut off: retry in tiles if we have the original, not with the same call
          if (originalBytes) {
            const tiled = await readTiled(originalBytes, caption);
            return { ...tiled, cutOff: false, tiled: true };
          }
          // No original bytes: return what we got, flagged
          const parsed = parseResponse(first.text);
          return { ...parsed, cutOff: true };
        }

        const parsed = parseResponse(first.text);

        // Dense image: re-read in tiles at full resolution for completeness
        if (originalBytes && lineCount(parsed.transcription) >= DENSE_LINE_THRESHOLD) {
          const tiled = await readTiled(originalBytes, caption);
          // Keep the first pass's description (it saw the whole image); use tiled transcription
          return {
            transcription: tiled.transcription,
            description: parsed.description,
            cutOff: false,
            tiled: true,
          };
        }

        return { ...parsed, cutOff: false };
      } catch {
        return { transcription: "", description: "", cutOff: false };
      }
    },

    async readDocumentPage(text, page) {
      return { heading: `Page ${page}`, text: text.trim() };
    },
  };
}
