import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GoogleGenAI } from "@google/genai";

const run = promisify(execFile);

/**
 * #282: onboarding-call recordings (30 to 45 minutes or more), transcribed by Gemini's transcription model with
 * speakers labeled. Voice notes stay on Speaches. Behind an interface: tests use a fake.
 */
export interface RecordingTranscriber {
  /** The whole recording's transcript, pieces joined in order. `onPiece` reports progress as pieces finish. */
  transcribe(audio: Uint8Array, onPiece?: (done: number, total: number) => void): Promise<string>;
}

/** Gemini transcribes up to 30 minutes per request with speaker labels; 25 leaves room. */
export const PIECE_SECONDS = 25 * 60;

/** Cuts a recording (audio or video) into mono AAC pieces of at most `seconds` each, in order. */
export type AudioSplitter = (recording: Uint8Array, seconds: number) => Promise<Uint8Array[]>;

/** System ffmpeg (a Railway apt package, as for voice notes): drops any video, re-encodes small, cuts by time. */
export const ffmpegSplit: AudioSplitter = async (recording, seconds) => {
  const dir = await mkdtemp(join(tmpdir(), "zoh-call-"));
  try {
    const input = join(dir, "in");
    await writeFile(input, recording);
    await run("ffmpeg", ["-v", "error", "-i", input, "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "48k", "-f", "segment", "-segment_time", String(seconds), join(dir, "piece%03d.m4a")]);
    const names = (await readdir(dir)).filter((n) => n.startsWith("piece")).sort();
    return Promise.all(names.map(async (n) => new Uint8Array(await readFile(join(dir, n)))));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export function createGeminiRecordingTranscriber(opts: { apiKey: string; model: string; split?: AudioSplitter }): RecordingTranscriber {
  // v1beta: the SDK defaults to v1, which rejects audioTranscriptionConfig ("Cannot find field").
  const ai = new GoogleGenAI({ apiKey: opts.apiKey, httpOptions: { apiVersion: "v1beta" } });
  const split = opts.split ?? ffmpegSplit;
  return {
    async transcribe(audio, onPiece) {
      const pieces = await split(audio, PIECE_SECONDS);
      if (pieces.length === 0) throw new Error("The recording has no audio");
      let done = 0;
      onPiece?.(0, pieces.length);
      // All pieces at once: a 45-minute call is two requests side by side, not one after the other.
      const texts = await Promise.all(
        pieces.map(async (piece) => {
          const response = await ai.models.generateContent({
            model: opts.model,
            contents: [{ role: "user", parts: [{ inlineData: { mimeType: "audio/mp4", data: Buffer.from(piece).toString("base64") } }] }],
            config: { audioTranscriptionConfig: { diarization: true, languageCodes: ["en-US"] } },
          });
          // One part per turn; the speaker is only on audioTranscription (response.text drops it and runs turns together).
          const text = (response.candidates?.[0]?.content?.parts ?? [])
            .flatMap(({ audioTranscription: t }) => (t?.text?.trim() ? [t.speakerLabel ? `[${t.speakerLabel}] ${t.text.trim()}` : t.text.trim()] : []))
            .join("\n");
          if (!text) throw new Error("Gemini returned no transcript for a piece");
          onPiece?.(++done, pieces.length);
          return text;
        }),
      );
      // Speaker labels restart in each piece: say where one ends so the notes don't mix them up.
      return texts.length === 1 ? texts[0]! : texts.map((t, i) => `[Part ${i + 1} of ${texts.length}]\n${t}`).join("\n\n");
    },
  };
}
