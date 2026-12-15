import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import sharp from "sharp";
import type { ConsoleConfig } from "../config.js";
import { markAlertSeen } from "../console/alerts.js";
import { clearedSessionCookie, decodeSession, encodeSession, newSession, parseCookies, passwordMatches, SESSION_COOKIE, sessionCookie, type Session } from "../console/auth.js";
import {
  CHUNK,
  consoleTab,
  goalPageViews,
  mediaMessage,
  progressTab,
  recentLines,
  sideSection,
  testerHeader,
  testerRows,
  textsChunk,
  textsFrom,
  threadChunk,
  waitingAlerts,
  liveItems,
  waitingSuggestionIds,
  textsSinceReply,
  type SideSection,
} from "../console/data.js";
import { audience, blastLines, cancelBlast, draftBlast, MAX_BLAST_FILES, refusal as blastRefusal, sendBlast } from "../console/blast.js";
import { blastPreview, blastView } from "../console/views/blast.js";
import { cancelSuggestion, decideSuggestion, SuggestionError, type Decision, type SuggestionKind } from "../console/suggestions.js";
import { metricsPage } from "../console/metrics.js";
import { listPage } from "../console/views/home.js";
import { ICON_SVG, layout, loginPage, MANIFEST, namePage, notConfiguredPage, withStagingBanner } from "../console/views/layout.js";
import { memoryInspector, memoryPageInspector, memoryPageView } from "../console/memory-view.js";
import { memoryPageHtml, memoryTabHtml } from "../console/views/memory.js";
import { personNotesHtml } from "../console/views/person.js";
import { currentNotes, saveCardEdit } from "../memory/person.js";
import { artifactsData } from "../console/artifacts-view.js";
import { artifactsTabHtml } from "../console/views/artifacts.js";
import { metricsView } from "../console/views/metrics.js";
import { accountabilityHtml } from "../console/views/accountability.js";
import { progressTabHtml } from "../console/views/progress.js";
import { scheduleTabHtml } from "../console/views/schedule.js";
import { loadScheduleTab } from "../console/schedule-data.js";
import { asTab, testerView, type Tab } from "../console/views/tester.js";
import { checkpointsPanelHtml, checkpointAllowHtml, checkpointExportHtml } from "../console/views/checkpoints.js";
import { coachThinking, consoleTabHtml, itemHtml, newest, sideHtml, textItemsHtml, textsTabHtml, thinkingLabel, threadItemsHtml, type ThreadContext } from "../console/views/threads.js";
import { turnPanelHtml } from "../console/views/turn-panel.js";
import { cardChange, cardFields, confirmDraft, editDraft, postFounderMessage, type ConsoleCoach } from "../console/chat.js";
import { editQueuedText } from "../schedule/founder-entries.js";
import type { TesterHeader } from "../console/data.js";
import { quietNow } from "../time.js";
import { withDaySteps } from "../tracker/quiet.js";
import { cancelDraft } from "../console/drafts.js";
import { owns, PRODUCTION_ONLY, routeOf, type BuildInfo, type Routing } from "../testers/env.js";
import { addThreadLine, cancelRequest, COACH_AUTHOR } from "../console/requests.js";
import type { Db } from "../db/client.js";
import { blasts, checkpoints, consoleMessages, goals, memoryEntries, messages, PROOF_METHODS, SUGGESTION_KINDS, testers, type CallBox, type Message, type Tester } from "../db/schema.js";
import { addGuidance, CoachingError, deleteLearnedPreference, editGuidance, removeGuidance, removeStatedPreference } from "../coaching/coaching.js";
import { coachingCard } from "../console/coaching-card.js";
import { coachingCardHtml } from "../console/views/coaching.js";
import { testerNow } from "../testers/clock.js";
import { NAME_MAX, updateTester } from "../testers/testers.js";
import { maskNumber } from "../pipeline/inbound.js";
import { listBlocked, unblockNumber } from "../testers/blocked.js";
import { deleteCounts, DeleteError, deleteTester } from "../testers/delete.js";
import { deleteConfirmView, settingsView } from "../console/views/settings.js";
import { safeError } from "../errors.js";
import type { MediaStore } from "../media/storage.js";
import { MAX_UPLOAD_BYTES, type SendblueClient } from "../sendblue/client.js";
import multipart from "@fastify/multipart";
import { storeAttachment } from "../console/attachments.js";
import type { TaskQueue } from "../pipeline/task-queue.js";
import type { ClaudeModel } from "../claude/replier.js";
import type { RecordingTranscriber } from "../transcription/recordings.js";
import { memoryBlock } from "../memory/context.js";
import { searchMemory, renderPageForCoach } from "../memory/writer.js";
import { findPage, getForgetTopics } from "../memory/store.js";
import { readTexts, formatText, forgottenMessageIds } from "../schedule/texts.js";
import { approveCard, BOX_FIELDS, confirmCall, founderLock, getCall, makeCard, processRecording, recording, saveBox, saveCard, saveRecording, type Which } from "../onboarding/call.js";
import { onboardingPanelHtml } from "../console/views/onboarding.js";

/**
 * The founder console (spec: GitHub issue "Founder console"): read every tester and decide on next
 * steps. Without a valid session cookie every page shows the login and every action or media link
 * answers 401; only the home-screen manifest and icon are public.
 */

export interface ConsoleRouteOptions extends ConsoleConfig {
  db: Db;
  media?: MediaStore;
  /** #168: a founder's file goes to Sendblue's media host at Do it. */
  sendblue?: SendblueClient;
  /** The console chat's coach; without it, the chat says it isn't set up. */
  chat?: ConsoleCoach;
  /** Where the coach's answer runs, after the page has redirected; without one, before. */
  queue?: TaskQueue;
  /** Staging and production (#82): the staging console says so on every page, and texts only numbers it owns. */
  routing?: Routing;
  build?: BuildInfo;
  /** #442: run the planning pass for a tester on demand. */
  runPlanner?: (tester: Tester, now: Date) => Promise<unknown>;
  /** #261 follow-up #6: shown as a banner on the Schedule tab when rule seeding failed. */
  ruleSeedError?: string;
  /** #282: the onboarding call: recording 1 read (Gemini, then Claude's call notes), and the first-step text. */
  onboarding?: OnboardingDeps;
  /** #465 G8: Haiku model for sensitive checks — required. */
  checker?: import("../claude/replier.js").ClaudeModel;
  /** #435: the numbers this app texts (`*`: everyone), so a blast's list leaves out the rest. */
  allowedNumbers?: readonly string[];
  /** #345: the pipeline's reply lines, so a console load can drain in-flight replies. */
  lines?: import("../pipeline/conversation.js").ReplyLines;
  now?: () => Date;
}

export interface OnboardingDeps {
  transcriber?: RecordingTranscriber;
  model?: ClaudeModel;
  firstStep?: (tester: Tester, now: Date) => Promise<void>;
}

/** #282: a recording 1 upload, in memory then the bucket. 45 minutes of audio is 20 to 60 MB. */
export const MAX_RECORDING_BYTES = 200 * 1024 * 1024;

/** #168: a file from the chat box. */
type UploadedFile = { bytes: Uint8Array; contentType: string; name: string };

/** Longest message the chat box takes. */
export const MAX_CHAT_CHARS = 2000;
/** Most new items one live update carries; the rest come on the next. */
const LIVE_MAX = 200;
/** Most live chat cards one update re-checks (#105). */
const LIVE_CARDS = 100;

type Form = Record<string, string | undefined>;
type Params = { id: string; sid: string; aid: string; mid: string; rid: string; pid: string; did: string; gid: string; fid: string; nid: string; entryId: string };

export async function consoleRoutes(app: FastifyInstance, opts: ConsoleRouteOptions): Promise<void> {
  const clock = opts.now ?? (() => new Date());
  const configured = Boolean(opts.password && opts.sessionSecret);
  const names = opts.names.length ? opts.names : ["Founder"];

  // Plain HTML forms; scoped to this plugin.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });
  // #168: the chat box can carry one file, at most Sendblue's limit.
  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 4 } });

  const routing = opts.routing ?? PRODUCTION_ONLY;
  const html = (reply: FastifyReply, page: string, code = 200) =>
    reply
      .code(code)
      .header("cache-control", "no-store")
      .header("x-robots-tag", "noindex")
      .type("text/html; charset=utf-8")
      .send(routing.appEnv === "staging" ? withStagingBanner(page, opts.build) : page);

  const sessionOf = (request: FastifyRequest): Session | undefined =>
    configured ? decodeSession(parseCookies(request.headers.cookie)[SESSION_COOKIE], opts.sessionSecret!, clock()) : undefined;

  /** A page: the login (401) without a session, the name picker until a name is chosen. */
  const page = (handler: (request: FastifyRequest<{ Params: Params }>, reply: FastifyReply, name: string) => Promise<unknown>) =>
    async (request: FastifyRequest<{ Params: Params }>, reply: FastifyReply) => {
      if (!configured) return html(reply, notConfiguredPage(), 503);
      const session = sessionOf(request);
      if (!session) return html(reply, loginPage(), 401);
      if (!session.name || !names.includes(session.name)) return html(reply, namePage(names));
      return handler(request, reply, session.name);
    };

  /** An action or a file: 401 without a full session. */
  const action = (handler: (request: FastifyRequest<{ Params: Params; Body: Form }>, reply: FastifyReply, name: string) => Promise<unknown>) =>
    async (request: FastifyRequest<{ Params: Params; Body: Form }>, reply: FastifyReply) => {
      if (!configured) return reply.code(503).send({ error: "console not configured" });
      const session = sessionOf(request);
      if (!session?.name || !names.includes(session.name)) return reply.code(401).send({ error: "unauthorized" });
      return handler(request, reply, session.name);
    };

  /** A tester's own clock (#14: a dev account's may have jumped ahead); real time for an unknown id. */
  const nowFor = async (testerId: string): Promise<Date> => {
    const [row] = await opts.db.select({ clockOffsetMs: testers.clockOffsetMs }).from(testers).where(eq(testers.id, testerId));
    return row ? testerNow(row, clock()) : clock();
  };

  const back = (reply: FastifyReply, testerId: string, hash: string, tab: Tab = "console") => reply.redirect(`/console/testers/${encodeURIComponent(testerId)}?tab=${tab}#${hash}`, 303);

  /** Alerts and pending next steps, signed so the page swaps them only when they change. */
  const side = (data: SideSection, ctx: ThreadContext) => {
    const unsigned = sideHtml(data, ctx, "");
    const sig = createHash("sha256").update(unsigned).digest("hex").slice(0, 16);
    return { sig, html: unsigned.replace('data-sig=""', `data-sig="${sig}"`) };
  };

  /** A founder's line in the console chat, answered by the console coach in the background (spec 4). */
  const chatLine = async (request: FastifyRequest, reply: FastifyReply, tester: Tester, name: string, body: string, file?: UploadedFile) => {
    const id = tester.id;
    const now = testerNow(tester, clock());
    const elsewhere = owns(routing, tester.phone, tester.route) ? undefined : routeOf(routing, tester.phone, tester.route);
    // #168: kept in our private bucket on their line (never for a number this app doesn't text).
    const attachment = file && !elsewhere && opts.media ? { key: await storeAttachment(opts.media, id, file), contentType: file.contentType, name: file.name } : undefined;
    const { needsAnswer } = await postFounderMessage(opts.db, { tester, founder: name, body, now, elsewhere, ...(attachment ? { attachment } : {}) });
    if (needsAnswer) {
      const answer = async () => {
        try {
          if (!opts.chat) throw new Error("The console coach isn't set up (no Claude key).");
          await opts.chat.answer(id, await nowFor(id));
        } catch (err) {
          request.log.error({ err: safeError(err) }, "Console coach failed");
          const why = err instanceof Error && err.message.startsWith("The console coach") ? err.message : "Sorry, I couldn't answer that just now. Try again?";
          // ZOH's line, so it counts as the answer and the page stops waiting.
          await addThreadLine(opts.db, { testerId: id, kind: "coach", author: COACH_AUTHOR, body: why, at: await nowFor(id) });
        }
      };
      if (opts.queue) opts.queue.run(answer);
      else await answer();
    }
    return back(reply, id, "chat");
  };

  const query = (request: FastifyRequest) => request.query as Record<string, unknown>;

  app.get("/console", page(async (_request, reply, name) => {
    const now = clock();
    return html(reply, listPage(await testerRows(opts.db, now), await waitingAlerts(opts.db), name, now, await waitingSuggestionIds(opts.db)));
  }));

  app.get("/console/metrics", page(async (request, reply, name) => {
    const includeTest = (request.query as Record<string, string | undefined>).test === "1";
    return html(reply, metricsView(await metricsPage(opts.db, clock(), { includeTest }), name, includeTest));
  }));

  /** What the thread's cards need (#434): who they're to, their time zone, and whether it's their quiet hours now. */
  const threadContext = async (header: TesterHeader, now: Date): Promise<ThreadContext> => ({
    testerId: header.tester.id,
    titles: header.titles,
    now,
    to: header.tester.name ?? "them",
    zone: header.tester.timeZone,
    quiet: quietNow(now, await withDaySteps(opts.db, header.tester, now)),
    unanswered: await textsSinceReply(opts.db, header.tester),
  });

  /**
   * #434: what a founder typed or switched on a card, sent with whichever of its buttons they pressed. Undefined
   * when the form carries nothing from the card; an error when the words or the Why are too long.
   */
  const cardForm = (body: Form | undefined): { text?: string; why?: string; exactly?: boolean; zohWrites?: boolean } | { error: string } | undefined => {
    const text = body?.text?.trim() || undefined;
    const why = body?.why?.trim();
    const flag = (v: string | undefined) => (v === "true" ? true : v === "false" ? false : undefined);
    if ((text?.length ?? 0) > 1000 || (why?.length ?? 0) > 500) return { error: "the words take up to 1000 characters and the Why up to 500" };
    const form = { text, why, exactly: flag(body?.exactly), zohWrites: flag(body?.zoh_writes) };
    return Object.values(form).some((v) => v !== undefined) ? form : undefined;
  };

  // #432: Settings holds the blocked list; Unblock lets the number start again as a brand-new one.
  app.get("/console/settings", page(async (_request, reply, name) => html(reply, settingsView(await listBlocked(opts.db), name))));
  app.post("/console/settings/blocked/:id/unblock", action(async (request, reply) => {
    if (isUuid(request.params.id)) await unblockNumber(opts.db, request.params.id);
    return reply.redirect("/console/settings", 303);
  }));

  // #435: one text to every active tester, or to the people named. Drafted, checked (who gets it), then sent.
  const blastDeps = { routing, allowedNumbers: opts.allowedNumbers ?? [], media: opts.media, sendblue: opts.sendblue };
  const draftOf = async (id: string) => (isUuid(id) ? (await opts.db.select().from(blasts).where(and(eq(blasts.id, id), eq(blasts.status, "draft"))))[0] : undefined);
  app.get("/console/blast", page(async (_request, reply, name) => html(reply, blastView(await blastLines(opts.db), name))));
  app.post("/console/blast", action(async (request, reply, name) => {
    let text = request.body?.text;
    let named = request.body?.named;
    const files: UploadedFile[] = [];
    let why: string | undefined;
    if (request.isMultipart()) {
      try {
        for await (const part of request.parts({ limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_BLAST_FILES, fields: 4 } })) {
          if (part.type === "file") {
            const bytes = await part.toBuffer();
            if (part.filename && bytes.length) files.push({ bytes: new Uint8Array(bytes), contentType: part.mimetype || "application/octet-stream", name: part.filename });
          } else if (part.fieldname === "text") text = String(part.value);
          else if (part.fieldname === "named") named = String(part.value);
        }
      } catch (err) {
        if (err instanceof app.multipartErrors.RequestFileTooLargeError) why = "A file is over 100 MB, Sendblue's limit.";
        else if (err instanceof app.multipartErrors.FilesLimitError) why = `At most ${MAX_BLAST_FILES} files a blast.`;
        else throw err;
      }
    }
    const body = text?.trim() ?? "";
    why ??= blastRefusal(body, files, MAX_CHAT_CHARS) ?? (files.length && !opts.media ? "Files can't be attached here (no bucket set up)." : undefined);
    if (why) return html(reply, blastView(await blastLines(opts.db), name, { error: why, text: body, named }), 400);
    const blast = await draftBlast(opts.db, { media: opts.media, read: opts.chat?.readFile }, { author: name, body, named: named?.trim() || null, files, now: clock() });
    return reply.redirect(`/console/blast/${blast.id}`, 303);
  }));
  app.get("/console/blast/:id", page(async (request, reply, name) => {
    const blast = await draftOf(request.params.id);
    if (!blast) return reply.redirect("/console/blast", 303);
    return html(reply, blastPreview(blast, await audience(opts.db, { ...blastDeps, named: blast.named, now: clock() }), name));
  }));
  app.post("/console/blast/:id/send", action(async (request, reply, name) => {
    const blast = await draftOf(request.params.id);
    if (!blast) return reply.redirect("/console/blast", 303);
    const sent = await sendBlast(opts.db, blastDeps, blast.id, clock());
    if (sent.ok) return reply.redirect("/console/blast", 303);
    return html(reply, blastPreview(blast, await audience(opts.db, { ...blastDeps, named: blast.named, now: clock() }), name, sent.error), 400);
  }));
  app.post("/console/blast/:id/cancel", action(async (request, reply) => {
    if (isUuid(request.params.id)) await cancelBlast(opts.db, opts.media, request.params.id);
    return reply.redirect("/console/blast", 303);
  }));

  // #432: delete a tester and everything stored for the number, confirmed by its last 4 digits.
  // Reached from the menu on a tester's card on the home page.
  app.get("/console/testers/:id/delete", page(async (request, reply, name) => {
    const { id } = request.params;
    const [tester] = isUuid(id) ? await opts.db.select().from(testers).where(eq(testers.id, id)) : [];
    if (!tester) return html(reply, "Not found", 404);
    return html(reply, deleteConfirmView(tester, await deleteCounts(opts.db, tester), name));
  }));
  app.post("/console/testers/:id/delete", action(async (request, reply, name) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const refuse = async (why: string) => html(reply, deleteConfirmView(tester, await deleteCounts(opts.db, tester), name, why), 409);
    if ((request.body?.last4 ?? "").trim() !== tester.phone.slice(-4)) return refuse("those aren't the last 4 digits of this number.");
    const block = request.body?.block === "1";
    let filesLeft: string[];
    try {
      ({ filesLeft } = await deleteTester(opts.db, opts.media, tester, { block, by: name, at: clock(), lines: opts.lines }));
    } catch (err) {
      if (err instanceof DeleteError) return refuse(err.message);
      throw err;
    }
    makingCard.delete(id);
    cardFailed.delete(id);
    request.log.info({ event: "console.delete", contact: maskNumber(tester.phone), by: name, blocked: block, files_left: filesLeft.length }, "console.delete");
    if (filesLeft.length) return html(reply, layout("Deleted · ZOH", `<div class="card warn">Deleted, but ${filesLeft.length} file${filesLeft.length === 1 ? "" : "s"} couldn't be removed from the bucket.</div><p><a href="/console">Back to testers</a></p>`, { name }));
    return reply.redirect("/console", 303);
  }));

  /** A tester's page (#63): the header, then one tab. Undefined for an unknown tester. `msg`: the text to open the texts at (#218). */
  const testerHtml = async (reply: FastifyReply, id: string, want: unknown, name: string, notice?: string, code = 200, msg?: string, memView?: string) => {
    const now = await nowFor(id);
    const header = await testerHeader(opts.db, id, now);
    if (!header) return undefined;
    const tab = asTab(want, header.onboarding);
    const ctx = await threadContext(header, now);
    let content: string;
    if (tab === "onboarding") {
      content = onboardingPanelHtml(header.tester, header.call, await opts.db.select().from(goals).orderBy(asc(goals.sortOrder)), clock(), makingCard.has(id), cardFailed.get(id));
    } else if (tab === "console") {
      const data = await consoleTab(opts.db, id);
      content = consoleTabHtml(data, header.tester, ctx, side(data, ctx).html, CHUNK);
    } else if (tab === "texts") {
      const from = msg === undefined ? undefined : isUuid(msg) ? await textsFrom(opts.db, header.tester, msg) : undefined;
      const texts = from ?? (await textsChunk(opts.db, header.tester));
      content = from
        ? textsTabHtml(from, header.tester, now, CHUNK, { target: msg })
        : textsTabHtml(texts, header.tester, now, CHUNK, { missing: msg !== undefined });
    }
    else if (tab === "memory") {
      const { data, timeline } = await memoryInspector(opts.db, header.tester, now);
      content = memoryTabHtml(data, id, timeline, undefined, memView || "structure");
    }
    else if (tab === "artifacts") content = artifactsTabHtml(await artifactsData(opts.db, header.tester), id);
    else if (tab === "schedule") {
      const schedData = await loadScheduleTab(opts.db, header.tester, now);
      if (opts.ruleSeedError) schedData.seedError = opts.ruleSeedError;
      // #345: Checkpoints section on the schedule tab (staging, dev numbers)
      let checkpointPanels = "";
      if (routing.appEnv === "staging" && header.tester.isTestUser) {
        const ckpts = await opts.db.select().from(checkpoints).where(eq(checkpoints.isAutosave, false)).orderBy(desc(checkpoints.createdAt)).limit(20);
        checkpointPanels += checkpointsPanelHtml(ckpts, header.tester, id);
      }
      // #345: Checkpoint allow toggle + export button (any environment, any tester)
      checkpointPanels += checkpointAllowHtml(header.tester, id);
      if (header.tester.checkpointOk) checkpointPanels += checkpointExportHtml(header.tester, id);
      content = scheduleTabHtml(schedData, id, checkpointPanels);
    }
    else content = coachingCardHtml(await coachingCard(opts.db, header.tester, now), id) + personNotesHtml(await currentNotes(opts.db, header.tester.id), id) + `<h2 id="accountability">Goals and commitments</h2>${accountabilityHtml(await goalPageViews(opts.db, header.tester, now))}` + progressTabHtml(header.goals, await progressTab(opts.db, header.tester), id, header.titles);
    html(reply, testerView(header, tab, content, name, notice), code);
    // Sent. Not the reply itself: awaiting a Fastify reply gives undefined, which callers read as "no such tester".
    return true;
  };

  app.get("/console/testers/:id", page(async (request, reply, name) => {
    const { id } = request.params;
    if (!isUuid(id)) return html(reply, "Not found", 404);
    const q = query(request);
    const { tab, msg } = q;
    const memView = typeof q.view === "string" ? q.view : undefined;
    return (await testerHtml(reply, id, tab, name, undefined, 200, typeof msg === "string" ? msg : undefined, memView)) ? reply : html(reply, "Not found", 404);
  }));

  // #158: the Coaching card's changes, each saved with the founder's name; back to the card, or the card saying why not.
  const coaching = (handler: (tester: Tester, request: FastifyRequest<{ Params: Params; Body: Form }>, name: string, now: Date) => Promise<void>) =>
    action(async (request, reply, name) => {
      const { id } = request.params;
      if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
      const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
      if (!tester) return reply.code(404).send({ error: "not found" });
      if (!owns(routing, tester.phone, tester.route)) {
        const why = `This number is on ${routeOf(routing, tester.phone, tester.route)} right now, so this console can't change their coaching.`;
        return (await testerHtml(reply, id, "progress", name, `Not saved: ${why}`, 409)) ? reply : reply.code(409).send({ error: why });
      }
      try {
        await handler(tester, request, name, await nowFor(id));
      } catch (err) {
        if (err instanceof CoachingError) return (await testerHtml(reply, id, "progress", name, `Not saved: ${err.message}`, 409)) ? reply : reply.code(409).send({ error: err.message });
        throw err;
      }
      return reply.redirect(`/console/testers/${encodeURIComponent(id)}?tab=progress#coaching`, 303);
    });
  const formText = (request: FastifyRequest<{ Body: Form }>) => (typeof request.body?.text === "string" ? request.body.text : "");
  const idParam = (request: FastifyRequest<{ Params: Params }>, key: "gid" | "fid" | "nid") => {
    const value = request.params[key];
    if (!isUuid(value)) throw new CoachingError("That's gone.");
    return value;
  };

  app.post("/console/testers/:id/coaching/guidance", coaching(async (tester, request, name, now) => {
    await addGuidance(opts.db, tester, formText(request), name, now);
  }));
  app.post("/console/testers/:id/coaching/guidance/:gid", coaching(async (tester, request, name, now) => {
    await editGuidance(opts.db, tester, idParam(request, "gid"), formText(request), name, now);
  }));
  app.post("/console/testers/:id/coaching/guidance/:gid/remove", coaching(async (tester, request, name, now) => {
    await removeGuidance(opts.db, tester, idParam(request, "gid"), name, now);
  }));
  // A style request (stated) or a learned preference: removed wherever the coach reads it.
  app.post("/console/testers/:id/coaching/facts/:fid/remove", coaching(async (tester, request, name, now) => {
    const [entry] = await opts.db.select().from(memoryEntries).where(and(eq(memoryEntries.id, idParam(request, "fid")), eq(memoryEntries.testerId, tester.id)));
    if (!entry) return;
    if (entry.origin === "stated") await removeStatedPreference(opts.db, tester, entry, name, now);
    else await deleteLearnedPreference(opts.db, tester, entry, name, now);
  }));
  // Make it lasting: the (trimmed) note becomes guidance, and the note stops being read so it isn't read twice.
  app.post("/console/testers/:id/coaching/notes/:nid/lasting", coaching(async (tester, request, name, now) => {
    const [note] = await opts.db
      .select()
      .from(consoleMessages)
      .where(and(eq(consoleMessages.id, idParam(request, "nid")), eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "note")));
    if (!note) throw new CoachingError("That note is gone.");
    await addGuidance(opts.db, tester, formText(request), name, now);
    await opts.db.update(consoleMessages).set({ doneAt: now }).where(eq(consoleMessages.id, note.id));
  }));

  // #311: a founder's edit of the person card (pinned for the nightly writer).
  app.post("/console/testers/:id/person/card", coaching(async (tester, request, name, now) => {
    await saveCardEdit(opts.db, tester, formText(request), name, now);
  }));

  // #301: turn panel — click a ZOH text to see what happened.
  app.get("/console/testers/:id/turn/:mid", page(async (request, reply, _name) => {
    const { id, mid } = request.params as { id: string; mid: string };
    if (!isUuid(id) || !isUuid(mid)) return reply.code(400).send("bad request");
    // Verify the message belongs to this tester.
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id)).limit(1);
    if (!tester) return reply.code(404).send("not found");
    const [outbound] = await opts.db.select().from(messages).where(eq(messages.id, mid)).limit(1);
    if (!outbound || outbound.direction !== "outbound") return reply.code(404).send("not found");
    if (outbound.contactNumber !== tester.phone) return reply.code(404).send("not found");
    // For a reply, the turn data lives on the inbound (timings saved there by processInbound);
    // for a scheduled text, the timings are on the outbound itself.
    let turnMessage = outbound;
    const inbounds: Message[] = [];
    if (outbound.inReplyTo) {
      const [inb] = await opts.db.select().from(messages).where(eq(messages.id, outbound.inReplyTo)).limit(1);
      if (inb) {
        // Use whichever message has the turn data: inbound for replies, outbound for scheduled.
        const inbTimings = (inb.timings ?? {}) as Record<string, unknown>;
        turnMessage = inbTimings.turn_id ? inb : outbound;
        inbounds.push(inb);
      }
    }
    return reply.type("text/html").send(turnPanelHtml(outbound, turnMessage, inbounds));
  }));

  // One memory page (#302): clicking a page in the tree opens it in the inspector.
  app.get("/console/testers/:id/memory/:pid", page(async (request, reply, name) => {
    const { id, pid } = request.params;
    if (!isUuid(id) || !isUuid(pid)) return html(reply, "Not found", 404);
    const now = await nowFor(id);
    const header = await testerHeader(opts.db, id, now);
    if (!header) return html(reply, "Not found", 404);
    const { data, timeline, inspector } = await memoryPageInspector(opts.db, header.tester, now, pid);
    if (!inspector) return html(reply, "Not found", 404);
    return html(reply, testerView(header, "memory", memoryTabHtml(data, id, timeline, inspector, "structure"), name));
  }));

  // #302: Memory inspector tool endpoints — read-only, same code paths the coach uses.
  app.post("/console/testers/:id/memory/tools/memory-map", action(async (request, reply) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const text = await memoryBlock(opts.db, tester);
    return reply.send({ text, size: Buffer.byteLength(text, "utf-8") });
  }));

  app.post("/console/testers/:id/memory/tools/search", action(async (request, reply) => {
    const { id } = request.params;
    const q = (request.query as Record<string, string | undefined>).q ?? "";
    if (!isUuid(id) || !q) return reply.code(400).send({ error: "missing query" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const hits = await searchMemory(opts.db, tester, q, 20);
    const text = hits.length
      ? hits.map((h, i) => `${i + 1}. ${h.ref} (${h.where})\n   "${h.text}" — ${h.date ?? ""}`).join("\n\n")
      : "No results.";
    return reply.send({ text, size: Buffer.byteLength(text, "utf-8") });
  }));

  app.post("/console/testers/:id/memory/tools/read-page", action(async (request, reply) => {
    const { id } = request.params;
    const pageId = (request.query as Record<string, string | undefined>).pageId ?? "";
    if (!isUuid(id) || !isUuid(pageId)) return reply.code(400).send({ error: "missing pageId" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const page = await findPage(opts.db, tester.id, pageId);
    if (!page) return reply.code(404).send({ error: "page not found" });
    const text = await renderPageForCoach(opts.db, tester, page, { history: true });
    return reply.send({ text, size: Buffer.byteLength(text, "utf-8") });
  }));

  app.post("/console/testers/:id/memory/tools/read-texts", action(async (request, reply) => {
    const { id } = request.params;
    const q = request.query as Record<string, string | undefined>;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const from = q.from ? new Date(`${q.from}T00:00:00Z`) : new Date(Date.now() - 72 * 3600_000);
    const to = q.to ? new Date(`${q.to}T23:59:59Z`) : new Date();
    const forgotten = await forgottenMessageIds(opts.db, tester.id);
    const rows = await readTexts(opts.db, tester, from, to, new Date(), forgotten.length ? forgotten : undefined);
    const text = rows.length
      ? rows.map((r) => formatText(r, tester)).join("\n")
      : "No messages in this range.";
    return reply.send({ text, size: Buffer.byteLength(text, "utf-8") });
  }));

  app.post("/console/testers/:id/memory/tools/forget-check", action(async (request, reply) => {
    const { id } = request.params;
    const topic = (request.query as Record<string, string | undefined>).topic ?? "";
    if (!isUuid(id) || !topic) return reply.code(400).send({ error: "missing topic" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const hits = await searchMemory(opts.db, tester, topic, 10);
    const block = await memoryBlock(opts.db, tester);
    const inBlock = block.toLowerCase().includes(topic.toLowerCase());
    const lines: string[] = [];
    if (hits.length) {
      lines.push(`Found in ${hits.length} search result(s):`);
      for (const h of hits) lines.push(`  ${h.ref} (${h.where}): "${h.text}"`);
    }
    if (inBlock) lines.push(`\nTopic "${topic}" appears in the memory map.`);
    if (!hits.length && !inBlock) lines.push(`Clear. "${topic}" not found in search results or memory map.`);
    const text = lines.join("\n");
    return reply.send({ text, size: Buffer.byteLength(text, "utf-8") });
  }));

  // Older items for a thread, as the founder scrolls up (#63).
  app.get("/console/testers/:id/thread", action(async (request, reply) => {
    const { id } = request.params;
    const before = cursor(query(request).before);
    if (!isUuid(id) || !before) return reply.code(404).send({ error: "not found" });
    const now = await nowFor(id);
    const header = await testerHeader(opts.db, id, now);
    if (!header) return reply.code(404).send({ error: "not found" });
    const items = await threadChunk(opts.db, id, { before });
    const html = threadItemsHtml(items, await threadContext(header, now));
    return reply.header("cache-control", "no-store").send({ html, before: items.length >= CHUNK ? String(items[0]!.at.getTime()) : null });
  }));

  app.get("/console/testers/:id/texts", action(async (request, reply) => {
    const { id } = request.params;
    const before = cursor(query(request).before);
    if (!isUuid(id) || !before) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const texts = await textsChunk(opts.db, tester, { before });
    return reply
      .header("cache-control", "no-store")
      .send({ html: textItemsHtml(texts, testerNow(tester, clock())), before: texts.length >= CHUNK ? String(texts[0]!.createdAt.getTime()) : null });
  }));

  // Live updates (#63): what's new after the page's cursors, checked every few seconds while it's visible.
  app.get("/console/testers/:id/updates", action(async (request, reply) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const now = testerNow(tester, clock());
    const out: Record<string, unknown> = {};
    const threadAfter = cursor(query(request).thread);
    if (threadAfter) {
      const header = await testerHeader(opts.db, id, now);
      const ctx = await threadContext(header!, now);
      const items = await threadChunk(opts.db, id, { after: threadAfter }, LIVE_MAX);
      out.thread = { html: threadItemsHtml(items, ctx), after: String(newest(items.map((i) => i.at), threadAfter).getTime()) };
      out.thinking = thinkingLabel(coachThinking(await recentLines(opts.db, id), now));
      out.side = side(await sideSection(opts.db, id), ctx);
    }
    // #105: the chat cards the page still shows as live, as they stand now (it swaps any whose signature changed).
    const ids = String(query(request).live ?? "").split(",").filter(isUuid).slice(0, LIVE_CARDS);
    if (ids.length) {
      const header = await testerHeader(opts.db, id, now);
      const ctx = await threadContext(header!, now);
      out.cards = (await liveItems(opts.db, id, ids)).map((item) => {
        const html = itemHtml(item, ctx);
        return { id: item.id, sig: /data-sig="([^"]+)"/.exec(html)?.[1] ?? "", html };
      });
    }
    const textsAfter = cursor(query(request).texts);
    if (textsAfter) {
      const texts = await textsChunk(opts.db, tester, { after: textsAfter }, LIVE_MAX);
      out.texts = { html: textItemsHtml(texts, now), after: String(newest(texts.map((m) => m.createdAt), textsAfter).getTime()) };
    }
    return reply.header("cache-control", "no-store").send(out);
  }));

  app.post<{ Body: Form }>("/console/login", async (request, reply) => {
    if (!configured) return html(reply, notConfiguredPage(), 503);
    if (!passwordMatches(request.body?.password, opts.password!)) {
      request.log.warn("Console login with a wrong password");
      return html(reply, loginPage("That's not it."), 401);
    }
    return reply.header("set-cookie", sessionCookie(encodeSession(newSession(clock()), opts.sessionSecret!))).redirect("/console", 303);
  });

  // A tester's name, fixed by a founder: the same column the coach's save_name writes and its state block reads.
  app.post("/console/testers/:id/name", action(async (request, reply, name) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const value = typeof request.body?.name === "string" ? request.body.name.trim() : "";
    if (!value || value.length > NAME_MAX) {
      return (await testerHtml(reply, id, "console", name, `Not saved: a name is 1 to ${NAME_MAX} characters.`, 400)) ? reply : reply.code(400).send({ error: "bad name" });
    }
    if (!owns(routing, tester.phone, tester.route)) {
      const why = `This number is on ${routeOf(routing, tester.phone, tester.route)} right now, so this console can't change their name.`;
      return (await testerHtml(reply, id, "console", name, `Not saved: ${why}`, 409)) ? reply : reply.code(409).send({ error: why });
    }
    await updateTester(opts.db, id, { name: value });
    return reply.redirect(`/console/testers/${encodeURIComponent(id)}`, 303);
  }));

  // #282: the onboarding call. Each answers on the tester's page; the slow work runs in the background.
  const callAction = (handler: (tester: Tester, request: FastifyRequest<{ Params: Params; Body: Form }>, reply: FastifyReply, name: string, now: Date) => Promise<unknown>) =>
    action(async (request, reply, name) => {
      const { id } = request.params;
      if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
      const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
      if (!tester) return reply.code(404).send({ error: "not found" });
      if (!owns(routing, tester.phone, tester.route)) {
        const why = `This number is on ${routeOf(routing, tester.phone, tester.route)} right now, so this console can't run their onboarding call.`;
        return (await testerHtml(reply, id, "console", name, `Not done: ${why}`, 409)) ? reply : reply.code(409).send({ error: why });
      }
      return handler(tester, request, reply, name, testerNow(tester, clock()));
    });
  const toOnboarding = (reply: FastifyReply, id: string) => back(reply, id, "onboarding", "onboarding");
  const background = (work: () => Promise<void>) => (opts.queue ? opts.queue.run(work) : work());
  // #284: testers whose card is being made right now (the panel says so and refreshes), and why the last try failed.
  const makingCard = new Set<string>();
  const cardFailed = new Map<string, string>();
  const cardJob = async (testerId: string) => {
    const model = opts.onboarding?.model;
    if (!model) return;
    makingCard.add(testerId);
    cardFailed.delete(testerId);
    try {
      const made = await makeCard({ db: opts.db, model, now: clock }, testerId, clock());
      if (typeof made === "string" && made !== "Already approved.") cardFailed.set(testerId, made);
    } catch (err) {
      app.log.error({ testerId, err: safeError(err) }, "Making the summary card failed");
      cardFailed.set(testerId, "something went wrong. Try again.");
    } finally {
      makingCard.delete(testerId);
    }
  };
  const makeTheCard = (testerId: string) => {
    makingCard.add(testerId);
    void background(() => cardJob(testerId));
  };
  const readRecording = async (testerId: string, which: Which) => {
    const { media, onboarding } = opts;
    if (!media || !onboarding?.transcriber || !onboarding.model) return;
    await processRecording({ db: opts.db, media, transcriber: onboarding.transcriber, model: onboarding.model, log: app.log, now: clock }, testerId, which);
    if (which !== 2) return;
    // #284: recording 2 read: the card is made from it, unless a founder has edited or approved one.
    const call = await getCall(opts.db, testerId);
    if (call?.rec2Status === "ready" && !call.cardEdited && !call.cardApprovedAt) await cardJob(testerId);
  };
  // #284: recording 2 and the card come once their plan is locked by text; once the card is approved (onboarding
  // complete, the panel gone), a stale page changes nothing.
  // A reply can be awaited (it resolves to nothing once sent), so this answers whether it refused, not the reply.
  const refuse = async (tester: Tester, reply: FastifyReply, name: string, needsLock: boolean): Promise<boolean> => {
    const call = await getCall(opts.db, tester.id);
    const why = call?.cardApprovedAt
      ? "The summary card is approved: onboarding is complete."
      : needsLock && !call?.planLockedAt
        ? "This comes after the call, once their plan is locked."
        : undefined;
    if (!why) return false;
    await testerHtml(reply, tester.id, "onboarding", name, `Not done: ${why}`, 409);
    if (!reply.sent) await reply.code(409).send({ error: why });
    return true;
  };

  const uploadRecording = (which: Which) => callAction(async (tester, request, reply, name, now) => {
    if (await refuse(tester, reply, name, which === 2)) return reply;
    if (!opts.media) return reply.code(503).send({ error: "recordings can't be uploaded here (no bucket set up)" });
    let file: { bytes: Uint8Array; contentType: string } | undefined;
    try {
      const part = await request.file({ limits: { fileSize: MAX_RECORDING_BYTES } });
      if (part) {
        const bytes = await part.toBuffer();
        if (bytes.length) file = { bytes: new Uint8Array(bytes), contentType: part.mimetype || "application/octet-stream" };
      }
    } catch (err) {
      if (err instanceof app.multipartErrors.RequestFileTooLargeError) {
        const why = `That recording is over ${MAX_RECORDING_BYTES / 1024 / 1024} MB. An audio-only recording (Voice Memos) is much smaller.`;
        return (await testerHtml(reply, tester.id, "onboarding", name, `Not uploaded: ${why}`, 413)) ? reply : reply.code(413).send({ error: why });
      }
      throw err;
    }
    if (!file) return (await testerHtml(reply, tester.id, "onboarding", name, "Not uploaded: pick a recording first.", 400)) ? reply : reply.code(400).send({ error: "no file" });
    await saveRecording(opts.db, opts.media, tester.id, file, `console/${tester.id}/call-${randomUUID()}`, now, which);
    void background(() => readRecording(tester.id, which));
    return toOnboarding(reply, tester.id);
  });
  const retryRecording = (which: Which) => callAction(async (tester, _request, reply, name) => {
    if (await refuse(tester, reply, name, which === 2)) return reply;
    void background(() => readRecording(tester.id, which));
    return toOnboarding(reply, tester.id);
  });
  app.post("/console/testers/:id/onboarding/recording", uploadRecording(1));
  app.post("/console/testers/:id/onboarding/retry", retryRecording(1));
  app.post("/console/testers/:id/onboarding/recording2", uploadRecording(2));
  app.post("/console/testers/:id/onboarding/retry2", retryRecording(2));

  // #284: the summary card: made (or made again), saved as edited, approved.
  app.post("/console/testers/:id/onboarding/card/make", callAction(async (tester, _request, reply, name) => {
    if (await refuse(tester, reply, name, true)) return reply;
    makeTheCard(tester.id);
    return toOnboarding(reply, tester.id);
  }));
  app.post("/console/testers/:id/onboarding/card", callAction(async (tester, request, reply, name, now) => {
    if (await refuse(tester, reply, name, true)) return reply;
    const text = typeof request.body?.card === "string" ? request.body.card : "";
    const done = request.body?.approve ? await approveCard(opts.db, tester.id, text, name, now) : await saveCard(opts.db, tester.id, text, now);
    if (typeof done === "string") return (await testerHtml(reply, tester.id, "onboarding", name, `Not saved: ${done}`, 409)) ? reply : reply.code(409).send({ error: done });
    return request.body?.approve ? back(reply, tester.id, "chat") : toOnboarding(reply, tester.id);
  }));
  // #284: a recording played back from the onboarding call item (on the Artifacts tab since #324).
  app.get("/console/testers/:id/onboarding/recording/:which", action(async (request, reply) => {
    const { id } = request.params;
    const which = (request.params as { which?: string }).which;
    if (!isUuid(id) || (which !== "1" && which !== "2")) return reply.code(404).send({ error: "not found" });
    const call = await getCall(opts.db, id);
    const rec = call && recording(call, which === "1" ? 1 : 2);
    const object = rec?.key && opts.media ? await opts.media.get(rec.key) : undefined;
    if (!object) return reply.code(404).send({ error: "not found" });
    return reply.header("cache-control", "private, max-age=300").type(object.contentType).send(Buffer.from(object.bytes));
  }));

  // #300: they agreed their plan on the call but ZOH didn't lock it: a founder does, and the hold lifts.
  app.post("/console/testers/:id/onboarding/lock", callAction(async (tester, _request, reply, name, now) => {
    const why = await founderLock(opts.db, tester, now);
    if (why) return (await testerHtml(reply, tester.id, "onboarding", name, `Not locked: ${why}`, 409)) ? reply : reply.code(409).send({ error: why });
    return toOnboarding(reply, tester.id);
  }));

  app.post("/console/testers/:id/onboarding/box", callAction(async (tester, request, reply, name, now) => {
    const form = request.body ?? {};
    const current = (await getCall(opts.db, tester.id))?.box ?? {};
    const minutes = Number.parseInt(form.minutes ?? "", 10);
    const posted: CallBox = {
      goalSlug: form.goalSlug?.trim() || undefined,
      step: form.step?.trim() || undefined,
      minutes: Number.isFinite(minutes) && minutes > 0 ? minutes : undefined,
      timeZone: form.timeZone?.trim() || undefined,
      proof: (PROOF_METHODS as readonly string[]).includes(form.proof ?? "") ? (form.proof as CallBox["proof"]) : undefined,
      notes: form.notes?.trim() || undefined,
    };
    // Only what the founder changed is theirs: a field left as ZOH filled it can still take a newer suggestion.
    const edit = Object.fromEntries(BOX_FIELDS.filter((f) => posted[f] !== current[f]).map((f) => [f, posted[f]])) as CallBox;
    const saved = await saveBox(opts.db, tester.id, edit, now);
    if (typeof saved === "string") return (await testerHtml(reply, tester.id, "onboarding", name, `Not saved: ${saved}`, 409)) ? reply : reply.code(409).send({ error: saved });
    if (form.confirm) {
      const confirmed = await confirmCall(opts.db, tester, name, now);
      if (typeof confirmed === "string") return (await testerHtml(reply, tester.id, "onboarding", name, `Not confirmed: ${confirmed}`, 409)) ? reply : reply.code(409).send({ error: confirmed });
      const firstStep = opts.onboarding?.firstStep;
      if (firstStep) void background(() => firstStep(confirmed, now));
    }
    return toOnboarding(reply, tester.id);
  }));

  app.post<{ Body: Form }>("/console/name", async (request, reply) => {
    if (!configured) return html(reply, notConfiguredPage(), 503);
    const session = sessionOf(request);
    if (!session) return html(reply, loginPage(), 401);
    const name = request.body?.name;
    if (!name || !names.includes(name)) return html(reply, namePage(names), 400);
    // Keeps the login's expiry: picking a name doesn't extend it.
    return reply.header("set-cookie", sessionCookie(encodeSession({ ...session, name }, opts.sessionSecret!), (session.exp - clock().getTime()) / 1000)).redirect("/console", 303);
  });

  app.post("/console/logout", async (_request, reply) => reply.header("set-cookie", clearedSessionCookie()).redirect("/console", 303));

  app.post("/console/testers/:id/alerts/:aid/seen", action(async (request, reply, name) => {
    const { id, aid } = request.params;
    if (!isUuid(id) || !isUuid(aid)) return reply.code(404).send({ error: "not found" });
    const alert = await markAlertSeen(opts.db, { testerId: id, alertId: aid, by: name, at: await nowFor(id) });
    if (!alert) return reply.code(404).send({ error: "not found" });
    return back(reply, id, "console");
  }));

  // #69: asks ZOH about an alert in the chat. It marks, decides and sends nothing.
  app.post("/console/testers/:id/alerts/:aid/discuss", action(async (request, reply, name) => {
    const { id, aid } = request.params;
    if (!isUuid(id) || !isUuid(aid)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    const [alert] = await opts.db
      .select()
      .from(consoleMessages)
      .where(and(eq(consoleMessages.id, aid), eq(consoleMessages.testerId, id), eq(consoleMessages.kind, "alert")));
    if (!tester || !alert) return reply.code(404).send({ error: "not found" });
    const body = `About the alert [${alert.id.slice(0, 8)}] "${alert.body}" (${(alert.topic ?? "alert").replaceAll("_", " ")}): what happened, why does it matter, and where does it stand now?`;
    return chatLine(request, reply, tester, name, body);
  }));

  app.post("/console/testers/:id/suggestions/:sid/decide", action(async (request, reply, name) => {
    const { id, sid } = request.params;
    if (!isUuid(id) || !isUuid(sid)) return reply.code(404).send({ error: "not found" });
    const decision = parseDecision(request.body ?? {});
    if (!decision) return reply.code(400).send({ error: "a decision (and, for a change, a kind and proposal) is needed" });
    try {
      await decideSuggestion(opts.db, { testerId: id, suggestionId: sid, by: name, at: await nowFor(id), ...decision });
    } catch (err) {
      // The page again, saying why ("Someone else just decided it"), with the decision that stands.
      if (err instanceof SuggestionError) return (await testerHtml(reply, id, "console", name, `Not saved: ${err.message}.`, 409)) ? reply : reply.code(409).send({ error: err.message });
      throw err;
    }
    return back(reply, id, "pending");
  }));

  // The console chat (spec 4): the founder's line is stored now; the coach answers in the background.
  app.post("/console/testers/:id/chat", action(async (request, reply, name) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    // #168: with a file, the form is multipart; the file alone is a message too.
    let text = request.body?.text;
    let file: UploadedFile | undefined;
    if (request.isMultipart()) {
      try {
        for await (const part of request.parts()) {
          if (part.type === "file") {
            const bytes = await part.toBuffer();
            if (part.filename && bytes.length) file = { bytes: new Uint8Array(bytes), contentType: part.mimetype || "application/octet-stream", name: part.filename };
          } else if (part.fieldname === "text") text = String(part.value);
        }
      } catch (err) {
        if (err instanceof app.multipartErrors.RequestFileTooLargeError) {
          const why = "That file is over 100 MB, Sendblue's limit, so it wasn't attached.";
          return (await testerHtml(reply, id, "console", name, `Not sent: ${why}`, 413)) ? reply : reply.code(413).send({ error: why });
        }
        throw err;
      }
    }
    const body = text?.trim() ?? "";
    if ((!body && !file) || body.length > MAX_CHAT_CHARS) return reply.code(400).send({ error: `a message of 1 to ${MAX_CHAT_CHARS} characters, or a file, is needed` });
    if (file && !opts.media) return reply.code(503).send({ error: "files can't be attached here (no bucket set up)" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    return chatLine(request, reply, tester, name, body, file);
  }));

  // #155: a founder confirms what the console chat drafted. It happens once, re-checked as things stand now.
  app.post("/console/testers/:id/drafts/:did/confirm", action(async (request, reply, name) => {
    const { id, did } = request.params;
    if (!isUuid(id) || !isUuid(did)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    if (!owns(routing, tester.phone, tester.route)) {
      const why = `This number is on ${routeOf(routing, tester.phone, tester.route)} right now, so this console can't act for them.`;
      return (await testerHtml(reply, id, "console", name, `Not done: ${why}`, 409)) ? reply : reply.code(409).send({ error: why });
    }
    // #434: what's on the card when the button is pressed is what's confirmed, edits included.
    const form = cardForm(request.body);
    if (form) {
      const saved = "error" in form ? { ok: false as const, error: form.error } : await editDraft(opts.db, { testerId: id, draftId: did, founder: name, now: testerNow(tester, clock()), checker: opts.checker!, change: cardChange(form) });
      if (!saved.ok) return (await testerHtml(reply, id, "console", name, `Not done: ${saved.error}.`, 409)) ? reply : reply.code(409).send({ error: saved.error });
    }
    const done = await confirmDraft(opts.db, { testerId: id, draftId: did, founder: name, now: testerNow(tester, clock()), checker: opts.checker!, files: { media: opts.media, sendblue: opts.sendblue } });
    if (!done.ok) return (await testerHtml(reply, id, "console", name, `Not done: ${done.error}.`, 409)) ? reply : reply.code(409).send({ error: done.error });
    return back(reply, id, "chat");
  }));

  // #169: the "Alert me when they answer" switch on a question's draft card, before Do it.
  app.post("/console/testers/:id/drafts/:did/answer-alert", action(async (request, reply, name) => {
    const { id, did } = request.params;
    if (!isUuid(id) || !isUuid(did)) return reply.code(404).send({ error: "not found" });
    const on = request.body?.on === "true";
    // #434: the switch sits on the card, so whatever else is typed there is kept with it.
    const form = cardForm(request.body);
    const typed = form && !("error" in form) ? cardChange(form) : undefined;
    const done = await editDraft(opts.db, { testerId: id, draftId: did, founder: name, now: await nowFor(id), checker: opts.checker!, change: (input, action) => ({ ...(typed ? typed(input, action) : input), alert_on_answer: on }) });
    if (!done.ok) return reply.code(409).send({ error: done.error });
    return back(reply, id, "chat");
  }));

  // #434 (was #168): a founder saves what's on a draft card without sending it: its words or brief, the Why, the
  // lock, or who writes it. The card's switches come here; its main button saves and confirms in one go.
  app.post("/console/testers/:id/drafts/:did/edit", action(async (request, reply, name) => {
    const { id, did } = request.params;
    if (!isUuid(id) || !isUuid(did)) return reply.code(404).send({ error: "not found" });
    const form = cardForm(request.body);
    if (!form) return reply.code(400).send({ error: "1 to 1000 characters are needed" });
    if ("error" in form) return reply.code(400).send({ error: form.error });
    const [draft] = await opts.db.select().from(consoleMessages).where(and(eq(consoleMessages.id, did), eq(consoleMessages.testerId, id), eq(consoleMessages.kind, "draft")));
    if (!draft || !cardFields(draft.draftAction, (draft.draftInput ?? {}) as Record<string, unknown>)) return reply.code(409).send({ error: "only a message to them can be edited here" });
    const done = await editDraft(opts.db, { testerId: id, draftId: did, founder: name, now: await nowFor(id), checker: opts.checker!, change: cardChange(form) });
    if (!done.ok) return (await testerHtml(reply, id, "console", name, `Not saved: ${done.error}.`, 409)) ? reply : reply.code(409).send({ error: done.error });
    return back(reply, id, "chat");
  }));

  /** #434: a text waiting for its time, edited from its card: refused once the scheduler has taken it. */
  const editQueued = async (request: FastifyRequest<{ Params: Params; Body: Form }>, reply: FastifyReply, name: string, ref: string) => {
    const { id } = request.params;
    const form = cardForm(request.body);
    if (!form || "error" in form || (!form.text && form.exactly === undefined)) return reply.code(400).send({ error: form && "error" in form ? form.error : "1 to 1000 characters are needed" });
    const saved = await editQueuedText(opts.db, { testerId: id, ref, text: form.text, exactly: form.exactly, at: await nowFor(id) });
    if (saved) return back(reply, id, "chat");
    const why = "it's already going out (or gone), so it can't be edited";
    return (await testerHtml(reply, id, "console", name, `Not saved: ${why}.`, 409)) ? reply : reply.code(409).send({ error: why });
  };

  app.post("/console/testers/:id/requests/:rid/edit", action(async (request, reply, name) => {
    const { id, rid } = request.params;
    if (!isUuid(id) || !isUuid(rid)) return reply.code(404).send({ error: "not found" });
    const [row] = await opts.db.select().from(consoleMessages).where(and(eq(consoleMessages.id, rid), eq(consoleMessages.testerId, id), eq(consoleMessages.kind, "request")));
    if (!row) return reply.code(404).send({ error: "not found" });
    if (row.exact) return editQueued(request, reply, name, `request:${rid}`);
    // A brief ZOH writes from is read fresh when it writes, so the request itself is what's edited.
    const text = request.body?.text?.trim();
    if (!text || text.length > 1000) return reply.code(400).send({ error: "1 to 1000 characters are needed" });
    const [saved] = await opts.db.update(consoleMessages).set({ body: text }).where(and(eq(consoleMessages.id, rid), eq(consoleMessages.requestStatus, "pending"))).returning({ id: consoleMessages.id });
    if (!saved) return reply.code(409).send({ error: "not pending any more" });
    return back(reply, id, "chat");
  }));

  app.post("/console/testers/:id/suggestions/:sid/edit", action(async (request, reply, name) => {
    const { id, sid } = request.params;
    if (!isUuid(id) || !isUuid(sid)) return reply.code(404).send({ error: "not found" });
    return editQueued(request, reply, name, `suggestion:${sid}`);
  }));

  // #168: a file the founders attached in the chat, streamed from our private bucket.
  app.get("/console/testers/:id/files/:mid", action(async (request, reply) => {
    const { id, mid: fid } = request.params;
    if (!isUuid(id) || !isUuid(fid) || !opts.media) return reply.code(404).send({ error: "not found" });
    const [line] = await opts.db.select().from(consoleMessages).where(and(eq(consoleMessages.id, fid), eq(consoleMessages.testerId, id)));
    const object = line?.mediaKey ? await opts.media.get(line.mediaKey) : undefined;
    if (!line || !object) return reply.code(404).send({ error: "not found" });
    return reply
      .header("cache-control", "private, no-store")
      .header("content-disposition", `inline; filename="${(line.mediaName ?? "file").replace(/["\\\r\n]/g, "_")}"`)
      .type(line.mediaContentType ?? object.contentType)
      .send(Buffer.from(object.bytes));
  }));

  app.post("/console/testers/:id/drafts/:did/cancel", action(async (request, reply, name) => {
    const { id, did } = request.params;
    if (!isUuid(id) || !isUuid(did)) return reply.code(404).send({ error: "not found" });
    const row = await cancelDraft(opts.db, { testerId: id, draftId: did, by: name });
    if (!row) return reply.code(409).send({ error: "not a draft any more" });
    return back(reply, id, "chat");
  }));

  app.post("/console/testers/:id/requests/:rid/cancel", action(async (request, reply, name) => {
    const { id, rid } = request.params;
    if (!isUuid(id) || !isUuid(rid)) return reply.code(404).send({ error: "not found" });
    const row = await cancelRequest(opts.db, { testerId: id, requestId: rid, at: await nowFor(id), by: name });
    if (!row) return reply.code(409).send({ error: "not pending any more" });
    return back(reply, id, "chat");
  }));

  // #394: an approved next step or plan change ZOH hasn't raised yet, cancelled from its card.
  app.post("/console/testers/:id/suggestions/:sid/cancel", action(async (request, reply, name) => {
    const { id, sid } = request.params;
    if (!isUuid(id) || !isUuid(sid)) return reply.code(404).send({ error: "not found" });
    const row = await cancelSuggestion(opts.db, { testerId: id, suggestionId: sid, by: name, at: await nowFor(id) });
    if (!row) return reply.code(409).send({ error: "already raised or settled" });
    return back(reply, id, "chat");
  }));

  // #261: run the planner for a tester on demand. #261 follow-up #10: runs in the background.
  app.post("/console/testers/:id/schedule/run-planner", action(async (request, reply, name) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    if (!opts.runPlanner) return reply.redirect(`/console/testers/${encodeURIComponent(id)}?tab=schedule`, 303);
    const now = await nowFor(id);
    // Fire and forget: the tab shows "Running…" via the lock check
    void opts.runPlanner(tester, now).catch((err: unknown) => console.error("Console planner run failed:", err));
    return reply.redirect(`/console/testers/${encodeURIComponent(id)}?tab=schedule`, 303);
  }));

  // ---- Checkpoints (#345) ----

  // Save a checkpoint of the founder's own staging account.
  app.post("/console/testers/:id/checkpoint/save", action(async (request, reply, name) => {
    if (routing.appEnv !== "staging") return reply.code(403).send({ error: "Checkpoints are staging only" });
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    if (!tester.isTestUser) return reply.code(403).send({ error: "Dev numbers only" });
    const body = request.body as Record<string, string>;
    const ckptName = body.name?.trim();
    if (!ckptName || !/^[a-zA-Z0-9-]+$/.test(ckptName)) return reply.code(400).send({ error: "Name must be letters, digits and dashes" });
    if (!opts.media) return reply.code(500).send({ error: "Bucket not configured" });
    const { saveCheckpoint } = await import("../checkpoint/operations.js");
    await saveCheckpoint(opts.db, opts.media, tester, ckptName.toLowerCase(), body.note?.trim(), name);
    return reply.redirect(`/console/testers/${tester.id}?tab=schedule&saved=${ckptName}`);
  }));

  // Delete a checkpoint.
  app.post("/console/testers/:id/checkpoint/delete", action(async (request, reply) => {
    if (routing.appEnv !== "staging") return reply.code(403).send({ error: "Checkpoints are staging only" });
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const body = request.body as Record<string, string>;
    const ckptName = body.name?.trim();
    if (!ckptName) return reply.code(400).send({ error: "Missing name" });
    if (!opts.media) return reply.code(500).send({ error: "Bucket not configured" });
    const { deleteCheckpoint } = await import("../checkpoint/operations.js");
    await deleteCheckpoint(opts.db, opts.media, ckptName);
    return reply.redirect(`/console/testers/${tester.id}?tab=schedule&deleted=${ckptName}`);
  }));

  // Load a checkpoint into the founder's staging account.
  app.post("/console/testers/:id/checkpoint/load", action(async (request, reply) => {
    if (routing.appEnv !== "staging") return reply.code(403).send({ error: "Checkpoints are staging only" });
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    if (!tester.isTestUser) return reply.code(403).send({ error: "Dev numbers only" });
    const body = request.body as Record<string, string>;
    const ckptName = body.name?.trim();
    if (!ckptName) return reply.code(400).send({ error: "Missing name" });
    if (!opts.media) return reply.code(500).send({ error: "Bucket not configured" });
    const { loadCheckpoint } = await import("../checkpoint/operations.js");
    await loadCheckpoint(opts.db, opts.media, tester, ckptName, opts.lines ? { lines: opts.lines } : undefined);
    return reply.redirect(`/console/testers/${tester.id}?tab=schedule&loaded=${ckptName}`);
  }));

  // Import a checkpoint from a production export (pre-signed URL).
  app.post("/console/testers/:id/checkpoint/import", action(async (request, reply) => {
    if (routing.appEnv !== "staging") return reply.code(403).send({ error: "Checkpoints are staging only" });
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const body = request.body as Record<string, string>;
    const ckptName = body.name?.trim();
    const url = body.url?.trim();
    if (!ckptName || !url) return reply.code(400).send({ error: "Missing name or URL" });
    if (!/^[a-zA-Z0-9-]+$/.test(ckptName)) return reply.code(400).send({ error: "Name must be letters, digits and dashes" });
    if (!opts.media) return reply.code(500).send({ error: "Bucket not configured" });

    // Download the bundle
    const resp = await fetch(url);
    if (!resp.ok) return reply.code(400).send({ error: `Failed to download: ${resp.status}` });
    const bundle = (await resp.json()) as { takenAt: string; migrationIdx: number; sourcePhone: string; media: Record<string, { contentType: string; url?: string; base64?: string }> };

    // Store the bundle
    const bundleKey = `checkpoints/${ckptName}/bundle.json`;
    const bundleBytes = new TextEncoder().encode(JSON.stringify(bundle));
    await opts.media.put(bundleKey, bundleBytes, "application/json");

    // Download media — track failures so the founder knows what's missing
    const failedMedia: string[] = [];
    for (const [oldKey, fileInfo] of Object.entries(bundle.media ?? {})) {
      if (fileInfo.url) {
        try {
          const fileResp = await fetch(fileInfo.url);
          if (fileResp.ok) {
            const bytes = new Uint8Array(await fileResp.arrayBuffer());
            await opts.media!.put(`checkpoints/${ckptName}/${oldKey.split("/").pop() ?? oldKey}`, bytes, fileInfo.contentType);
            bundle.media[oldKey] = { contentType: fileInfo.contentType, base64: Buffer.from(bytes).toString("base64") };
          } else {
            failedMedia.push(oldKey);
          }
        } catch {
          failedMedia.push(oldKey);
        }
      }
    }

    // Re-store with embedded media
    await opts.media.put(bundleKey, new TextEncoder().encode(JSON.stringify(bundle)), "application/json");

    // Create the checkpoint row
    await opts.db.insert(checkpoints).values({
      name: ckptName.toLowerCase(),
      note: "Imported from production",
      takenAt: new Date(bundle.takenAt),
      migrationIdx: bundle.migrationIdx,
      sourcePhone: bundle.sourcePhone,
      bundleKey,
      createdBy: "import",
    });

    const failParam = failedMedia.length > 0 ? `&media_failed=${failedMedia.length}&media_failed_keys=${encodeURIComponent(failedMedia.join(","))}` : "";
    return reply.redirect(`/console/testers/${tester.id}?tab=schedule&imported=${ckptName}${failParam}`);
  }));

  // Production: export a tester's account as a checkpoint bundle.
  app.post("/console/testers/:id/checkpoint/export", action(async (request, reply, name) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    if (!tester.checkpointOk) return reply.code(403).send({ error: "checkpoint_ok not set for this tester" });
    if (!opts.media) return reply.code(500).send({ error: "Bucket not configured" });
    const { exportBundle, currentMigrationIdx } = await import("../checkpoint/bundle.js");
    const { migrationsFolder } = await import("../db/paths.js");
    const { testerNow } = await import("../testers/clock.js");
    const now = new Date();
    const bundle = await exportBundle({
      db: opts.db, media: opts.media, testerId: tester.id, testerPhone: tester.phone,
      migrationIdx: currentMigrationIdx(migrationsFolder), takenAt: testerNow(tester, now),
    });
    // utc-ok: server-side export key
    const exportKey = `exports/export-${tester.phone.slice(-4)}-${now.toISOString().slice(0, 10)}.json`;
    await opts.media.put(exportKey, new TextEncoder().encode(JSON.stringify(bundle)), "application/json");
    const url = await opts.media.presign(exportKey, 3600);

    // Record in console log
    await opts.db.insert(consoleMessages).values({
      testerId: tester.id, kind: "alert", body: `Checkpoint exported by ${name}`,
      topic: "checkpoint_export", eventKey: `checkpoint_export_${tester.id}_${now.toISOString()}`,
    });

    return reply.send({ ok: true, url, name: tester.name ?? tester.phone.slice(-4) });
  }));

  // Set or clear checkpoint_ok (founder toggle on any tester's page).
  app.post("/console/testers/:id/checkpoint/allow", action(async (request, reply, name) => {
    const { id } = request.params;
    if (!isUuid(id)) return reply.code(404).send({ error: "not found" });
    const [tester] = await opts.db.select().from(testers).where(eq(testers.id, id));
    if (!tester) return reply.code(404).send({ error: "not found" });
    const body = request.body as Record<string, string>;
    const note = body.note?.trim() || null;
    const enable = body.enable === "1";
    const value = enable ? (note || "allowed") : null;
    await opts.db.update(testers).set({ checkpointOk: value, updatedAt: new Date() }).where(eq(testers.id, id));
    // Console log entry
    await opts.db.insert(consoleMessages).values({
      testerId: tester.id, kind: "alert",
      body: enable ? `Checkpoint copies allowed by ${name}: ${value}` : `Checkpoint copies disallowed by ${name}`,
      topic: "checkpoint_allow", eventKey: `checkpoint_allow_${tester.id}_${Date.now()}`,
    });
    return reply.redirect(`/console/testers/${encodeURIComponent(id)}?tab=console`);
  }));

  // Proof photos and voice notes, streamed from our private bucket.
  app.get("/console/media/:mid", action(async (request, reply) => {
    const { mid } = request.params;
    if (!isUuid(mid) || !opts.media) return reply.code(404).send({ error: "not found" });
    const message = await mediaMessage(opts.db, mid);
    const object = message?.mediaKey ? await opts.media.get(message.mediaKey) : undefined;
    if (!object) return reply.code(404).send({ error: "not found" });
    reply
      .header("cache-control", "private, max-age=3600")
      .header("x-content-type-options", "nosniff")
      // A tester's file (an SVG, an HTML attachment) opened on its own never runs script as a logged-in founder.
      .header("content-security-policy", "sandbox")
      .header("accept-ranges", "bytes")
      .type(message!.mediaContentType ?? object.contentType);
    const bytes = Buffer.from(object.bytes);
    // #97: Safari won't play audio unless it can ask for pieces of it.
    const wanted = request.headers.range;
    if (!wanted) return reply.send(bytes);
    const range = byteRange(wanted, bytes.length);
    if (!range) return reply.code(416).header("content-range", `bytes */${bytes.length}`).send();
    return reply
      .code(206)
      .header("content-range", `bytes ${range.start}-${range.end}/${bytes.length}`)
      .send(bytes.subarray(range.start, range.end + 1));
  }));

  // For "Add to Home Screen": nothing about testers here.
  app.get("/console/manifest.webmanifest", async (_request, reply) => reply.type("application/manifest+json").send(MANIFEST));
  app.get("/console/icon.svg", async (_request, reply) => reply.header("cache-control", "public, max-age=86400").type("image/svg+xml").send(ICON_SVG));
  let png: Promise<Buffer> | undefined;
  app.get("/console/icon.png", async (_request, reply) => {
    png ??= sharp(Buffer.from(ICON_SVG)).resize(180, 180).png().toBuffer();
    return reply.header("cache-control", "public, max-age=86400").type("image/png").send(await png);
  });
}

/** One "bytes=a-b", "bytes=a-" or "bytes=-n" range within `size`; undefined when it can't be served. */
export function byteRange(header: string, size: number): { start: number; end: number } | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2]) || size === 0) return undefined;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : undefined;
}

function asKind(value: string | undefined): SuggestionKind | undefined {
  return (SUGGESTION_KINDS as readonly string[]).includes(value ?? "") ? (value as SuggestionKind) : undefined;
}

function parseDecision(body: Form): Decision | undefined {
  const reason = body.reason?.trim() || undefined;
  if (body.decision === "approved") return { decision: "approved", reason };
  if (body.decision === "rejected") return { decision: "rejected", reason };
  if (body.decision === "changed") {
    const kind = asKind(body.kind);
    const proposal = body.proposal?.trim();
    return kind && proposal ? { decision: "changed", kind, proposal, reason } : undefined;
  }
  return undefined;
}

/** A cursor from the page: milliseconds since the epoch. */
function cursor(value: unknown): Date | undefined {
  return typeof value === "string" && /^\d{1,15}$/.test(value) ? new Date(Number(value)) : undefined;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
