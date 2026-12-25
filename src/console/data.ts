import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { localDate } from "../coach/state.js";
import type { Db } from "../db/client.js";
import { arrived } from "../db/messages.js";
import {
  consoleMessages,
  goals,
  memoryEntries,
  memoryPages,
  messages,
  pauses,
  suggestions,
  testers,
  scheduleEntries,
  type ConsoleMessage,
  type Goal,
  type MemoryPage,
  type Message,
  type OnboardingCall,
  type Pause,
  type ScheduleEntry,
  type Suggestion,
  type Tester,
} from "../db/schema.js";
import { messageTime, switchReasons } from "../memory/helpers.js";
import { goalPageView, type GoalPageView } from "../memory/views.js";
import { getCall, onboardingOpen } from "../onboarding/call.js";
import type { HitRate } from "../tracker/streak.js";
import { testerNow } from "../testers/clock.js";
import { stillOpen } from "../coach/next-steps.js";
import { goalMetrics, loadGoalPages } from "../testers/goals.js";
import { activePause } from "../testers/pauses.js";
import { TAKEAWAY_HEAD } from "../coach/today.js";
import { countsOnBadge, openDrafts } from "./drafts.js";
import { listSuggestions } from "./suggestions.js";

/** What the founder console reads (spec: GitHub issue "Founder console", "What we experience" 2 and 3; per tab since #63). */

export interface GoalView {
  /** The goal page from the new accountability system. "focus" for the first active page, "active" for the rest, "dropped" for non-active ones. */
  goal: { id: string; role: "focus" | "active" | "dropped" };
  /** #465 N14: the goal page's title — their own wording. */
  focus: string;
  /** The goal page's title (same as focus in the new system). */
  category: string;
  /** Per-commitment streaks (DEC-38). */
  commitmentStreaks: import("../testers/goals.js").CommitmentStreak[];
  /** The highest streak across all commitments (for the home list, header, metrics). */
  bestStreak: number;
  hitRate: HitRate;
}

export interface TesterRow {
  tester: Tester;
  focus?: GoalView;
  lastText?: Message;
  alertsWaiting: number;
  /** Next steps waiting for a decision whose alert is already seen (or that never had one). */
  suggestionsWaiting: number;
  /** #214: console chat drafts waiting for a founder's Do it (see `countsOnBadge`). */
  draftsWaiting: number;
}

export async function goalTitles(db: Db): Promise<Map<string, Goal>> {
  const rows = await db.select().from(goals).orderBy(asc(goals.sortOrder));
  return new Map(rows.map((g) => [g.slug, g]));
}

/** Each goal page's streaks and hit rate, through today in their zone. Active pages first, then dropped. */
export async function goalViews(db: Db, tester: Tester, now: Date): Promise<GoalView[]> {
  const today = localDate(now, tester.timeZone);
  const pages = await loadGoalPages(db, tester.id);
  const views: GoalView[] = [];
  let focusAssigned = false;
  for (const page of pages) {
    const isActive = page.status === "active";
    const role: GoalView["goal"]["role"] = isActive && !focusAssigned ? "focus" : isActive ? "active" : "dropped";
    if (isActive && !focusAssigned) focusAssigned = true;
    const m = await goalMetrics(db, page.id, today, tester.timeZone);
    views.push({ goal: { id: page.id, role }, focus: page.title, category: page.title, commitmentStreaks: m.commitmentStreaks, bestStreak: m.bestStreak, hitRate: m.hitRate });
  }
  return views;
}

/**
 * The tester list (#63): every tester, the ones with something to look at first, then most recently
 * texting. The badge counts unseen alerts plus waiting suggestions whose alert is already seen, so a
 * waiting suggestion and its own alert count once, plus open console drafts (#214, `countsOnBadge`).
 */
export async function testerRows(db: Db, now: Date): Promise<TesterRow[]> {
  const all = await db.select().from(testers);
  const unseen = await db.select().from(consoleMessages).where(and(eq(consoleMessages.kind, "alert"), isNull(consoleMessages.seenAt)));
  const waiting = await db.select().from(suggestions).where(eq(suggestions.decision, "waiting"));
  const drafts = (await db.select().from(consoleMessages).where(and(eq(consoleMessages.kind, "draft"), eq(consoleMessages.draftStatus, "draft")))).filter(countsOnBadge);
  const out: TesterRow[] = [];
  for (const tester of all) {
    const views = await goalViews(db, tester, testerNow(tester, now));
    const [lastText] = await db
      .select()
      .from(messages)
      .where(eq(messages.contactNumber, tester.phone))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(1);
    const alerts = unseen.filter((a) => a.testerId === tester.id);
    const flagged = new Set(alerts.map((a) => a.suggestionId).filter(Boolean));
    out.push({
      tester,
      focus: views.find((v) => v.goal.role === "focus"),
      lastText,
      alertsWaiting: alerts.length,
      suggestionsWaiting: waiting.filter((s) => s.testerId === tester.id && !flagged.has(s.id)).length,
      draftsWaiting: drafts.filter((d) => d.testerId === tester.id).length,
    });
  }
  const at = (r: TesterRow) => (r.lastText ? messageTime(r.lastText).getTime() : r.tester.createdAt.getTime());
  const needs = (r: TesterRow) => (r.alertsWaiting + r.suggestionsWaiting + r.draftsWaiting > 0 ? 1 : 0);
  return out.sort((a, b) => needs(b) - needs(a) || at(b) - at(a));
}


/** What every tab's header shows. */
export interface TesterHeader {
  tester: Tester;
  titles: Map<string, Goal>;
  goals: GoalView[];
  /** The break they asked for, while it's on. */
  pause?: Pause;
  alertsWaiting: number;
  /** Waiting suggestions whose alert is already seen (or that never had one). */
  suggestionsWaiting: number;
  /** #214: console chat drafts waiting for a founder's Do it (see `countsOnBadge`). */
  draftsWaiting: number;
  /** Their onboarding call (#282), if one was started. */
  call?: OnboardingCall;
  /** Onboarding is open: the Onboarding tab shows. */
  onboarding: boolean;
}

export async function testerHeader(db: Db, testerId: string, now: Date): Promise<TesterHeader | undefined> {
  const [tester] = await db.select().from(testers).where(eq(testers.id, testerId));
  if (!tester) return undefined;
  const titles = await goalTitles(db);
  const alerts = await db
    .select({ suggestionId: consoleMessages.suggestionId })
    .from(consoleMessages)
    .where(and(eq(consoleMessages.testerId, testerId), eq(consoleMessages.kind, "alert"), isNull(consoleMessages.seenAt)));
  const waiting = await db
    .select({ id: suggestions.id })
    .from(suggestions)
    .where(and(eq(suggestions.testerId, testerId), eq(suggestions.decision, "waiting")));
  // Counted as on the home list: a waiting suggestion and its own unseen alert count once.
  const flagged = new Set(alerts.map((a) => a.suggestionId).filter(Boolean));
  const call = await getCall(db, testerId);
  return {
    ...(call ? { call } : {}),
    onboarding: onboardingOpen(tester, call),
    tester,
    titles,
    goals: await goalViews(db, tester, now),
    pause: await activePause(db, tester.id),
    alertsWaiting: alerts.length,
    suggestionsWaiting: waiting.filter((s) => !flagged.has(s.id)).length,
    draftsWaiting: (await openDrafts(db, testerId)).filter(countsOnBadge).length,
  };
}

/** Items a thread shows at first, and per "load older". */
export const CHUNK = 50;

/** Where a chunk starts: older than (or at) `before`, or newer than `after`. */
export interface ChunkCursor {
  before?: Date;
  after?: Date;
}

/** One item in the console chat: a thread line (alerts live in their own section) or a next-step suggestion as a card. */
/** #434: the text behind a card: its scheduled entry (the words, the lock, where it stands) and, once out, what went. */
export interface CardText {
  entry?: ScheduleEntry;
  sent?: string;
}
export type ThreadItem =
  /** `delivery` (#168): Sendblue's status for the text that carried a request, or raised a next step (#494). */
  | ({ type: "line"; id: string; at: Date; line: ConsoleMessage; delivery?: string | null } & CardText)
  | ({ type: "suggestion"; id: string; at: Date; suggestion: Suggestion; delivery?: string | null } & CardText);

/** #494: the status of the text that raised each next step (its newest entry's), for the cards; none for one without a text yet. */
export type Deliveries = Map<string, string | null>;
async function nextStepDeliveries(db: Db, ideas: Suggestion[]): Promise<Deliveries> {
  if (!ideas.length) return new Map();
  const rows = await db
    .select({ ref: scheduleEntries.createdByRef, status: messages.status })
    .from(scheduleEntries)
    .leftJoin(messages, eq(messages.id, scheduleEntries.messageId))
    .where(inArray(scheduleEntries.createdByRef, ideas.map((s) => `suggestion:${s.id}`)))
    .orderBy(asc(scheduleEntries.createdAt));
  return new Map(rows.map((r) => [r.ref!.slice("suggestion:".length), r.status]));
}

/** #168: each request's line, with Sendblue's status for the text that carried it; #434: every card with its text. */
async function threadItems(db: Db, lines: ConsoleMessage[], ideas: Suggestion[]): Promise<ThreadItem[]> {
  const requests = lines.filter((l) => l.kind === "request");
  const refs = [...requests.map((l) => `request:${l.id}`), ...ideas.map((s) => `suggestion:${s.id}`)];
  // The newest entry per card: a replaced or re-queued one leaves older rows behind.
  const entries = refs.length ? await db.select().from(scheduleEntries).where(inArray(scheduleEntries.createdByRef, refs)).orderBy(asc(scheduleEntries.createdAt)) : [];
  const entryOf = new Map(entries.map((e) => [e.createdByRef, e]));
  const ids = [...requests.map((l) => l.messageId), ...entries.map((e) => e.messageId)].filter((id): id is string => !!id);
  const rows = ids.length ? await db.select({ id: messages.id, status: messages.status, content: messages.content }).from(messages).where(inArray(messages.id, ids)) : [];
  const text = new Map(rows.map((r) => [r.id, r]));
  const deliveries = await nextStepDeliveries(db, ideas);
  const card = (ref: string, messageId: string | null | undefined): CardText => {
    const entry = entryOf.get(ref);
    const sent = text.get(messageId ?? entry?.messageId ?? "")?.content;
    return { ...(entry ? { entry } : {}), ...(sent ? { sent } : {}) };
  };
  return [
    ...lines.map((line) => ({
      type: "line" as const,
      id: line.id,
      at: line.createdAt,
      line,
      ...(line.messageId ? { delivery: text.get(line.messageId)?.status ?? null } : {}),
      ...(line.kind === "request" ? card(`request:${line.id}`, line.messageId) : {}),
    })),
    ...ideas.map((suggestion) => ({ type: "suggestion" as const, id: suggestion.id, at: suggestion.createdAt, suggestion, ...card(`suggestion:${suggestion.id}`, undefined), delivery: deliveries.get(suggestion.id) })),
  ];
}

/**
 * A chunk of the console chat, oldest first: the newest `limit` items at or before `before`, or
 * everything after `after` (live updates). "At or before" can repeat an item already shown at the
 * edge; the page skips ids it already has.
 */
export async function threadChunk(db: Db, testerId: string, cursor: ChunkCursor = {}, limit = CHUNK): Promise<ThreadItem[]> {
  const lineTime = cursor.after ? gt(consoleMessages.createdAt, cursor.after) : cursor.before ? lte(consoleMessages.createdAt, cursor.before) : undefined;
  const lines = await db
    .select()
    .from(consoleMessages)
    .where(and(eq(consoleMessages.testerId, testerId), ne(consoleMessages.kind, "alert"), lineTime))
    .orderBy(desc(consoleMessages.createdAt))
    .limit(limit);
  const suggestionTime = cursor.after ? gt(suggestions.createdAt, cursor.after) : cursor.before ? lte(suggestions.createdAt, cursor.before) : undefined;
  const ideas = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.testerId, testerId), suggestionTime))
    .orderBy(desc(suggestions.createdAt))
    .limit(limit);
  const items = await threadItems(db, lines, ideas);
  return items
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, limit)
    .reverse();
}

/** A chunk of their texts with ZOH, oldest first (same cursor rules as `threadChunk`). */
export async function textsChunk(db: Db, tester: Tester, cursor: ChunkCursor = {}, limit = CHUNK): Promise<Message[]> {
  const time = cursor.after ? gt(messages.createdAt, cursor.after) : cursor.before ? lte(messages.createdAt, cursor.before) : undefined;
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), time))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit);
  return rows.reverse();
}

/** Texts shown above the one "See in chat" opens at, for context. */
const CONTEXT_BEFORE = 10;

/** #218: one of their texts and everything after it, with a few before; undefined when it isn't theirs. */
export async function textsFrom(db: Db, tester: Tester, messageId: string): Promise<Message[] | undefined> {
  const [target] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.contactNumber, tester.phone)));
  if (!target) return undefined;
  const context = await textsChunk(db, tester, { before: target.createdAt }, CONTEXT_BEFORE + 1);
  const from = context[0]?.createdAt ?? target.createdAt;
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), gte(messages.createdAt, from)))
    .orderBy(asc(messages.createdAt), asc(messages.id));
}

/** Lines the "ZOH is thinking" check reads. */
const RECENT_LINES = 20;

/** The newest thread lines, oldest first, for `awaitingAnswer`. */
export async function recentLines(db: Db, testerId: string): Promise<ConsoleMessage[]> {
  const rows = await db
    .select()
    .from(consoleMessages)
    .where(and(eq(consoleMessages.testerId, testerId), ne(consoleMessages.kind, "alert")))
    .orderBy(desc(consoleMessages.createdAt))
    .limit(RECENT_LINES);
  return rows.reverse();
}

/** Seen alerts kept under "Earlier". */
export const EARLIER_ALERTS = 20;

export interface ConsoleTab {
  items: ThreadItem[];
  recent: ConsoleMessage[];
  /** Unseen first (newest first), then the latest seen ones. */
  alerts: { unseen: ConsoleMessage[]; earlier: ConsoleMessage[] };
  /** Needs you: next steps waiting for a founder's decision. */
  pending: Suggestion[];
  /** Needs you (#214): console chat drafts waiting for a founder's Do it, oldest first. */
  drafts: ConsoleMessage[];
  /** Waiting on the tester (#105): what the founders settled that hasn't played out yet. */
  waiting: { requests: ConsoleMessage[]; suggestions: Suggestion[]; deliveries: Deliveries };
}

export async function consoleTab(db: Db, testerId: string): Promise<ConsoleTab> {
  return { items: await threadChunk(db, testerId), recent: await recentLines(db, testerId), ...(await sideSection(db, testerId)) };
}

/** What sits under the chat: alerts, what needs a founder, and what waits on the tester. */
export async function sideSection(db: Db, testerId: string): Promise<SideSection> {
  const alerts = (seen: boolean) =>
    db
      .select()
      .from(consoleMessages)
      .where(and(eq(consoleMessages.testerId, testerId), eq(consoleMessages.kind, "alert"), seen ? isNotNull(consoleMessages.seenAt) : isNull(consoleMessages.seenAt)))
      .orderBy(desc(consoleMessages.createdAt))
      .limit(seen ? EARLIER_ALERTS : 500);
  const pending = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.testerId, testerId), eq(suggestions.decision, "waiting")))
    .orderBy(asc(suggestions.createdAt));
  const requests = await db
    .select()
    .from(consoleMessages)
    .where(and(eq(consoleMessages.testerId, testerId), eq(consoleMessages.kind, "request"), inArray(consoleMessages.requestStatus, ["pending", "sending"])))
    .orderBy(asc(consoleMessages.createdAt));
  const approved = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.testerId, testerId), inArray(suggestions.decision, ["approved", "changed"])))
    .orderBy(asc(suggestions.createdAt));
  const open = approved.filter(stillOpen);
  const waiting = { requests, suggestions: open, deliveries: await nextStepDeliveries(db, open) };
  return { alerts: { unseen: await alerts(false), earlier: await alerts(true) }, pending, drafts: await openDrafts(db, testerId), waiting };
}

export type SideSection = Pick<ConsoleTab, "alerts" | "pending" | "drafts" | "waiting">;

/** The chat cards the page still shows as live (#105), as they stand now: this tester's only. */
export async function liveItems(db: Db, testerId: string, ids: string[]): Promise<ThreadItem[]> {
  if (!ids.length) return [];
  const lines = await db
    .select()
    .from(consoleMessages)
    .where(and(eq(consoleMessages.testerId, testerId), inArray(consoleMessages.id, ids), ne(consoleMessages.kind, "alert")));
  const ideas = await db.select().from(suggestions).where(and(eq(suggestions.testerId, testerId), inArray(suggestions.id, ids)));
  return threadItems(db, lines, ideas);
}

/**
 * #445: every goal page of theirs as the founders read it: commitments with their milestones, rhythms, steps with
 * their verdicts, logs and the summary lines. Active goals first, then the rest, newest first.
 */
export async function goalPageViews(db: Db, tester: Tester, now: Date): Promise<GoalPageView[]> {
  const pages = await db.select().from(memoryPages).where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "goal"))).orderBy(desc(memoryPages.updatedAt));
  const date = localDate(now, tester.timeZone);
  const live = (p: { status: string | null }) => (p.status === "active" ? 0 : 1);
  return Promise.all([...pages].sort((a, b) => live(a) - live(b)).map((p) => goalPageView(db, p.id, "planning_pass", date, tester.timeZone)));
}

/** #465 N14: a step entry with its verdict, logs and proof photos, for the progress tab. */
export interface ProgressStepView {
  date: string;
  text: string;
  verdict?: string;
  verdictReason?: string;
  logs: { text: string; proofFile?: string }[];
  proofs: Message[];
  reflection?: string;
  learned?: string[];
}

/** #465 N14: a lesson parsed from a note with TAKEAWAY_HEAD. */
export interface LessonView {
  text: string;
  evidence: string;
  day: string;
}

export interface ProgressTab {
  switches: { pair: string; reason: string; at: Date }[];
  /** #465 N14: steps with verdicts and logs, newest first. */
  steps: ProgressStepView[];
  suggestions: Suggestion[];
  deliveries: Deliveries;
  lessons: LessonView[];
  /** #107: every break they asked for, oldest first, shown between step days (never counted as one). */
  pauses: Pause[];
  /** Their zone, for the pauses' days and times. */
  timeZone: string;
}

export async function progressTab(db: Db, tester: Tester): Promise<ProgressTab> {
  const { memoryEntryAccountability, memoryEntrySources } = await import("../db/schema.js");

  // Steps with their judgments and logs, from the new accountability tables.
  const allSteps = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step")))
    .orderBy(desc(memoryEntries.when));

  const stepIds = allSteps.map((s) => s.entry.id);
  const judgments = stepIds.length
    ? await db
        .select({ stepId: memoryEntryAccountability.judgmentStepId, verdict: memoryEntryAccountability.verdict, reason: memoryEntryAccountability.verdictReason })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current"), inArray(memoryEntryAccountability.judgmentStepId, stepIds)))
    : [];
  const logs = stepIds.length
    ? await db
        .select({ entry: memoryEntries, detail: memoryEntryAccountability })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
        .where(and(eq(memoryEntries.type, "log"), inArray(memoryEntryAccountability.stepId, stepIds)))
    : [];
  const logIds = logs.map((l) => l.entry.id);
  const fileSources = logIds.length
    ? await db.select().from(memoryEntrySources).where(and(inArray(memoryEntrySources.entryId, logIds), eq(memoryEntrySources.kind, "file")))
    : [];
  const fileByLog = new Map(fileSources.map((f) => [f.entryId, f.refId]));

  // Proof photos by day.
  const media = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), isNotNull(messages.mediaUrl)))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  const proofsByDay = new Map<string, Message[]>();
  for (const m of media) {
    const day = localDate(messageTime(m), tester.timeZone);
    proofsByDay.set(day, [...(proofsByDay.get(day) ?? []), m]);
  }

  // Reflection notes (save_reflection writes these with reflectionHead).
  const reflectionNotes = await db
    .select({ text: memoryEntries.text, when: memoryEntries.when })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "note"), eq(memoryEntries.status, "current"), sql`${memoryEntries.text} like 'Reflection on %'`));
  const reflectionByDate = new Map<string, string>();
  for (const n of reflectionNotes) if (n.when) reflectionByDate.set(n.when, n.text);

  // Lesson notes (TAKEAWAY_HEAD prefix).
  const lessonNotes = await db
    .select({ text: memoryEntries.text, when: memoryEntries.when })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "note"), eq(memoryEntries.status, "current"), sql`${memoryEntries.text} like ${TAKEAWAY_HEAD + "%"}`));
  const lessons: LessonView[] = lessonNotes.map((n) => {
    // Parse "Takeaway (applied): the lesson text" → evidence "applied", text "the lesson text"
    const afterHead = n.text.slice(TAKEAWAY_HEAD.length);
    const closeParen = afterHead.indexOf(")");
    const evidence = closeParen >= 0 ? afterHead.slice(0, closeParen) : "applied";
    const body = closeParen >= 0 ? afterHead.slice(closeParen + 2).trim() : afterHead.trim();
    return { text: body || n.text, evidence, day: n.when ?? "" };
  });
  // Lessons by date for the step cards.
  const lessonsByDay = new Map<string, string[]>();
  for (const l of lessons) {
    if (!l.day) continue;
    lessonsByDay.set(l.day, [...(lessonsByDay.get(l.day) ?? []), l.text]);
  }

  const steps: ProgressStepView[] = allSteps.map(({ entry }) => {
    const j = judgments.find((j) => j.stepId === entry.id);
    const stepLogs = logs.filter((l) => l.detail.stepId === entry.id);
    return {
      date: entry.when ?? "",
      text: entry.text,
      verdict: j?.verdict ?? undefined,
      verdictReason: j?.reason ?? undefined,
      logs: stepLogs.map((l) => ({
        text: l.entry.text,
        proofFile: fileByLog.get(l.entry.id) ? `f:${fileByLog.get(l.entry.id)!.slice(0, 8)}` : undefined,
      })),
      proofs: proofsByDay.get(entry.when ?? "") ?? [],
      reflection: reflectionByDate.get(entry.when ?? ""),
      learned: lessonsByDay.get(entry.when ?? ""),
    };
  });

  const nextSteps = await listSuggestions(db, tester.id);
  return {
    switches: [...(await switchReasons(db, tester)).entries()].map(([pair, s]) => ({ pair, ...s })),
    steps,
    suggestions: nextSteps,
    deliveries: await nextStepDeliveries(db, nextSteps),
    lessons,
    pauses: await db.select().from(pauses).where(eq(pauses.testerId, tester.id)).orderBy(asc(pauses.startedAt)),
    timeZone: tester.timeZone,
  };
}

/** A media text the console may show: inbound, ours in the bucket, and from a tester we know. */
export async function mediaMessage(db: Db, messageId: string): Promise<Message | undefined> {
  const [row] = await db
    .select({ message: messages })
    .from(messages)
    .innerJoin(testers, eq(testers.phone, messages.contactNumber))
    .where(and(eq(messages.id, messageId), isNotNull(messages.mediaKey), isNull(messages.mediaDeletedAt)));
  return row?.message;
}

/** Unseen alerts across every tester, newest first. */
/** #69: ids of next steps still waiting for the founders' decision, across everyone. */
export async function waitingSuggestionIds(db: Db): Promise<Set<string>> {
  const rows = await db.select({ id: suggestions.id }).from(suggestions).where(eq(suggestions.decision, "waiting"));
  return new Set(rows.map((r) => r.id));
}

export async function waitingAlerts(db: Db, testerIds?: string[]): Promise<ConsoleMessage[]> {
  return db
    .select()
    .from(consoleMessages)
    .where(
      and(
        eq(consoleMessages.kind, "alert"),
        isNull(consoleMessages.seenAt),
        testerIds ? inArray(consoleMessages.testerId, testerIds) : undefined,
      ),
    )
    .orderBy(desc(consoleMessages.createdAt));
}

/** #435: texts sent to them since their last reply (ZOH's and the founders'), for a founder text's card. #494: not ones they never got. */
export async function textsSinceReply(db: Db, tester: Pick<Tester, "phone" | "contextStartedAt">): Promise<number> {
  const at = sql<string>`coalesce(${messages.sentAt}, ${messages.createdAt})`;
  const mine = and(eq(messages.contactNumber, tester.phone), gte(messages.createdAt, tester.contextStartedAt));
  const [heard] = await db.select({ at: sql<string | null>`max(${at})` }).from(messages).where(and(mine, eq(messages.direction, "inbound")));
  const [row] = await db
    .select({ n: count() })
    .from(messages)
    .where(and(mine, eq(messages.direction, "outbound"), arrived(), heard?.at ? sql`${at} > ${new Date(heard.at)}` : undefined));
  return row?.n ?? 0;
}
