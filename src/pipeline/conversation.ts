import type { Message } from "../db/schema.js";
import type { ReadDocument } from "../media/documents.js";
import type { ClaudeImage } from "../media/images.js";
import type { Watched } from "../video/gemini.js";

/**
 * #16: one reply at a time per tester. Each tester has a line: the texts waiting for a reply,
 * whether a draft is running, and their last typing signal from Sendblue. A text that arrives
 * while a draft runs interrupts it; the running reply then answers everything together.
 *
 * Kept in the app's memory, so each environment runs one app instance (docs/reference.md).
 */

/** How long a ready reply waits while they're typing, at most, per hold. */
export const TYPING_HOLD_MS = 30_000;
/** A "typing" signal older than this is ignored (a stuck signal never holds a reply). */
export const TYPING_FRESH_MS = 60_000;

/** A text's photo, voice note or document, made ready for the coach. */
export interface PreparedMedia {
  transcript?: string;
  image?: ClaudeImage;
  /** #163: a document, read (or why it couldn't be). */
  document?: ReadDocument;
  /** #163: a video as Gemini watched it, or that it couldn't be watched. */
  video?: Watched | { unwatched: true };
  /** #163: the file never reached us (over the size cap), so the coach says so. */
  tooBig?: boolean;
  /** #481: what the file step learned, handed along so no later step looks back at the text's stored row. */
  fileId?: string;
  /** The kind after correction: image, document, audio, video (or other). */
  kind?: string;
  mediaKey?: string;
  mediaContentType?: string;
  /** The one-line description, also written to the text's row. */
  description?: string;
}

/** One stored text waiting for (or covered by) the reply being written. */
export interface PendingText {
  inbound: Message;
  /** Media copy and transcription, started when the text arrived. */
  prepared: Promise<PreparedMedia | undefined>;
  timings: Record<string, string | number>;
  errors: string[];
  /** The typing bubble sent for this text. */
  typing: Promise<void>;
  /** #381: what a reply to this text had already done when the app restarted mid-reply (picked up afterwards). */
  done?: string[];
}

export class ReplyLine {
  /** A draft (or its send) is running for this tester. */
  running = false;
  /** Texts that arrived since the running draft took its batch. */
  pending: PendingText[] = [];
  /** They texted again since the current draft began. */
  interrupted = false;
  /** "stop" or "reset": drop what's being written and send nothing for it. */
  cancelled = false;
  /** Texts that were waiting when "stop" or "reset" came in: dropped with the draft, never answered. */
  cancelledPending: PendingText[] = [];
  typing?: { on: boolean; at: number };
  private abort = new AbortController();
  private wakers = new Set<() => void>();

  /** A fresh signal for the draft about to start. */
  startDraft(): AbortSignal {
    this.interrupted = false;
    this.abort = new AbortController();
    return this.abort.signal;
  }

  /** A text arrived (or a cancel): flag the running draft, cut off its Claude call, end any wait. */
  interrupt(): void {
    this.interrupted = true;
    this.abort.abort();
    this.wake();
  }

  /** Ends any wait early (a text, a typing change, a cancel). */
  wake(): void {
    for (const w of this.wakers) w();
    this.wakers.clear();
  }

  /** Resolves after `ms`, or sooner when woken. */
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.wakers.add(done);
    });
  }
}

export interface ReplyLinesOptions {
  /** Longest hold while they type; 0 turns the hold off (TYPING_HOLD_SECONDS). */
  holdMs?: number;
  /** How long a "typing" signal counts without a fresh one. */
  freshMs?: number;
  /**
   * #132: grace before a ready reply goes out, and again after a hold ends on "stopped". Defaults to 0
   * (off) so tests run at full speed; the app passes REPLY_GRACE_SECONDS through wiring.
   */
  graceMs?: number;
  /** Real time in ms (tests can move it). */
  nowMs?: () => number;
}

/** Every tester's line, for one app. */
export class ReplyLines {
  readonly holdMs: number;
  readonly freshMs: number;
  readonly graceMs: number;
  readonly nowMs: () => number;
  private lines = new Map<string, ReplyLine>();
  /** #381: ids of the texts this app is handling right now, so the pick-up sweep leaves them alone. */
  readonly handling = new Set<string>();

  constructor(opts: ReplyLinesOptions = {}) {
    this.holdMs = opts.holdMs ?? TYPING_HOLD_MS;
    this.freshMs = opts.freshMs ?? TYPING_FRESH_MS;
    this.graceMs = opts.graceMs ?? 0;
    this.nowMs = opts.nowMs ?? Date.now;
  }

  line(phone: string): ReplyLine {
    let line = this.lines.get(phone);
    if (!line) {
      line = new ReplyLine();
      this.lines.set(phone, line);
    }
    return line;
  }

  /** A typing signal from Sendblue: remembered, and it ends a hold when they stop. */
  typing(phone: string, isTyping: boolean): void {
    const line = this.line(phone);
    line.typing = { on: isTyping, at: this.nowMs() };
    line.wake();
  }

  /** #312: a reply to them is being written (or sent) right now. */
  isReplying(phone: string): boolean {
    return Boolean(this.lines.get(phone)?.running);
  }

  /** They're typing now: a fresh "typing" with no "stopped" since. */
  isTyping(phone: string): boolean {
    const t = this.lines.get(phone)?.typing;
    return Boolean(t?.on && this.nowMs() - t.at < this.freshMs);
  }

  /** "stop" or "reset": whatever is being written for them is dropped unsent. */
  cancel(phone: string): void {
    const line = this.lines.get(phone);
    if (!line?.running) return;
    line.cancelled = true;
    // Texts already waiting came before the stop: they're dropped too (texts after it are answered as usual).
    line.cancelledPending.push(...line.pending.splice(0));
    line.interrupt();
  }
}
