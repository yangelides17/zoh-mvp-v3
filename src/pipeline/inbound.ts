import { randomBytes } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { DraftDroppedError, NoReplyTextError, THINKING_TOTAL_CHARS, type DroppedDraft, type Turn, type Replier, type ToolCallRecord, type WebActivity } from "../claude/replier.js";
import { ReplyLines, type PendingText, type PreparedMedia, type ReplyLine } from "./conversation.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import type { Db } from "../db/client.js";
import { claimUnanswered, insertOutbound, mergeTimings, unansweredInbound, updateMessage } from "../db/messages.js";
import { coachHistory } from "../memory/context.js";
import { checkpoints, consoleMessages, messages, scheduleEntries, type Message, type Tester } from "../db/schema.js";
import { heicToJpeg, prepareImageForClaude, sniffImageFormat, type ClaudeImage } from "../media/images.js";
import type { MediaDescriber } from "../memory/describe.js";
import { MAX_DOCUMENT_PAGES, readDocument, type ReadDocument } from "../media/documents.js";
import type { AudioRewrapper } from "../media/rewrap.js";
import { todaysStepLine } from "../coach/state.js";
import { MAX_WATCH_SECONDS, VideoWatchError, type VideoWatcher, type Watched } from "../video/gemini.js";
import { extensionOf, MAX_MEDIA_BYTES, MediaTooBigError, mediaKind, type DownloadedMedia, type MediaFetcher, type MediaStore } from "../media/storage.js";
import type { SendblueClient } from "../sendblue/client.js";
import type { Transcriber } from "../transcription/speaches.js";
import { isAllowed } from "../config.js";
import { safeError } from "../errors.js";
import { alertFailure, alertGaps, alertTextedAfterStop, alertWaitingForCall } from "../console/alerts.js";
import { closeRequest, doneLine, releaseRequest, requestsClaimed } from "../console/requests.js";
import { devCommandOffReply, isJumpText, isOptOutText, isResetText, optOut, optOutWordConfirmation } from "../testers/commands.js";
import { mightBeCheckpointCommand, parseCheckpointCommand } from "../checkpoint/commands.js";
import { saveCheckpoint, loadCheckpoint, clockReal, checkpointStatus, listCheckpoints } from "../checkpoint/operations.js";
import { aheadBy, jumpSettled, onTesterClock, testerNow } from "../testers/clock.js";
import { getOrCreateTester, getTester, resetTester, updateTester } from "../testers/testers.js";
import { isBlocked } from "../testers/blocked.js";
import { envReply, ownsNumber, type AppEnv, type BuildInfo, type Routing } from "../testers/env.js";

export type Logger = Pick<FastifyBaseLogger, "info" | "warn" | "error" | "debug">;

/** #301: 8-char hex ID for linking a reply's message, panel and log lines. */
export const turnId = () => randomBytes(4).toString("hex");

/** Sent when Claude has nothing to say even after a retry, or isn't configured. */
export const FALLBACK_REPLY = "Got it";

/** Sent when the reply still fails after every retry (Claude down, timeouts, an app error). */
export const SYSTEM_DOWN_REPLY =
  "We're very sorry, the system is down at the moment and our team is on it. Please give us some time to fix it and come back later.";

/** Waits before each retry of a failed reply; its length is the number of retries. */
export const RETRY_DELAYS_MS = [2_000, 5_000];

export interface PipelineDeps {
  db: Db;
  log: Logger;
  allowedNumbers: string[];
  /** Dev accounts: test users who can text "reset". */
  devNumbers: string[];
  /** Whether dev accounts' "reset" and "jump" work here (DEV_COMMANDS); on when missing (tests, the eval). */
  devCommands?: boolean;
  /** Staging and production (#82): which app this is; production when missing. */
  appEnv?: AppEnv;
  /** The release and commit this app runs, for "env". */
  build?: BuildInfo;
  typingIndicator: boolean;
  sendblue?: SendblueClient;
  /** The coach (src/coach); missing when ANTHROPIC_API_KEY isn't set. */
  replier?: Replier;
  media?: MediaStore;
  transcriber?: Transcriber;
  /** #185: rewraps iPhone voice notes so Chrome plays them; missing: kept as .caf. */
  rewrapper?: AudioRewrapper;
  /** #163: watches videos (Gemini); missing when GEMINI_API_KEY isn't set: the coach is told it can't watch them. */
  watcher?: VideoWatcher;
  fetchMedia: MediaFetcher;
  /** Describes photos as they arrive, for coach memory; missing when Claude isn't configured. */
  describer?: MediaDescriber;
  /** #411: full photo reader for file chunks; missing when Claude isn't configured. */
  fileReader?: import("../media/reader.js").FileReader;
  now?: () => Date;
  /** Defaults to RETRY_DELAYS_MS; tests pass zeros. */
  retryDelaysMs?: number[];
  /**
   * #344: once the retries are spent, one more try that allows gaps in ZOH's context, before the system-down reply.
   * On through wiring; off in tests, so a broken read fails loudly.
   */
  allowGaps?: boolean;
  /** #16: every tester's reply line (one draft at a time, typing holds); the app makes one. */
  lines?: ReplyLines;
  /** #163: a video or document still being read this long after it arrived gets a holding text; off when missing (tests, the eval). */
  holdingAfterMs?: number;
}

/**
 * #163: when the holding text goes for a video or document they sent. #162 (Yanni, Nov 16): at once, like the status
 * texts, rather than after 10 seconds.
 */
export const HOLDING_AFTER_MS = 0;

/** #162: what ZOH says the moment it starts something slow; fixed, so it goes at once with no Claude call. */
export const STATUS_TEXTS: Record<Exclude<WebActivity, "thinking">, string> = { search: "looking that up 🔎", reading: "reading it now 📖", watching: "watching it now 👀" };

export const HOLDING_TEXTS = { video: STATUS_TEXTS.watching, document: STATUS_TEXTS.reading } as const;
/** #162: status texts per reply, the holding text for a file they sent included. */
export const MAX_STATUS_TEXTS = 2;

/** #162: what a reply looked up, kept in its timings (and the reply's own) for the console's cost line. */
export const LOOKUP_TIMINGS = ["web_searches", "web_pages", "video_watches"] as const;
/** #162: the record of what a reply looked up is cut here, so a runaway reply can't bloat the row. */
const LOOKUPS_MAX_CHARS = 4_000;

/**
 * Sends the holding text for a video or document still being read, unless "stop" or "reset" came in
 * meanwhile. Recorded with `holding` in its timings, so it's never counted as one of ZOH's texts since the proof.
 */
async function sendHolding(deps: PipelineDeps, sendblue: SendblueClient, tester: Tester, inbound: Message, timings: Record<string, string | number>): Promise<void> {
  const line = linesOf(deps).line(inbound.contactNumber);
  if (line.cancelled || line.cancelledPending.some((p) => p.inbound.id === inbound.id)) return;
  // Known once it's downloaded; before that, from the link (a slow download is a big file).
  const kind = String(timings.media_kind ?? mediaKind(undefined, inbound.mediaUrl ?? ""));
  if (kind === "image" || kind === "audio") return;
  const activity: WebActivity = kind === "video" ? "watching" : "reading";
  // #162: it counts toward the reply's status texts, so the coach's own watch or read doesn't say it again.
  timings.holding_kind = activity;
  await sendStatus(deps, sendblue, tester, inbound, STATUS_TEXTS[activity]);
  timings.holding_sent_at = (deps.now ?? (() => new Date()))().toISOString();
}

/**
 * #162: a status text ("looking that up 🔎"), or #163's holding text: sent and recorded with `holding` in its timings,
 * so it's never one of ZOH's real texts in its state, then the typing bubble again for the real reply.
 */
async function sendStatus(deps: PipelineDeps, sendblue: SendblueClient, tester: Tester, inbound: Message, content: string): Promise<void> {
  const sent = await sendblue.sendMessage({ number: inbound.contactNumber, content });
  const at = (deps.now ?? (() => new Date()))();
  await insertOutbound(deps.db, {
    contactNumber: inbound.contactNumber,
    lineNumber: inbound.lineNumber,
    content,
    sendblueHandle: sent.messageHandle ?? null,
    status: sent.status ?? null,
    inReplyTo: inbound.id,
    sentAt: testerNow(tester, at),
    createdAt: onTesterClock(tester, testerNow(tester, at)),
    timings: { holding: 1 },
    raw: sent.raw as object,
  });
  // A sent text ends the typing bubble: show it again while the real reply is written.
  if (deps.typingIndicator) await sendblue.sendTypingIndicator(inbound.contactNumber, "start");
}

/** Lines for pipelines built without one (direct callers in tests): one per pipeline object. */
const defaultLines = new WeakMap<object, ReplyLines>();

/** The pipeline's reply lines (#16). */
export function linesOf(deps: PipelineDeps): ReplyLines {
  if (deps.lines) return deps.lines;
  let lines = defaultLines.get(deps);
  if (!lines) {
    lines = new ReplyLines();
    defaultLines.set(deps, lines);
  }
  return lines;
}

/**
 * Handles one stored inbound message: tester lookup and commands ("stop", "reset"),
 * typing indicator, media copy and transcription, a reply from the coach (or the fallback), then the send.
 */
export async function processInbound(deps: PipelineDeps, stored: Message): Promise<void> {
  // #381: while it's handled here the pick-up sweep leaves it alone (a text waiting on a running reply is covered by the line).
  const { handling } = linesOf(deps);
  handling.add(stored.id);
  try {
    await handleInbound(deps, stored);
  } finally {
    handling.delete(stored.id);
  }
}

async function handleInbound(deps: PipelineDeps, stored: Message): Promise<void> {
  const now = deps.now ?? (() => new Date());
  let inbound = stored;
  const { db, log } = deps;
  const tid = turnId();
  const ctx = { messageId: inbound.id, contact: maskNumber(inbound.contactNumber), turn_id: tid };
  const started = now();
  const timings: Record<string, string | number> = { processing_started_at: started.toISOString(), turn_id: tid };
  const errors: string[] = [];

  if (!isAllowed(deps.allowedNumbers, inbound.contactNumber)) {
    log.info(ctx, "Sender is not on ALLOWED_NUMBERS; stored without replying");
    await updateMessage(db, inbound.id, { status: "RECEIVED_NOT_ALLOWED" });
    return;
  }
  // #82: the webhook already drops the other app's texts; a switch that landed since then wins.
  if (!(await ownsNumber(db, routingOf(deps), inbound.contactNumber))) {
    log.info({ messageId: inbound.id }, "Number moved to the other app before the reply; not answering");
    await updateMessage(db, inbound.id, { status: "RECEIVED_OTHER_APP" });
    return;
  }

  // #432: blocked (and deleted) between the webhook and here: no tester is made again, nothing is answered.
  if (await isBlocked(db, inbound.contactNumber)) {
    log.info({ messageId: inbound.id }, "Number was blocked before the reply; not answering");
    return;
  }

  // 0. Who's texting, and the commands that never depend on the model.
  const commands = await runCommands(deps, inbound);
  if (commands.handled) return;
  const tester = commands.tester;
  inbound = commands.inbound;
  // #301: structured log.
  log.info({ event: "reply.received", turn_id: tid, contact: maskNumber(inbound.contactNumber), inbound_id: inbound.id }, "reply.received");

  if (!deps.sendblue) {
    log.warn(ctx, "Sendblue keys are not configured; cannot reply");
    return;
  }
  const sendblue = deps.sendblue;

  // 1. Typing bubble right away; don't wait on it.
  let typing: Promise<void> = Promise.resolve();
  if (deps.typingIndicator) {
    typing = sendblue.sendTypingIndicator(inbound.contactNumber, "start").then((ok) => {
      timings.typing_sent_at = now().toISOString();
      timings.typing_ok = ok ? 1 : 0;
    });
  }

  // 2. Media: keep a private copy; transcribe voice notes. Started now, so a draft waits for it rather than starting without it.
  const handled = prepareMedia(deps, tester, inbound, timings, errors);
  // #163: a video or document still being read after a while gets one "watching it now" first.
  let holding: Promise<void> = Promise.resolve();
  const hold = () => {
    holding = sendHolding(deps, sendblue, tester, inbound, timings).catch((err: unknown) => {
      log.error({ ...ctx, err: safeError(err) }, "Sending the holding text failed");
    });
  };
  // #162: no delay means at once, never racing a quick download.
  if (inbound.mediaUrl && deps.holdingAfterMs === 0) hold();
  const timer = inbound.mediaUrl && deps.holdingAfterMs ? setTimeout(hold, deps.holdingAfterMs) : undefined;
  const prepared = handled.then(async (media) => {
    clearTimeout(timer);
    await holding;
    return media;
  });

  // #381: picked up after a restart: what the interrupted reply had already done is handed on, like a dropped draft's.
  const done = savedActions(inbound);

  // 3. #16: one reply at a time per tester. A draft already running for them is interrupted and answers this text too.
  const line = linesOf(deps).line(inbound.contactNumber);
  // #381: earlier texts of theirs that a restart left unanswered join this reply, so they get one answer to everything.
  // Only when nothing is being written for them: then whatever this app holds of theirs is in `handling`.
  if (!line.running) line.pending.push(...(await lostTexts(deps, tester, inbound)));
  line.pending.push({ inbound, prepared, timings, errors, typing, ...(done.length ? { done } : {}) });
  if (line.running) {
    log.info(ctx, "They texted again before the reply went out; one reply will answer both");
    line.interrupt();
    return;
  }
  line.running = true;
  try {
    await answerLine(deps, line, tester, sendblue);
  } catch (err) {
    line.running = false;
    throw err;
  }
}

/** The tester's own clock for stamping and the coach: real time, unless a dev account has jumped ahead (#14). */
function clockFor(deps: PipelineDeps, tester: Tester): () => Date {
  const now = deps.now ?? (() => new Date());
  return () => testerNow(tester, now());
}

/**
 * #16: writes and sends replies for a tester until no text is waiting. Each round takes every
 * text that has arrived, drafts one reply to all of them, holds it while they're typing, then
 * sends. A text that lands before the send drops the draft (what it did is handed on) and the
 * next round answers everything together. "stop" and "reset" drop it with nothing sent.
 */
async function answerLine(deps: PipelineDeps, line: ReplyLine, first: Tester, sendblue: SendblueClient): Promise<void> {
  const { db, log } = deps;
  const lines = linesOf(deps);
  let batch: PendingText[] = [];
  let dropped: DroppedDraft = { actions: [] };
  let draftsDropped = 0;
  /** #162: the status texts sent for the reply being written, across its redrafts (one per kind, at most two). */
  let status = new Set<WebActivity>();
  /** #169: team requests this reply has claimed, across its redrafts: closed once it's sent, handed back if it isn't. */
  let claimed: string[] = [];
  for (;;) {
    if (line.cancelled) {
      await releaseClaims(db, claimed);
      claimed = [];
      for (const p of [...batch, ...line.cancelledPending.splice(0)]) {
        await mergeTimings(db, p.inbound.id, { ...p.timings, reply_dropped: "stop_or_reset" });
        await updateMessage(db, p.inbound.id, { status: "REPLY_DROPPED", error: null });
      }
      batch = [];
      dropped = { actions: [] };
      draftsDropped = 0;
      status = new Set();
      line.cancelled = false;
    }
    const arrived = line.pending.splice(0);
    for (const p of arrived) if (p.done) dropped = mergeDropped(dropped, { actions: p.done.filter((a) => !dropped.actions.includes(a)) });
    batch.push(...arrived);
    if (batch.length === 0) {
      // Synchronously, so a text arriving next starts its own round rather than waiting on this one.
      line.running = false;
      return;
    }
    const signal = line.startDraft();
    const latest = batch.at(-1)!;
    const ctx = { messageId: latest.inbound.id, contact: maskNumber(latest.inbound.contactNumber) };
    const media = await Promise.all(batch.map((p) => p.prepared));
    if (line.interrupted) continue;
    // Fresh each round: a dropped draft may already have saved answers or moved them on.
    const tester = (await getTester(db, first.id)) ?? first;
    // #162: a holding text already sent for a file they sent counts as that kind's status text.
    for (const p of batch) if (p.timings.holding_kind) status.add(p.timings.holding_kind as WebActivity);
    const nows: Date[] = [];
    const outcome = await draftReply(deps, line, tester, batch, media, dropped, signal, status, { nows, carrying: claimed });
    for (const r of await requestsClaimed(db, tester.id, { at: nows })) if (!claimed.includes(r.id)) claimed.push(r.id);
    if (outcome.kind === "dropped") {
      dropped = mergeDropped(dropped, outcome.draft);
      draftsDropped++;
      log.info({ ...ctx, actions: outcome.draft.actions.length }, "Draft dropped: they texted again before it was sent");
      continue;
    }
    await waitBeforeSend(lines, line, latest);
    if (line.cancelled) continue;
    if (line.interrupted || line.pending.length) {
      // #132: what it saved stays saved; the redraft is told it and the unsent words, so it doesn't redo them.
      dropped = { ...mergeDropped(dropped, { actions: outcome.actions }), text: outcome.text };
      draftsDropped++;
      log.info({ ...ctx, actions: outcome.actions.length }, "Draft dropped before sending: they texted again");
      continue;
    }
    if (draftsDropped) latest.timings.drafts_dropped = draftsDropped;
    if (batch.length > 1) latest.timings.texts_answered = batch.length;
    // #301: trigger — which inbound text(s) this reply answers.
    latest.timings.trigger = JSON.stringify({ kind: "reply", inboundIds: batch.map((p) => p.inbound.id) });
    const reply = await sendReply(deps, tester, sendblue, batch, media, outcome.text);
    // #169: what this reply carried counts only once it's sent, and only in the coach's own words.
    // #344: a reply written with gaps may not have seen the founders' due texts, so none count as carried in it.
    if (reply && outcome.fromCoach) await closeClaims(db, claimed, reply, outcome.gaps ? undefined : tester);
    else await releaseClaims(db, claimed);
    claimed = [];
    batch = [];
    dropped = { actions: [] };
    draftsDropped = 0;
    status = new Set();
  }
}

/** A text's photo, voice note or document made ready for the coach; a failure is kept with the text, never thrown. */
function prepareMedia(deps: PipelineDeps, tester: Tester, inbound: Message, timings: Record<string, string | number>, errors: string[]): Promise<PreparedMedia | undefined> {
  if (!inbound.mediaUrl) return Promise.resolve(undefined);
  return handleMedia(deps, tester, inbound, timings).catch((err: unknown) => {
    errors.push(`media: ${errorMessage(err)}`);
    deps.log.error({ messageId: inbound.id, contact: maskNumber(inbound.contactNumber), err: safeError(err) }, "Media handling failed");
    return undefined;
  });
}

/**
 * #381: this person's earlier texts that never got their reply (the app restarted mid-reply), taken for the reply
 * about to be written. Each is taken once: one the sweep already has, or whose reply may have gone out, stays put.
 */
async function lostTexts(deps: PipelineDeps, tester: Tester, inbound: Message): Promise<PendingText[]> {
  const { handling } = linesOf(deps);
  const at = (deps.now ?? (() => new Date()))();
  const lost: PendingText[] = [];
  for (const row of await unansweredInbound(deps.db, inbound.contactNumber)) {
    if (row.id === inbound.id || handling.has(row.id)) continue;
    const text = await claimUnanswered(deps.db, row.id, at);
    if (!text) continue;
    const timings: Record<string, string | number> = { processing_started_at: at.toISOString() };
    const errors: string[] = [];
    const done = savedActions(text);
    lost.push({ inbound: text, prepared: prepareMedia(deps, tester, text, timings, errors), timings, errors, typing: Promise.resolve(), ...(done.length ? { done } : {}) });
  }
  return lost;
}

/** #381: the actions a reply to this text finished before the app restarted, kept with the text as they happened. */
function savedActions(inbound: Message): string[] {
  try {
    const saved: unknown = JSON.parse(String(inbound.timings.draft_actions ?? "[]"));
    return Array.isArray(saved) ? saved.filter((a): a is string => typeof a === "string") : [];
  } catch {
    return [];
  }
}

/** What every dropped draft of one reply did (#16), plus (#162) the links they found and videos they watched. */
function mergeDropped(had: DroppedDraft, more: DroppedDraft): DroppedDraft {
  const text = more.text ?? had.text;
  const found = [...(had.found ?? []), ...(more.found ?? [])];
  const watched = [...(had.watched ?? []), ...(more.watched ?? [])];
  return {
    actions: [...had.actions, ...more.actions],
    ...(text ? { text } : {}),
    ...(found.length ? { found } : {}),
    ...(watched.length ? { watched } : {}),
  };
}

/** #169: closes the requests a sent reply carried, linked to it, with a Done line for the founders. */
async function closeClaims(db: Db, ids: readonly string[], reply: SentReply, tester?: Tester): Promise<void> {
  const { at, message } = reply;
  for (const id of ids) {
    const [request] = await db.select().from(consoleMessages).where(eq(consoleMessages.id, id));
    if (!request) continue;
    await closeRequest(db, { request, status: "done", at, ...(message ? { messageId: message.id } : {}), line: doneLine(request.body, "in a reply", at) });
    // #392: its own scheduled text (an own-text request) rode in this reply, so it never goes out as well.
    await db
      .update(scheduleEntries)
      .set({ status: "sent", outcome: "carried in reply", messageId: message?.id, updatedAt: at })
      .where(and(eq(scheduleEntries.createdByRef, `request:${id}`), eq(scheduleEntries.status, "pending")));
  }
  // #334: mark pending founder entries (no exactText, due or past due) as sent — they rode in the reply.
  // #392: not a request's own text: that closes with its request (above), only when ZOH marked it carried.
  if (tester && message) {
    await db
      .update(scheduleEntries)
      .set({ status: "sent", outcome: "carried in reply", messageId: message.id, updatedAt: at })
      .where(and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.createdBy, "founder"),
        sql`${scheduleEntries.exactText} is null`,
        sql`(${scheduleEntries.createdByRef} is null or (${scheduleEntries.createdByRef} not like 'request:%' and ${scheduleEntries.createdByRef} not like 'suggestion:%'))`,
        eq(scheduleEntries.status, "pending"),
        lte(scheduleEntries.dueAt, at),
      ));
  }
}

/** #169: hands back the requests a reply claimed but didn't send (stopped, failed, or not the coach's words). */
async function releaseClaims(db: Db, ids: readonly string[]): Promise<void> {
  for (const id of ids) await releaseRequest(db, id);
}

/**
 * A finished draft carries the actions it took (#132), handed on if it's dropped before sending. `fromCoach`: the
 * coach wrote it (not the fallback or system-down text), so what it claimed is carried.
 */
type DraftOutcome = { kind: "text"; text: string; actions: string[]; fromCoach: boolean; gaps?: boolean } | { kind: "dropped"; draft: DroppedDraft };

/**
 * The reply text from the coach, or the fallback, with retries. Before the plan locks it reads the
 * whole conversation; after, two days plus memory. Interrupted (#16), it returns what the draft did instead.
 */
async function draftReply(
  deps: PipelineDeps,
  line: ReplyLine,
  tester: Tester,
  batch: PendingText[],
  media: (PreparedMedia | undefined)[],
  dropped: DroppedDraft,
  signal: AbortSignal,
  status: Set<WebActivity>,
  claims: { nows: Date[]; carrying: readonly string[] },
): Promise<DraftOutcome> {
  const { db, log } = deps;
  const now = deps.now ?? (() => new Date());
  const clock = clockFor(deps, tester);
  const latest = batch.at(-1)!;
  const { timings, errors } = latest;
  const ctx = { messageId: latest.inbound.id, contact: maskNumber(latest.inbound.contactNumber) };
  if (!deps.replier) {
    errors.push("claude: ANTHROPIC_API_KEY not configured");
    return { kind: "text", text: FALLBACK_REPLY, actions: [], fromCoach: false };
  }
  const replier = deps.replier;
  const sendblue = deps.sendblue;
  const interrupted = () => line.interrupted || line.cancelled;
  const current = new Map(batch.map((p, i) => [p.inbound.id, media[i] ?? {}]));
  const handedOn = dropped.actions.length || dropped.text || dropped.found?.length || dropped.watched?.length ? dropped : undefined;
  /** #162: status texts on their way; the reply waits for them, so it never arrives first. */
  const statusSends: Promise<void>[] = [];
  const onActivity = (kind: WebActivity) => {
    // #312: a design still running gets the typing bubble again, never a text (Yanni, Dec 4).
    if (kind === "thinking") {
      if (deps.typingIndicator && sendblue && !interrupted()) {
        sendblue.sendTypingIndicator(latest.inbound.contactNumber, "start").catch((err: unknown) => {
          log.warn({ ...ctx, err: safeError(err) }, "Showing the typing bubble again failed");
        });
      }
      return;
    }
    // One per kind and at most two per reply, redrafts included; none once they've texted again.
    if (!sendblue || status.has(kind) || status.size >= MAX_STATUS_TEXTS || interrupted()) return;
    status.add(kind);
    timings.status_texts = status.size;
    statusSends.push(
      sendStatus(deps, sendblue, tester, latest.inbound, STATUS_TEXTS[kind]).catch((err: unknown) => {
        log.error({ ...ctx, err: safeError(err) }, "Sending a status text failed");
      }),
    );
  };
  /** #162: a reply that has searched, opened a page or watched a video isn't retried (each try can take minutes). */
  let searched = false;
  /** #381: the writes that keep finished actions with their text, one after another. */
  let saving: Promise<void> = Promise.resolve();
  try {
    return await attempts();
  } finally {
    await Promise.all([...statusSends, saving]);
  }

  async function attempts(): Promise<DraftOutcome> {
  const claudeStart = now();
  /** Actions finished by this draft's attempts, so far. */
  const actions: string[] = [];
  const logTool = (line: string) => {
    timings.tools = (timings.tools ? `${timings.tools}\n${line}` : line).slice(0, LOOKUPS_MAX_CHARS);
  };
  const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  let replyText = FALLBACK_REPLY;
  let fromCoach = false;
  let emptyRetried = false;
  let failures = 0;
  /** #344: the retries are spent and this try allows gaps; what it went without. */
  let gapsTry = false;
  let missing: Map<string, string> | undefined;
  /** Says what a try went without, however it ended: sent, failed anyway, or dropped because they texted again. */
  const reportGaps = async (how: string) => {
    if (!missing) return;
    log.error({ ...ctx, missing: [...missing] }, `A reply's context had gaps; ${how}`);
    await alertGaps(db, tester.id, missing, how, now());
  };
  for (let attempt = 1; ; attempt++) {
    try {
      // Reloaded each attempt: a failed attempt may already have saved answers or moved the tester on.
      const fresh = (attempt > 1 && (await getTester(db, tester.id))) || tester;
      const history = await coachHistory(db, fresh, clock(), COACH_HISTORY_CAP);
      const turns = toTurns(history, current);
      const at = clock();
      claims.nows.push(at);
      replyText = await replier.reply({
        ...(gapsTry ? { onGaps: (m: Map<string, string>) => (missing = m) } : {}),
        tester: fresh,
        turns,
        now: at,
        ...(claims.carrying.length ? { carrying: claims.carrying } : {}),
        messageId: latest.inbound.id,
        interrupted,
        signal,
        // #300: every tool it called, done or refused, kept with their text, so a step that didn't happen can be read.
        onAction: (a) => {
          actions.push(a);
          logTool(a);
          // #381: kept with their text as it happens, so a reply picked up after a restart knows what's already done.
          saving = saving
            .then(() => mergeTimings(db, latest.inbound.id, { draft_actions: JSON.stringify([...dropped.actions, ...actions]) }))
            .catch((err: unknown) => log.error({ ...ctx, err: safeError(err) }, "Saving a finished action with their text failed"));
        },
        onRefusal: (r) => logTool(`refused ${r}`),
        onOptOut: () => (timings.opt_out_confirmation = 1),
        // #386: a tool that broke: kept with their text and the founders hear; they still get the coach's reply.
        onToolFailure: async (tool, err) => {
          // The cause only: a database error's own message holds the query's values (their words, among them).
          const why = safeError(err);
          errors.push(`tool ${tool}: ${why.message}`);
          log.error({ ...ctx, tool, err: why }, "A tool broke mid-reply; the coach was told and the reply goes on");
          await alertFailure(db, tester.id, `A tool broke mid-reply (${tool}); they still got ZOH's reply (${why.message.slice(0, 120)})`, now());
        },
        ...(handedOn ? { dropped: handedOn } : {}),
        // #200: media loads the proof rules; the parts it loaded are kept with the message, so a wrong pick can be traced.
        media: batch.some((p) => p.inbound.mediaUrl),
        onSections: (s) => (timings.coach_sections = s.join(",")),
        onMemory: (chars) => (timings.memory_chars = chars),
        // #308: each call's effort and why it stopped, in order ("max_tokens" is a cut-off).
        onCall: (c) => {
          timings.claude_effort = timings.claude_effort ? `${timings.claude_effort},${c.effort}` : c.effort;
          timings.claude_stop = timings.claude_stop ? `${timings.claude_stop},${c.stopReason}` : String(c.stopReason);
          // #301: thinking, 2K per call, 8K total.
          if (c.thinking) {
            const prev = String(timings.thinking ?? "");
            const sep = prev ? "---\n" : "";
            timings.thinking = (prev + sep + c.thinking).slice(0, THINKING_TOTAL_CHARS);
          }
          // #309: earlier reasoning the API found the conversation changed under: should stay at none.
          if (c.mismatches?.length) {
            timings.binding_mismatches = Number(timings.binding_mismatches ?? 0) + c.mismatches.length;
            log.warn({ ...ctx, mismatches: c.mismatches }, "Coach call: earlier reasoning no longer matched its conversation");
          }
          // #309: an app note the API turned down: this call was redone the old way ("not supported": until restart).
          if (c.notesRefused) log.warn({ ...ctx, notesRefused: c.notesRefused }, "Coach call: app note refused; redone the old way");
        },
        // #301: structured tool calls for the turn panel.
        onToolCall: (tc) => {
          const arr: ToolCallRecord[] = timings.tool_calls ? JSON.parse(String(timings.tool_calls)) as ToolCallRecord[] : [];
          arr.push(tc);
          timings.tool_calls = JSON.stringify(arr);
        },
        // #301: the first round's state sheet and whether it changed.
        onStateSheet: (sheet, changed) => {
          timings.state_sheet = sheet;
          if (changed) timings.state_sheet_changed = 1;
        },
        onActivity,
        // #162: what it searched, opened and watched, kept with their text (the eval's grader reads it too).
        onLookup: (l) => {
          const lines = timings.lookups ? `${timings.lookups}\n${l}` : l;
          timings.lookups = lines.slice(0, LOOKUPS_MAX_CHARS);
          // #301: memory pages opened, for the turn panel.
          if (l.startsWith("open_pages(") || l.startsWith("opened ")) {
            const prev = String(timings.memory_pages ?? "");
            const title = l.split("→")[0]?.trim() ?? l.slice(0, 60);
            timings.memory_pages = prev ? `${prev},${title}` : title;
          }
        },
        onUsage: (u) => {
          timings.claude_input_tokens = Number(timings.claude_input_tokens ?? 0) + u.input;
          timings.claude_cache_read_tokens = Number(timings.claude_cache_read_tokens ?? 0) + u.cacheRead;
          timings.claude_cache_write_tokens = Number(timings.claude_cache_write_tokens ?? 0) + u.cacheWrite;
          timings.claude_output_tokens = Number(timings.claude_output_tokens ?? 0) + u.output;
          // #162: for the console's cost line.
          for (const [key, n] of [["web_searches", u.searches], ["web_pages", u.fetches], ["video_watches", u.watches]] as const) {
            if (n) timings[key] = Number(timings[key] ?? 0) + n;
          }
          if (u.searches || u.fetches || u.watches) searched = true;
        },
      });
      fromCoach = true;
      break;
    } catch (err) {
      if (err instanceof DraftDroppedError || interrupted()) await reportGaps("that draft was dropped when they texted again");
      if (err instanceof DraftDroppedError) return { kind: "dropped", draft: err.draft };
      // Failed while they texted again: the next round tries with everything.
      if (interrupted()) return { kind: "dropped", draft: { actions: [] } };
      errors.push(`claude (attempt ${attempt}): ${errorMessage(err)}`);
      if (err instanceof NoReplyTextError) {
        // Nothing to say: once more, then treat it as a text that needed no real answer.
        if (!emptyRetried) {
          emptyRetried = true;
          log.warn({ ...ctx, err: safeError(err) }, "Claude returned no text; retrying");
          continue;
        }
        replyText = FALLBACK_REPLY;
        log.warn({ ...ctx, err: safeError(err) }, "Claude returned no text again; sending fallback");
        break;
      }
      const delay = searched ? undefined : delays[failures++];
      if (delay === undefined && deps.allowGaps && !gapsTry && !searched) {
        // #344: a background read may be what's broken: once more from their texts and whatever else loads.
        gapsTry = true;
        log.error({ ...ctx, err: safeError(err) }, "Claude reply failed after retries; trying once more with gaps allowed");
        continue;
      }
      if (delay === undefined) {
        replyText = SYSTEM_DOWN_REPLY;
        log.error({ ...ctx, err: safeError(err) }, "Claude reply failed after retries; sending the system-down reply");
        await alertFailure(db, tester.id, `The coach failed after retries; they got the system-down reply (${errorMessage(err).slice(0, 120)})`, now());
        break;
      }
      log.error({ ...ctx, err: safeError(err) }, "Claude reply failed; retrying");
      // A typing signal also wakes the line: keep waiting out the delay unless they actually texted (or stopped).
      const retryAt = Date.now() + delay;
      while (!interrupted() && Date.now() < retryAt) await line.wait(retryAt - Date.now());
      if (interrupted()) return { kind: "dropped", draft: { actions: [] } };
    }
  }
  await reportGaps(fromCoach ? "ZOH replied without it" : "the reply failed even so, and they got a stand-in text");
  timings.claude_ms = now().getTime() - claudeStart.getTime();
  return { kind: "text", text: replyText, actions, fromCoach, ...(missing ? { gaps: true } : {}) };
  }
}

/**
 * #132: before a ready reply goes out it waits a short grace for a late typing signal or another
 * text. Typing turns it into #16's hold; a hold that ends because they stopped typing gets one more
 * grace (a "stopped" often lands just before their text); a hold at the cap sends at once. A text or
 * "stop" ends the wait and the caller drops the draft. Bounded: each extra grace follows a new hold,
 * and each hold needs a fresh typing signal and is capped.
 */
async function waitBeforeSend(
  lines: ReplyLines,
  line: ReplyLine,
  latest: PendingText,
): Promise<void> {
  const phone = latest.inbound.contactNumber;
  const timings = latest.timings;
  let graceDue = true;
  for (;;) {
    if (line.cancelled || line.interrupted || line.pending.length) return;
    if (graceDue) {
      graceDue = false;
      const grace = await graceBeforeSend(lines, line, phone);
      if (grace) {
        timings.grace_ms = Number(timings.grace_ms ?? 0) + grace.ms;
        timings.graces = Number(timings.graces ?? 0) + 1;
        timings.grace_ended = grace.ended;
        if (grace.ended !== "typing") continue;
      }
    }
    const hold = await holdForTyping(lines, line, phone);
    if (!hold) return;
    timings.hold_ms = Number(timings.hold_ms ?? 0) + hold.ms;
    timings.holds = Number(timings.holds ?? 0) + 1;
    timings.hold_ended = hold.ended;
    if (hold.ended === "cap") return;
    if (hold.ended === "stopped") graceDue = true;
  }
}

/**
 * #132: waits `graceMs` unless they text, start typing or say "stop" first. Off (0), or already
 * typing (straight to the hold): no grace.
 */
async function graceBeforeSend(
  lines: ReplyLines,
  line: ReplyLine,
  phone: string,
): Promise<{ start: number; ms: number; ended: "sent" | "text" | "typing" | "cancelled" } | undefined> {
  if (lines.graceMs <= 0 || lines.isTyping(phone)) return undefined;
  const start = lines.nowMs();
  const waited = () => lines.nowMs() - start;
  for (;;) {
    if (line.cancelled) return { start, ms: waited(), ended: "cancelled" };
    if (line.interrupted || line.pending.length) return { start, ms: waited(), ended: "text" };
    if (lines.isTyping(phone)) return { start, ms: waited(), ended: "typing" };
    const left = lines.graceMs - waited();
    if (left <= 0) return { start, ms: waited(), ended: "sent" };
    await line.wait(left);
  }
}

/**
 * #16: while they're typing, a ready reply waits for their text (a redraft), for them to stop
 * (send), or `holdMs` (send anyway). No fresh typing signal: no wait.
 */
async function holdForTyping(
  lines: ReplyLines,
  line: ReplyLine,
  phone: string,
): Promise<{ ms: number; ended: "text" | "stopped" | "cap" | "cancelled" } | undefined> {
  if (lines.holdMs <= 0 || !lines.isTyping(phone)) return undefined;
  const start = lines.nowMs();
  const held = () => lines.nowMs() - start;
  for (;;) {
    if (line.cancelled) return { ms: held(), ended: "cancelled" };
    if (line.interrupted || line.pending.length) return { ms: held(), ended: "text" };
    if (!lines.isTyping(phone)) return { ms: held(), ended: "stopped" };
    const left = lines.holdMs - held();
    if (left <= 0) return { ms: held(), ended: "cap" };
    await line.wait(left);
  }
}

/** Sends one reply for every text in the batch, records it against the latest, then files their media. */
async function sendReply(
  deps: PipelineDeps,
  tester: Tester,
  sendblue: SendblueClient,
  batch: PendingText[],
  media: (PreparedMedia | undefined)[],
  replyText: string,
): Promise<SentReply | undefined> {
  const { db, log } = deps;
  const now = deps.now ?? (() => new Date());
  const clock = clockFor(deps, tester);
  const latest = batch.at(-1)!;
  const { inbound, timings, errors } = latest;
  const ctx = { messageId: inbound.id, contact: maskNumber(inbound.contactNumber) };

  // 4. Send and record the reply.
  await Promise.all(batch.map((p) => p.typing));
  let result: SentReply | undefined;
  try {
    // #381: marked first, so a restart between the send and its record never sends the reply twice.
    for (const p of batch) await mergeTimings(db, p.inbound.id, { reply_sending_at: now().toISOString() });
    const sent = await sendblue.sendMessage({ number: inbound.contactNumber, content: replyText });
    const realSentAt = now();
    const sentAt = testerNow(tester, realSentAt);
    result = { at: sentAt };
    timings.reply_sent_at = realSentAt.toISOString();
    if (inbound.sentAt) timings.received_to_reply_sent_ms = sentAt.getTime() - inbound.sentAt.getTime();
    const started = Date.parse(String(timings.processing_started_at));
    if (Number.isFinite(started)) timings.processing_ms = realSentAt.getTime() - started;
    // #162: the reply carries what it looked up, for the console's cost line beside it.
    const lookups = Object.fromEntries(LOOKUP_TIMINGS.filter((k) => timings[k]).map((k) => [k, Number(timings[k])]));
    try {
      result.message = await insertOutbound(db, {
        contactNumber: inbound.contactNumber,
        lineNumber: inbound.lineNumber,
        content: replyText,
        sendblueHandle: sent.messageHandle ?? null,
        status: sent.status ?? null,
        inReplyTo: inbound.id,
        sentAt,
        createdAt: onTesterClock(tester, sentAt),
        ...(Object.keys(lookups).length || deps.build?.commit || timings.opt_out_confirmation ? { timings: { ...lookups, ...(deps.build?.commit ? { commit_sha: deps.build.commit } : {}), ...(timings.opt_out_confirmation ? { command: 1 } : {}) } } : {}),
        raw: sent.raw as object,
      });
    } catch (err) {
      // It went out: never reported as unsent, so nothing it carried goes out twice.
      errors.push(`record reply: ${errorMessage(err)}`);
      log.error({ ...ctx, err: safeError(err) }, "The reply was sent but storing it failed");
    }
  } catch (err) {
    errors.push(`send: ${errorMessage(err)}`);
    log.error({ ...ctx, err: safeError(err) }, "Sending the reply failed");
    await alertFailure(db, tester.id, `A reply didn't send (${errorMessage(err).slice(0, 120)})`, now());
    await insertOutbound(db, {
      contactNumber: inbound.contactNumber,
      lineNumber: inbound.lineNumber,
      content: replyText,
      status: "SEND_FAILED",
      error: errorMessage(err),
      inReplyTo: inbound.id,
      createdAt: onTesterClock(tester, clock()),
    });
    if (deps.typingIndicator) await sendblue.sendTypingIndicator(inbound.contactNumber, "stop");
  }

  // 5. Media into memory right away, after the reply so it never adds to the wait.
  for (const [i, p] of batch.entries()) {
    if (p.inbound.mediaUrl) await describeMedia(deps, p.inbound, media[i], p.timings);
  }

  for (const p of batch) {
    // Earlier texts in a burst point at the text whose reply answered them.
    if (p !== latest) p.timings.answered_with = inbound.id;
    await mergeTimings(db, p.inbound.id, p.timings);
    await updateMessage(db, p.inbound.id, {
      status: p.errors.length ? "REPLIED_WITH_ERRORS" : "REPLIED",
      error: p.errors.length ? p.errors.join("; ") : null,
    });
  }
  // #301: structured log line for the turn.
  log.info({
    event: "reply.finished",
    turn_id: String(latest.timings.turn_id ?? ""),
    contact: maskNumber(inbound.contactNumber),
    latency_ms: Number(latest.timings.processing_ms ?? 0),
    sections: String(latest.timings.coach_sections ?? ""),
    tool_names: latest.timings.tool_calls ? (JSON.parse(String(latest.timings.tool_calls)) as { name: string }[]).map((t) => t.name) : [],
    tokens: {
      in: Number(latest.timings.claude_input_tokens ?? 0),
      cache_r: Number(latest.timings.claude_cache_read_tokens ?? 0),
      cache_w: Number(latest.timings.claude_cache_write_tokens ?? 0),
      out: Number(latest.timings.claude_output_tokens ?? 0),
    },
  }, "reply.finished");
  log.info({ ...ctx, timings, errors, texts: batch.length }, "Inbound message handled");
  return result;
}

/** #169: a reply Sendblue accepted: when, and its stored row (missing only if storing it failed). */
type SentReply = { at: Date; message?: Message };

/**
 * Saves a one-line description of a photo or document (from Claude) or a video (its caption) so memory
 * can search it at once. Voice notes already have their transcript. Failures are logged, never sent.
 */
async function describeMedia(
  deps: PipelineDeps,
  inbound: Message,
  prepared: PreparedMedia | undefined,
  timings: Record<string, string | number>,
): Promise<void> {
  const kind = mediaKind(inbound.mediaContentType ?? undefined, inbound.mediaUrl ?? "");
  const caption = inbound.content?.trim();
  const image = prepared?.image;
  const doc = prepared?.document;
  try {
    let description: string | undefined;
    const t0 = Date.now();
    if (image && deps.describer) {
      description = await deps.describer.describe(image, caption);
      timings.describe_ms = Date.now() - t0;
    } else if (doc && doc.kind !== "unsupported" && deps.describer) {
      description = await deps.describer.describeDocument(doc.kind === "pdf" ? { pdf: doc.pdf } : { text: doc.text }, caption);
      timings.describe_ms = Date.now() - t0;
    } else if (prepared?.video && "summary" in prepared.video && prepared.video.summary) {
      // #163: Gemini's one line, written while it watched.
      description = prepared.video.summary;
    } else if (kind === "video") {
      description = caption ? `A video: ${caption}` : "A video (not watchable here)";
    }
    if (description) await updateMessage(deps.db, inbound.id, { description });
  } catch (err) {
    deps.log.error({ messageId: inbound.id, contact: maskNumber(inbound.contactNumber), err: safeError(err) }, "Describing media failed");
  }

  // #411: create file and chunk rows for every inbound media, after the description.
  try {
    const { getTesterByPhone } = await import("../testers/testers.js");
    const tester = await getTesterByPhone(deps.db, inbound.contactNumber);
    if (!tester) return;
    await ingestFile(deps, inbound, tester, prepared, kind);
  } catch (err) {
    deps.log.error({ messageId: inbound.id, err: safeError(err) }, "File ingest failed");
  }
}

/** #411: create a file row and searchable chunks for an inbound media message. */
async function ingestFile(
  deps: PipelineDeps,
  inbound: Message,
  tester: { id: string },
  prepared: PreparedMedia | undefined,
  kind: string,
): Promise<void> {
  const { createFile, createChunk } = await import("../memory/files.js");
  const now = deps.now?.() ?? new Date();
  const summary = inbound.description ?? inbound.transcript?.slice(0, 100) ?? undefined;
  const doc = prepared?.document;
  const pageCount = doc?.kind === "pdf" ? doc.pages : doc?.kind === "text" ? doc.pages : undefined;

  const file = await createFile(deps.db, {
    testerId: tester.id,
    messageId: inbound.id,
    kind,
    name: undefined,
    pages: pageCount,
    summary,
  }, now);

  if (kind === "image" && prepared?.image && deps.fileReader) {
    // Full photo reading: pass originalBytes so the reader can tile dense images
    const originalBytes = inbound.mediaKey && deps.media ? (await deps.media.get(inbound.mediaKey))?.bytes : undefined;
    const { files: filesTable } = await import("../db/schema.js");
    const { eq: eqOp } = await import("drizzle-orm");
    let result = await deps.fileReader.readPhoto(prepared.image, inbound.content ?? undefined, originalBytes);
    if (result.cutOff) {
      // Cut-off reading: flag and retry (the reader will tile if it has originalBytes)
      await deps.db.update(filesTable).set({ status: "flagged", updatedAt: now }).where(eqOp(filesTable.id, file.id));
      result = await deps.fileReader.readPhoto(prepared.image, inbound.content ?? undefined, originalBytes);
    }
    // Mark "failed" if the reader errored — the backfill CLI will retry it
    if (result.error) {
      deps.log.error({ messageId: inbound.id, err: result.error }, "photo.read.failed");
      await deps.db.update(filesTable).set({ status: "failed", updatedAt: now }).where(eqOp(filesTable.id, file.id));
      return;
    }
    if (result.transcription) {
      await createChunk(deps.db, { fileId: file.id, testerId: tester.id, heading: result.tiled ? "Transcription (strips)" : "Transcription", text: result.transcription }, now);
    }
    // Keep the whole-image transcription as its own chunk so a bad strip read never loses the readable one
    if (result.wholeImageTranscription && result.tiled) {
      await createChunk(deps.db, { fileId: file.id, testerId: tester.id, heading: "Transcription (whole image)", text: result.wholeImageTranscription }, now);
    }
    if (result.description) {
      await createChunk(deps.db, { fileId: file.id, testerId: tester.id, heading: "Description", text: result.description }, now);
    }
    if (result.stripErrors) deps.log.warn({ messageId: inbound.id, stripErrors: result.stripErrors }, "photo.read.stripErrors");
    if (result.calls) deps.log.info({ messageId: inbound.id, calls: result.calls, tiled: !!result.tiled }, "photo.read");
  } else if (doc?.kind === "pdf") {
    // PDF: one chunk per page
    const { extractText } = await import("unpdf");
    const bytes = inbound.mediaKey && deps.media ? (await deps.media.get(inbound.mediaKey))?.bytes : undefined;
    if (bytes) {
      const { totalPages, text: fullText } = await extractText(bytes, { mergePages: false });
      const pages = typeof fullText === "string" ? [fullText] : fullText;
      for (let i = 0; i < pages.length; i++) {
        const pageText = pages[i]?.trim();
        if (pageText) {
          await createChunk(deps.db, { fileId: file.id, testerId: tester.id, pageFrom: i + 1, pageTo: i + 1, heading: `Page ${i + 1}`, text: pageText }, now);
        }
      }
    } else if (doc.text) {
      // Fallback: merged text as one chunk
      await createChunk(deps.db, { fileId: file.id, testerId: tester.id, pageFrom: 1, pageTo: doc.pages, text: doc.text }, now);
    }
  } else if (doc?.kind === "text" && doc.text) {
    await createChunk(deps.db, { fileId: file.id, testerId: tester.id, text: doc.text }, now);
  } else if (kind === "audio" && inbound.transcript) {
    // Voice notes: chunked by time (simple: one chunk with the full transcript)
    await createChunk(deps.db, { fileId: file.id, testerId: tester.id, heading: "Transcript", text: inbound.transcript }, now);
  } else if (kind === "video") {
    const watched = prepared?.video;
    const transcript = watched && "account" in watched ? watched.account : inbound.transcript;
    if (transcript) {
      await createChunk(deps.db, { fileId: file.id, testerId: tester.id, heading: "Transcript", text: transcript }, now);
    }
  }
}

/**
 * Gets or creates the tester, then handles opt-outs (stop and reply with the confirmation, no Claude)
 * and dev-account "reset" (fresh start, then the normal reply). Any other text from a stopped tester un-stops them,
 * and any text lifts a pause on ZOH's own texts.
 */
async function runCommands(
  deps: PipelineDeps,
  stored: Message,
): Promise<{ handled: true } | { handled: false; tester: Tester; inbound: Message }> {
  const { db, log } = deps;
  const ctx = { messageId: stored.id, contact: maskNumber(stored.contactNumber) };
  let tester = await getOrCreateTester(db, stored.contactNumber, {
    firstTextAt: stored.createdAt,
    isTestUser: deps.devNumbers.includes(stored.contactNumber),
  });
  // A text that arrives mid-jump waits for it, then lands on the moved clock (#14).
  let inbound = stored;
  if (tester.isTestUser) {
    await jumpSettled(tester.id);
    tester = (await getTester(db, tester.id)) ?? tester;
    inbound = await stampOnTesterClock(db, tester, stored, (deps.now ?? (() => new Date()))());
  }
  const at = inbound.createdAt;

  // Texting again lifts the pause ZOH put on its own texts after a silence.
  if (tester.autoTextsPausedAt) {
    tester = await updateTester(db, tester.id, { autoTextsPausedAt: null });
    log.info(ctx, "Tester texted again; ZOH's own texts resume");
  }

  if (isOptOutText(inbound.content)) {
    // #16: a reply still being written for earlier texts never goes out.
    linesOf(deps).cancel(inbound.contactNumber);
    await optOut(db, tester, at);
    log.info(ctx, "Tester opted out");
    // Sendblue blocks this too until they text again (issue "Sendblue's own STOP opt-out"): no failure alert.
    await sendCommandReply(deps, inbound, optOutWordConfirmation(inbound.content ?? ""), tester);
    return { handled: true };
  }

  // "reset" and "jump" switched off here (DEV_COMMANDS, off on production by default): say so, change nothing.
  const offCommand = tester.isTestUser && deps.devCommands === false ? devCommandIn(inbound.content) : undefined;
  if (offCommand) {
    log.info({ ...ctx, command: offCommand }, "Dev command is off in this app; not run");
    await sendCommandReply(deps, inbound, devCommandOffReply(offCommand, deps.appEnv ?? "production"), tester);
    return { handled: true };
  }

  // #345: checkpoint commands (staging only, dev numbers only)
  if (tester.isTestUser && deps.appEnv === "staging" && deps.devCommands !== false && deps.media) {
    const ckptCmd = await tryCheckpointCommand(deps, tester, inbound);
    if (ckptCmd) return { handled: true };
  }

  if (tester.isTestUser && isResetText(inbound.content)) {
    linesOf(deps).cancel(inbound.contactNumber);
    const moved = tester.clockOffsetMs;
    tester = await resetTester(db, tester, at);
    // Back on real time: this text moved back with the rest of their history.
    if (moved) inbound = (await db.select().from(messages).where(eq(messages.id, inbound.id)))[0] ?? inbound;
    log.info({ ...ctx, event: "command", kind: "reset" }, "Dev account reset; starting fresh");
  } else if (tester.stoppedAt) {
    // #109: a text gets a reply, never a restart: ZOH starts nothing until they say yes (restart_coaching).
    log.info(ctx, "Opted-out tester texted again; replying, still stopped");
    await alertTextedAfterStop(db, tester.id, tester.stoppedAt, at);
    // They texted us themselves: take them off Sendblue's opt-out list so the reply gets through.
    if (deps.sendblue) {
      try {
        await deps.sendblue.optIn(inbound.contactNumber);
      } catch (err) {
        log.error({ ...ctx, err: safeError(err) }, "Sendblue opt-in failed; replying anyway");
        await alertFailure(db, tester.id, `Couldn't take them off Sendblue's opt-out list (${errorMessage(err).slice(0, 120)})`, at);
      }
    }
  }
  // #282: the founders hear about someone new, who waits for them to set up the call.
  if (tester.phase === "call") await alertWaitingForCall(db, tester.id, tester.contextStartedAt, at);
  return { handled: false, tester, inbound };
}

/**
 * Test mode (#14): a text from a dev account whose clock has jumped is stamped on that clock, so it
 * sits after everything the jump sent. Everyone else's texts keep the times they were stored with.
 */
async function stampOnTesterClock(db: Db, tester: Tester, inbound: Message, real: Date): Promise<Message> {
  if (!tester.clockOffsetMs) return inbound;
  const at = testerNow(tester, real);
  const [row] = await db.update(messages).set({ createdAt: at, sentAt: at }).where(eq(messages.id, inbound.id)).returning();
  return row ?? inbound;
}

/** "reset" or "jump" when the text is one of those dev commands. */
function devCommandIn(text: string | null): "reset" | "jump" | undefined {
  if (isResetText(text)) return "reset";
  if (isJumpText(text)) return "jump";
  return undefined;
}

/**
 * #345: Handle a checkpoint text command. Returns true if the text was handled.
 * Called only for dev numbers on staging with devCommands on.
 */
async function tryCheckpointCommand(deps: PipelineDeps, tester: Tester, inbound: Message): Promise<boolean> {
  const { db, log } = deps;
  if (!mightBeCheckpointCommand(inbound.content)) return false;

  // For "load": check if the name exists before claiming it as a command
  const nameExists = async (name: string): Promise<boolean> => {
    const [row] = await db.select({ id: checkpoints.id }).from(checkpoints).where(eq(checkpoints.name, name)).limit(1);
    return !!row;
  };

  // Build the synchronous checker from an async lookup
  // We do the lookup first for load commands
  let loadNameValid = false;
  const loadMatch = /^load\s+(\S+)$/i.exec(inbound.content?.trim() ?? "");
  if (loadMatch && /^[a-zA-Z0-9-]+$/.test(loadMatch[1]!)) {
    const name = loadMatch[1]!.toLowerCase();
    loadNameValid = name === "home" || await nameExists(name);
  }

  const cmd = parseCheckpointCommand(inbound.content, (name) => {
    if (name === "home") return true;
    return loadNameValid;
  });
  if (!cmd) return false;

  const ctx = { messageId: inbound.id, contact: maskNumber(inbound.contactNumber) };
  const media = deps.media!;

  try {
    switch (cmd.kind) {
      case "save": {
        const result = await saveCheckpoint(db, media, tester, cmd.name);
        log.info({ ...ctx, event: "command", kind: "save" }, "Checkpoint saved");
        await sendCommandReply(deps, inbound, `Saved checkpoint ${cmd.name}.`, tester);
        return true;
      }
      case "load": {
        await sendCommandReply(deps, inbound, `Loading ${cmd.name}, one moment.`, tester);
        const result = await loadCheckpoint(db, media, tester, cmd.name, deps);
        // #301: re-read the tester so the confirmation is stamped on the new clock.
        const freshAfterLoad = await getTester(db, tester.id) ?? tester;
        // After a load the inbound message was deleted (the import replaced all messages),
        // so the confirmation and any error reply must skip inReplyTo.
        const dayStr = result.takenAt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
        const clockDesc = result.clockOffsetMs < 0 ? `${aheadBy(-result.clockOffsetMs)} behind real time` : result.clockOffsetMs > 0 ? `${aheadBy(result.clockOffsetMs)} ahead` : "real time";
        await sendCommandReply(deps, inbound, `Loaded ${cmd.name} — you're on ${dayStr}. Clock: ${clockDesc}.`, freshAfterLoad, true);
        log.info({ ...ctx, event: "command", kind: "load" }, "Checkpoint loaded");
        return true;
      }
      case "clock_real": {
        await clockReal(db, tester.id);
        // #301: re-read the tester so the confirmation is stamped on the new clock.
        const freshAfterClock = await getTester(db, tester.id) ?? tester;
        log.info({ ...ctx, event: "command", kind: "clock_real" }, "Clock set to real time");
        await sendCommandReply(deps, inbound, "Clock set to real time. Data stays as loaded.", freshAfterClock);
        return true;
      }
      case "checkpoint": {
        const status = checkpointStatus(tester);
        const msg = status.loaded
          ? `Running ${status.checkpointName}. Clock: ${status.clockDescription}.`
          : `No checkpoint loaded. Clock: ${status.clockDescription}.`;
        await sendCommandReply(deps, inbound, msg, tester);
        return true;
      }
      case "checkpoints": {
        const list = await listCheckpoints(db);
        if (list.length === 0) {
          await sendCommandReply(deps, inbound, "No checkpoints saved yet.", tester);
        } else {
          const lines = list.map((c) => `• ${c.name}${c.note ? ` — ${c.note}` : ""}`);
          await sendCommandReply(deps, inbound, lines.join("\n"), tester);
        }
        return true;
      }
    }
  } catch (err) {
    log.error({ ...ctx, err: safeError(err) }, "Checkpoint command failed");
    // Show the underlying constraint/column, not the start of the SQL query
    const inner = (err as { cause?: Error })?.cause;
    const detail = inner?.message ?? (err as Error).message ?? String(err);
    await sendCommandReply(deps, inbound, `Checkpoint error: ${detail.slice(0, 200)}`, tester);
    return true;
  }
}

/** Who owns which number (#82), from the pipeline's settings. */
export function routingOf(deps: Pick<PipelineDeps, "appEnv" | "devNumbers">): Routing {
  return { appEnv: deps.appEnv ?? "production", devNumbers: deps.devNumbers };
}

/** "env" from a dev number, stored in this app (#82): answers with which app this is and its version. */
export async function processEnvReply(deps: PipelineDeps, stored: Message): Promise<void> {
  const tester = await getOrCreateTester(deps.db, stored.contactNumber, { firstTextAt: stored.createdAt, isTestUser: true });
  deps.log.info({ event: "command", kind: "env", contact: maskNumber(stored.contactNumber) }, "command.env");
  await sendCommandReply(deps, stored, envReply(deps.appEnv ?? "production", deps.build), tester);
}

/** Sends a fixed reply (no typing bubble, no Claude) and records it.
 *  `skipReplyTo`: when true, don't set inReplyTo (the inbound was deleted, e.g. after a checkpoint load).
 *  Both the inbound and outbound messages are marked `timings.command = true` so the coach never sees them. */
async function sendCommandReply(deps: PipelineDeps, inbound: Message, content: string, tester: Tester, skipReplyTo?: boolean): Promise<void> {
  const { db, log } = deps;
  const ctx = { messageId: inbound.id, contact: maskNumber(inbound.contactNumber) };

  // Mark the inbound as a command so the coach's context skips it
  await mergeTimings(db, inbound.id, { command: 1 });

  if (!deps.sendblue) {
    log.warn(ctx, "Sendblue keys are not configured; cannot reply");
    return;
  }
  const commandTimings = { command: 1 };
  try {
    const sent = await deps.sendblue.sendMessage({ number: inbound.contactNumber, content });
    await insertOutbound(db, {
      contactNumber: inbound.contactNumber,
      lineNumber: inbound.lineNumber,
      content,
      sendblueHandle: sent.messageHandle ?? null,
      status: sent.status ?? null,
      inReplyTo: skipReplyTo ? null : inbound.id,
      sentAt: testerNow(tester, (deps.now ?? (() => new Date()))()),
      createdAt: onTesterClock(tester, testerNow(tester, (deps.now ?? (() => new Date()))())),
      raw: sent.raw as object,
      timings: commandTimings,
    });
    if (!skipReplyTo) await updateMessage(db, inbound.id, { status: "REPLIED", error: null });
  } catch (err) {
    log.error({ ...ctx, err: safeError(err) }, "Sending the command reply failed");
    await insertOutbound(db, {
      contactNumber: inbound.contactNumber,
      lineNumber: inbound.lineNumber,
      content,
      status: "SEND_FAILED",
      error: errorMessage(err),
      inReplyTo: inbound.id,
      createdAt: onTesterClock(tester, testerNow(tester, (deps.now ?? (() => new Date()))())),
      timings: commandTimings,
    });
    await updateMessage(db, inbound.id, { status: "REPLIED_WITH_ERRORS", error: `send: ${errorMessage(err)}` });
  }
}

async function handleMedia(
  deps: PipelineDeps,
  tester: Tester,
  inbound: Message,
  timings: Record<string, string | number>,
): Promise<PreparedMedia> {
  const url = inbound.mediaUrl!;
  let downloaded: DownloadedMedia;
  try {
    downloaded = await deps.fetchMedia(url);
  } catch (err) {
    if (!(err instanceof MediaTooBigError)) throw err;
    timings.media_too_big = 1;
    return { tooBig: true };
  }
  const kind = mediaKind(downloaded.contentType, url);
  const ext = extensionOf(url) || "bin";
  timings.media_kind = kind;
  timings.media_bytes = downloaded.bytes.byteLength;

  // #185: an iPhone voice note (.caf) is kept in a box Chrome plays too; Speaches still gets the original.
  let stored = { bytes: downloaded.bytes, ext, contentType: downloaded.contentType };
  if (kind === "audio" && isCaf(ext, downloaded.contentType) && deps.rewrapper) {
    try {
      const t0 = Date.now();
      const { codec, ...rewrapped } = await deps.rewrapper.rewrap(downloaded.bytes);
      stored = rewrapped;
      timings.rewrap_ms = Date.now() - t0;
      timings.rewrap_codec = codec;
    } catch (err) {
      timings.rewrap_error = errorMessage(err).slice(0, 200);
      deps.log.warn({ messageId: inbound.id, err: safeError(err) }, "Rewrapping a voice note failed; keeping the .caf");
    }
  }
  // An iPhone photo often comes as HEIC, which Chrome can't show the founders: kept as a JPEG instead.
  if (sniffImageFormat(downloaded.bytes) === "heic") {
    try {
      const t0 = Date.now();
      stored = { bytes: await heicToJpeg(downloaded.bytes), ext: "jpg", contentType: "image/jpeg" };
      timings.heic_to_jpeg_ms = Date.now() - t0;
    } catch (err) {
      timings.heic_to_jpeg_error = errorMessage(err).slice(0, 200);
      deps.log.warn({ messageId: inbound.id, err: safeError(err) }, "Turning a HEIC photo into a JPEG failed; keeping the HEIC");
    }
  }
  const key = `media/${inbound.contactNumber.replace(/\D/g, "")}/${inbound.id}.${stored.ext}`;
  if (deps.media) {
    await deps.media.put(key, stored.bytes, stored.contentType);
    await updateMessage(deps.db, inbound.id, { mediaKey: key, mediaContentType: stored.contentType });
    timings.media_stored_at = new Date().toISOString();
  } else {
    await updateMessage(deps.db, inbound.id, { mediaContentType: stored.contentType });
  }

  if (kind === "audio" && deps.transcriber) {
    const t0 = Date.now();
    const transcript = await deps.transcriber.transcribe(downloaded.bytes, `voice-note.${ext}`, downloaded.contentType);
    timings.transcription_ms = Date.now() - t0;
    await updateMessage(deps.db, inbound.id, { transcript });
    return { transcript };
  }
  if (kind === "video") return { video: await watchVideo(deps, tester, inbound, stored, timings) };
  if (kind === "audio") return {};
  if (kind === "document") return { document: await prepareDocument(deps, inbound, downloaded, ext, timings) };

  // Anything else may be a photo, whatever the CDN labels it: check the bytes.
  const t0 = Date.now();
  // The stored copy: a HEIC already turned into a JPEG isn't decoded twice.
  const image = await prepareImageForClaude(stored.bytes);
  if (!image) {
    // Or a document with no telling name (a PDF says so in its first bytes); otherwise one it can't open.
    return { document: await prepareDocument(deps, inbound, downloaded, ext, timings) };
  }
  timings.image_format = image.format;
  timings.image_prep_ms = Date.now() - t0;
  if (kind !== "image") await updateMessage(deps.db, inbound.id, { mediaContentType: `image/${image.format}` });
  return { image };
}

const isCaf = (ext: string, contentType: string) => ext === "caf" || /x-caf/i.test(contentType);

/**
 * #163: Gemini watches the video against today's step; its account is kept where a transcript goes (memory
 * search, later replies). Can't be watched: the coach is told so; a key or credit problem also alerts the founders.
 */
async function watchVideo(
  deps: PipelineDeps,
  tester: Tester,
  inbound: Message,
  file: { bytes: Uint8Array; contentType: string },
  timings: Record<string, string | number>,
): Promise<Watched | { unwatched: true }> {
  if (!deps.watcher) return { unwatched: true };
  const now = (deps.now ?? (() => new Date()))();
  const t0 = Date.now();
  try {
    const step = await todaysStepLine(deps.db, tester, testerNow(tester, now));
    const watched = await deps.watcher.watch({
      video: file.bytes,
      contentType: file.contentType,
      ...(step ? { step } : {}),
      ...(inbound.content?.trim() ? { caption: inbound.content.trim() } : {}),
    });
    timings.watch_ms = Date.now() - t0;
    if (watched.clipped) timings.watch_clipped = 1;
    await updateMessage(deps.db, inbound.id, { transcript: watched.account });
    return watched;
  } catch (err) {
    timings.watch_error = errorMessage(err).slice(0, 200);
    deps.log.error({ messageId: inbound.id, contact: maskNumber(inbound.contactNumber), err: safeError(err) }, "Watching a video failed");
    if (err instanceof VideoWatchError && err.reason === "key_or_credit") {
      await alertFailure(deps.db, tester.id, "A video couldn't be watched: check the Gemini key and credits (GEMINI_API_KEY)", now);
    }
    return { unwatched: true };
  }
}

/** #163: reads a document and keeps its words (memory search, later replies) where a transcript goes. */
async function prepareDocument(
  deps: PipelineDeps,
  inbound: Message,
  downloaded: DownloadedMedia,
  ext: string,
  timings: Record<string, string | number>,
): Promise<ReadDocument> {
  const t0 = Date.now();
  const doc = await readDocument(downloaded.bytes, ext, downloaded.contentType);
  timings.document_ms = Date.now() - t0;
  timings.document_read = doc.kind;
  if (doc.kind === "unsupported") return doc;
  if (doc.pages) timings.document_pages = doc.pages;
  // A PDF that arrived unlabeled is labeled now, so later replies and the console know what it is.
  const contentType = doc.kind === "pdf" && mediaKind(downloaded.contentType, inbound.mediaUrl!) !== "document" ? "application/pdf" : undefined;
  await updateMessage(deps.db, inbound.id, { ...(doc.text ? { transcript: doc.text } : {}), ...(contentType ? { mediaContentType: contentType } : {}) });
  return doc;
}

/**
 * Flattens stored messages into turns for Claude. Photos in the texts being answered (`current`,
 * by message id: since #16 a burst can hold several) are sent as images; older ones as their description.
 */
export function toTurns(history: Message[], current: ReadonlyMap<string, PreparedMedia>): Turn[] {
  return history.map((m) => {
    const role = m.direction === "inbound" ? "user" : "assistant";
    const now = current.get(m.id);
    const isCurrent = now !== undefined;
    const transcript = now?.transcript ?? m.transcript;
    const parts: string[] = [];
    if (m.mediaUrl) {
      const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl);
      if (kind === "audio") parts.push(transcript ? `[Voice note transcript]: ${transcript}` : "[Sent a voice note]");
      else if (now?.image) parts.push("[Sent a photo]");
      else if (kind === "image" && !isCurrent) parts.push(m.description ? `[Sent a photo earlier: ${m.description}]` : "[Sent a photo earlier]");
      else if (kind === "image") parts.push("[Sent a photo that couldn't be opened]");
      else if (now?.tooBig) parts.push(`[Sent a ${kind === "other" ? "file" : kind} too big to open (over ${MAX_MEDIA_BYTES / 1024 / 1024} MB): a shorter or smaller one would work]`);
      else if (kind === "video") parts.push(videoLine(m, now?.video));
      else if (now?.document || kind === "document" || (kind === "other" && !isCurrent)) parts.push(documentLine(m, now?.document));
      else parts.push(`[Sent a ${kind} attachment]`);
    }
    if (m.content?.trim()) parts.push(m.content.trim());
    const turn: Turn = { role, text: parts.join("\n") };
    if (now?.image) turn.image = { mediaType: now.image.mediaType, data: now.image.data };
    if (now?.document?.kind === "pdf") turn.pdf = now.document.pdf;
    return turn;
  });
}

/**
 * A document within the conversation's window stays readable, like a pasted text (#163, Yanni): the one
 * being answered in full (a PDF also as the file itself), earlier ones up to this many characters.
 */
export const HISTORY_DOCUMENT_CHARS = 40_000;

/** #163: a document as the coach reads it. `read` is set for the texts being answered. */
function documentLine(m: Message, read: ReadDocument | undefined): string {
  const name = fileName(m.mediaUrl ?? "");
  if (read?.kind === "unsupported") return `[Sent ${read.reason}${name ? ` (${name})` : ""}, which couldn't be opened: a PDF, screenshot or voice note would work]`;
  const pages = read?.pages ? `, ${read.pages} page${read.pages === 1 ? "" : "s"}` : "";
  if (read?.kind === "pdf") return `[Sent a document: ${name || "a PDF"}${pages}; the file is attached]`;
  if (read?.kind === "text") {
    const clipped = read.clipped ? `\n(Only the first ${read.pages ? `${MAX_DOCUMENT_PAGES} pages` : "part"} was read: it's longer than that.)` : "";
    return `[Sent a document: ${name || "a file"}${pages}]\n<document>\n${read.text}\n</document>${clipped}`;
  }
  // An earlier one: its words, kept when it arrived, or what it was.
  if (!m.transcript) return m.description ? `[Sent a document earlier: ${m.description}]` : "[Sent a file earlier that couldn't be opened]";
  const text = m.transcript.length > HISTORY_DOCUMENT_CHARS ? `${m.transcript.slice(0, HISTORY_DOCUMENT_CHARS)}\n(…the rest: open_file reads all of it)` : m.transcript;
  return `[Sent a document earlier: ${name || m.description || "a file"}]\n<document>\n${text}\n</document>`;
}

/** #163: a video as the coach reads it: Gemini's account of it (the one being answered, or an earlier one), or that it couldn't be watched. */
function videoLine(m: Message, watched: PreparedMedia["video"]): string {
  if (watched && "unwatched" in watched) return "[Sent a video that couldn't be watched: a photo or voice note would work]";
  if (watched) {
    const clipped = watched.clipped ? ` (over ${MAX_WATCH_SECONDS / 60} minutes: the first ${MAX_WATCH_SECONDS / 60} were watched)` : "";
    return `[Sent a video${clipped}. Watched for you, what it shows:]\n${watched.account}`;
  }
  if (!m.transcript) return m.description ? `[Sent a video earlier: ${m.description}]` : "[Sent a video earlier that couldn't be watched]";
  return `[Sent a video earlier. What it showed:]\n${m.transcript.slice(0, HISTORY_DOCUMENT_CHARS)}`;
}

/** The file's name from its link, when it has a telling one. */
function fileName(url: string): string {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    return /\.[a-z0-9]{2,8}$/i.test(last) ? last : "";
  } catch {
    return "";
  }
}

export function maskNumber(n: string): string {
  return n.length > 4 ? `${"*".repeat(Math.max(0, n.length - 4))}${n.slice(-4)}` : n;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}
