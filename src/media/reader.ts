import type Anthropic from "@anthropic-ai/sdk";
import type { ClaudeModel } from "../claude/replier.js";
import type { ClaudeImage } from "./images.js";

/**
 * #411: full photo reading — verbatim text transcription plus a description as long as the
 * image warrants. Replaces the 25-word one-liner for file chunks (the one-liner stays as the
 * summary in the files table).
 */

export interface FileReader {
  /** Read a photo in full: verbatim text transcription + description. Never throws. */
  readPhoto(image: ClaudeImage, caption?: string): Promise<ReadResult>;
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
}

const READ_PHOTO_INSTRUCTIONS = `Read this photo in full for a coach's long-term notes about the person who sent it.

1. TRANSCRIPTION: every piece of readable text in the image, in reading order, preserving structure (headings, numbering, columns). If there's no text, say "(no readable text)".
2. DESCRIPTION: what the image shows, in as much detail as it warrants. A simple selfie needs a line; a table of contents, a schedule, or handwritten notes need every item listed.

Return your answer in exactly this format:
TRANSCRIPTION:
<the text>

DESCRIPTION:
<the description>`;

export function createFileReader(model: ClaudeModel): FileReader {
  return {
    async readPhoto(image, caption) {
      try {
        const response = await model.create({
          system: [{ type: "text", text: READ_PHOTO_INSTRUCTIONS }],
          messages: [{
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } },
              { type: "text", text: caption?.trim() ? `Their caption: ${caption.trim()}` : "No caption." },
            ],
          }],
          tools: [],
          toolChoice: "none",
        });
        const text = response.content.find((b) => b.type === "text")?.text ?? "";
        const cutOff = response.stopReason !== "end_turn";
        const transMatch = text.match(/TRANSCRIPTION:\s*([\s\S]*?)(?=\nDESCRIPTION:)/);
        const descMatch = text.match(/DESCRIPTION:\s*([\s\S]*?)$/);
        return {
          transcription: (transMatch?.[1] ?? "").trim(),
          description: (descMatch?.[1] ?? text).trim(),
          cutOff,
        };
      } catch {
        return { transcription: "", description: "", cutOff: false };
      }
    },

    async readDocumentPage(text, page) {
      return { heading: `Page ${page}`, text: text.trim() };
    },
  };
}
