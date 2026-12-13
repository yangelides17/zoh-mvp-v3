import { and, desc, eq, gt, gte, isNotNull, isNull, lt, notExists } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { recentConversation } from "../db/messages.js";
import { memoryForgotten, messages, onboardingCalls, stepDays, type Message, type StepDay, type Tester } from "../db/schema.js";
import { currentBrief } from "../schedule/brief.js";
import { gapsLine, newGaps, noteGaps, read, type Gaps } from "../coach/gaps.js";
import { notesSections } from "./person.js";
import { withDaySteps } from "../tracker/quiet.js";
import { addDays, serviceDate, weekdayOf, zonedTime } from "../time.js";
import { memoryStart, messageRef, sentTime, stepPath, switchReasons } from "./helpers.js";
import {
  ensureRequiredPages,
  getChildren,
  getDailies,
  getEntries,
  getEntrySourcesBatch,
  getGoalPage,
  getPages,
  entryRef,
  pageRef,
} from "./store.js";
import type { MemoryEntry, MemoryPage } from "../db/schema.js";

/**
 * What the coach sees once a tester's plan is locked: a memory block in place of the long
 * history, plus recent texts word for word.
 */

/** Daily docs shown on every reply, newest first. */
export const DAILY_DOCS_SHOWN = 7;
/** #311: step days shown in the step history (the days before yesterday; yesterday is on the sheet). */
export const STEP_HISTORY_DAYS = 14;
/** #311: files they sent, listed by ref so an earlier one can be opened. */
export const FILES_SHOWN = 10;
/** #311: the brief's label: what it is, and that its notes on what to send are for planned texts, not replies. */
export const BRIEF_LABEL = "THE PLANNER'S ACCOUNT OF THEIR WEEK (its notes on what to send are for planned texts)";
/** Never fewer recent texts than this, word for word, however quiet the last two days were. */
export const MIN_HISTORY_TEXTS = 30;

/** Memory takes over from the long history only once the plan is locked; onboarding and planning see everything. */
export function usesMemory(tester: Pick<Tester, "phase">): boolean {
  return tester.phase === "active";
}

/**
 * The texts the coach reads word for word. Before the plan locks: the whole conversation since
 * their context started (up to `cap`). After: since memoryThrough (as a date → timestamp),
 * never fewer than MIN_HISTORY_TEXTS.
 */
export async function coachHistory(db: Db, tester: Tester, now: Date, cap: number): Promise<Message[]> {
  if (!usesMemory(tester)) return recentConversation(db, tester.phone, cap, tester.contextStartedAt);

  if (tester.memoryThrough) {
    const since = zonedTime(addDays(tester.memoryThrough, 1), "00:00", tester.timeZone);
    const recent = await db
      .select()
      .from(messages)
      .where(and(eq(messages.contactNumber, tester.phone), gte(messages.createdAt, tester.contextStartedAt), gte(sentTime, since)))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(cap);
    if (recent.length >= MIN_HISTORY_TEXTS) return recent.reverse();
  }
  return recentConversation(db, tester.phone, MIN_HISTORY_TEXTS, tester.contextStartedAt);
}

/**
 * The person context (#311): what changes overnight, in the order Yanni set (Dec 4): the person card and Current
 * priorities (written nightly), the planner's brief, Coaching in full, root facts and the map, the focus goal page, the step
 * history before yesterday, the daily summaries, their recent files, and the onboarding call's notes until filed. Live
 * facts (the plan, today, yesterday, the streak) are on the status sheet. Built once per reply with the reply's clock,
 * and cached between its calls (one block: any overnight change re-caches all of it, whatever the order).
 */
export async function memoryBlock(db: Db, tester: Tester, now: Date = new Date(), opts: { stepHistoryDays?: number; gaps?: Gaps } = {}): Promise<string> {
  // #344: on a last try (`opts.gaps`), a section whose read fails is left out and named in a line under the header.
  const missed = opts.gaps && newGaps();
  const section = (name: string, load: () => Promise<string[]>) => read(missed, name, load, []);
  const sections: string[] = ["MEMORY (a tree of what you know about them; updated overnight)"];

  // 1. The person card and Current priorities (#311 PR B; none before their first night), then the planner's brief.
  sections.push(...(await section("their person card", () => notesSections(db, tester))));
  sections.push(...(await section("the planner's account of their week", () => briefSection(db, tester))));
  sections.push(...(await section("their memory pages", () => pageSections(db, tester, now))));

  // 5. The step history before yesterday.
  sections.push(
    ...(await section("their step history", async () => {
      const yesterday = addDays(serviceDate(now, await withDaySteps(db, tester, now)), -1);
      return stepHistory(db, tester, yesterday, opts.stepHistoryDays ?? STEP_HISTORY_DAYS);
    })),
  );

  // 6. Last 7 daily summaries
  sections.push(
    ...(await section("their recent days' summaries", async () => {
      const dailies = await getDailies(db, tester.id, DAILY_DOCS_SHOWN);
      return dailies.length ? [[`RECENT DAYS (newest first)`, ...dailies.map((d) => `${d.date}: ${d.summary}`)].join("\n")] : [];
    })),
  );

  // 7. Their recent files.
  sections.push(...(await section("the files they sent", () => fileIndex(db, tester))));

  // 8. #282: their onboarding call's notes, in full on every reply until (#284) the overnight pass has filed the call
  // into the pages above from its transcripts and the founders' approved card.
  sections.push(
    ...(await section("their onboarding call's notes", async () => {
      const [call] = await db.select({ notes: onboardingCalls.notes, filedAt: onboardingCalls.filedAt }).from(onboardingCalls).where(eq(onboardingCalls.testerId, tester.id));
      return call?.notes && !call.filedAt ? [`FROM THEIR ONBOARDING CALL (what they told the team on a video call before you joined)\n${call.notes}`] : [];
    })),
  );

  if (missed?.missing.size) {
    sections.splice(1, 0, gapsLine(missed.missing.keys()));
    noteGaps(opts.gaps, missed);
  }
  return sections.join("\n\n");
}

/** The tree itself: the Coaching page in full, the root's entries and map, and the focus goal's page. */
async function pageSections(db: Db, tester: Tester, now: Date): Promise<string[]> {
  const { root, coaching } = await ensureRequiredPages(db, tester, now);
  const allPages = await getPages(db, tester.id);
  const sections: string[] = [];

  // 2. Coaching page: rendered in full (About + current entries)
  const coachingEntries = (await getEntries(db, coaching.id)).filter((e) => e.status === "current" || e.status === "open");
  const rootEntries = (await getEntries(db, root.id)).filter((e) => e.status === "current" || e.status === "open");
  // #422 fix: batch-load entry sources for all entries in the memory block (one query)
  const allBlockEntryIds = [...coachingEntries, ...rootEntries].map((e) => e.id);
  // Goal entries loaded later; we'll batch those separately in renderGoalSection
  const blockSourcesMap = await getEntrySourcesBatch(db, allBlockEntryIds);

  const coachingLines = [
    `${pageRef(coaching.id)} Coaching [coaching]`,
    ...(coaching.about ? [`About: ${coaching.about}`] : []),
    ...coachingEntries.map((e) => renderEntry(e, blockSourcesMap)),
  ];
  sections.push(coachingLines.join("\n"));

  // 3. Root page: current entries (no About: the card replaces it), then every tier-1 page as a map line
  const rootLines = [`${pageRef(root.id)} ${root.title ?? tester.name ?? "Root"} [root]`, ...rootEntries.map((e) => renderEntry(e, blockSourcesMap))];
  const tier1 = allPages.filter((p) => p.parentId === root.id);
  if (tier1.length) {
    rootLines.push("Map:");
    for (const p of tier1) {
      const names = p.otherNames?.length ? ` (also: ${p.otherNames.join(", ")})` : "";
      rootLines.push(`  ${pageRef(p.id)} [${p.kind}] ${p.title}${names}${p.about ? ` — ${p.about}` : ""}`);
      const children = allPages.filter((c) => c.parentId === p.id);
      for (const c of children) {
        const cNames = c.otherNames?.length ? ` (also: ${c.otherNames.join(", ")})` : "";
        rootLines.push(`    ${pageRef(c.id)} [${c.kind}] ${c.title}${cNames}${c.about ? ` — ${c.about}` : ""}`);
      }
    }
  }
  sections.push(rootLines.join("\n"));

  // 4. Focus goal page (if the tester has one): its parent area's About, its own About + entries, and its step path
  if (tester.goalSlug) {
    const goalPage = await getGoalPage(db, tester.id, tester.goalSlug);
    if (goalPage) {
      await renderGoalSection(db, tester, goalPage, allPages, sections);
    }
  }
  return sections;
}

const STATUS: Record<NonNullable<StepDay["status"]>, string> = { done: "done", done_reduced: "done (smaller)", missed: "missed" };
const dayLabel = (date: string) => `${weekdayOf(date).slice(0, 1).toUpperCase()}${weekdayOf(date).slice(1)} ${date}`;
/** Texts from before "forget everything" are never read again; nor are step days or files from then. */

/**
 * #311: closed step days before yesterday (up to 14; #312: the step designer reads 28), with how each went in their words. Never ZOH's private take or
 * what they can now do (those stay with the founders), nor days from before "forget everything".
 */
async function stepHistory(db: Db, tester: Tester, yesterday: string, days: number): Promise<string[]> {
  // The day of "forget everything" is left out whole: what they said that morning was forgotten too.
  const since = tester.memorySince ? serviceDate(tester.memorySince, tester) : undefined;
  const rows = await db
    .select()
    .from(stepDays)
    .where(and(eq(stepDays.testerId, tester.id), lt(stepDays.date, yesterday), isNotNull(stepDays.status), ...(since ? [gt(stepDays.date, since)] : [])))
    .orderBy(desc(stepDays.date))
    .limit(days);
  if (!rows.length) return [];
  const lines = rows.map((d) => {
    const how = [
      d.note && `they said: ${d.note}`,
      d.proofSeen && `proof: ${d.proofSeen}`,
      d.reflection && `reflection: ${d.reflection}`,
      d.wentWell && `went well: ${d.wentWell}`,
      d.inTheWay && `in the way: ${d.inTheWay}`,
      d.differently && `differently: ${d.differently}`,
      d.gaps && `gaps: ${d.gaps}`,
    ].filter(Boolean);
    const moved = d.movedTime ? `, moved to ${d.movedTime} that day` : "";
    return `- ${dayLabel(d.date)}, ${STATUS[d.status!]}${moved}: ${d.step ? `"${d.step}"` : "the plan's step"}${how.length ? ` (${how.join("; ")})` : ""}`;
  });
  return [`STEP HISTORY (before yesterday, newest first; yesterday and today are on the sheet)\n${lines.join("\n")}`];
}

/** #311: the last files they sent, by ref, so one from earlier in the week can be opened (open_file).
 *  #420 fix: uses files.summary when available, falling back to message description. */
async function fileIndex(db: Db, tester: Tester): Promise<string[]> {
  const { files } = await import("../db/schema.js");
  // leftJoin can produce duplicates when a message has multiple file rows;
  // fetch more than FILES_SHOWN to allow for dupes, then dedupe by message id.
  const raw = await db
    .select({
      id: messages.id, at: messages.createdAt, type: messages.mediaContentType,
      description: messages.description, transcript: messages.transcript,
      fileSummary: files.summary,
    })
    .from(messages)
    .leftJoin(files, eq(files.messageId, messages.id))
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        eq(messages.direction, "inbound"),
        isNotNull(messages.mediaUrl),
        isNull(messages.mediaDeletedAt),
        gte(messages.createdAt, memoryStart(tester)),
        notExists(db.select({ id: memoryForgotten.id }).from(memoryForgotten).where(and(eq(memoryForgotten.testerId, tester.id), eq(memoryForgotten.messageId, messages.id)))),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(FILES_SHOWN * 3);
  if (!raw.length) return [];
  // Dedupe: one row per message, preferring whichever row has a file summary
  const byMsg = new Map<string, (typeof raw)[0]>();
  for (const r of raw) {
    const prev = byMsg.get(r.id);
    if (!prev || (!prev.fileSummary && r.fileSummary)) byMsg.set(r.id, r);
  }
  const rows = [...byMsg.values()].slice(0, FILES_SHOWN);
  const lines = rows.map((m) => {
    // #420 fix: prefer files.summary, fall back to message description
    const what = (m.fileSummary ?? m.description ?? m.transcript ?? "").replace(/\s+/g, " ").trim();
    const short = what.length > 100 ? `${what.slice(0, 100)}…` : what;
    return `- ${messageRef(m.id)} ${dayLabel(serviceDate(m.at, tester))} ${fileKind(m.type)}${short ? `: ${short}` : ""}`;
  });
  return [`FILES THEY SENT (newest first; open_file with the m: ref to see one again)\n${lines.join("\n")}`];
}

const fileKind = (type: string | null) =>
  !type ? "file" : type.startsWith("image/") ? "photo" : type.startsWith("audio/") ? "voice note" : type.startsWith("video/") ? "video" : "document";

/** #311: the planner's newest brief, from this context only (a reset or "forget everything" makes it stale). */
async function briefSection(db: Db, tester: Tester): Promise<string[]> {
  const brief = await currentBrief(db, tester.id);
  if (!brief || brief.at < memoryStart(tester)) return [];
  return [`${BRIEF_LABEL}, as of ${brief.at.toISOString().slice(0, 10)}\n${brief.brief}`];
}

/** Render one entry as a compact line, with file pointers (#422).
 *  sourcesMap: pre-loaded entry sources (batch query); falls back to no pointers if missing. */
function renderEntry(e: MemoryEntry, sourcesMap?: Map<string, { kind: string; refId: string; pages: string | null }[]>): string {
  const when = e.when ? ` (${e.when})` : "";
  const asOf = e.asOf && !e.text.includes(e.asOf) ? ` (as of ${e.asOf})` : "";
  const status = e.status === "open" ? " [open]" : "";
  const line = `- ${entryRef(e.id)} [${e.type}] ${e.text}${when}${asOf}${status}`;
  // #422: append file pointers from the batch-loaded sources
  const fileSources = (sourcesMap?.get(e.id) ?? []).filter((s) => s.kind === "file");
  if (fileSources.length === 0) return line;
  const pointers = fileSources.map((s) => {
    const pagesStr = s.pages ? ` pp. ${s.pages}` : "";
    return `\n  → full text: f:${s.refId.slice(0, 8)}${pagesStr} (read_file)`;
  });
  return line + pointers.join("");
}

/** Render the focus goal's section: parent area context, the goal page, results, milestones and the live tracker. */
async function renderGoalSection(db: Db, tester: Tester, goalPage: MemoryPage, allPages: MemoryPage[], sections: string[]): Promise<void> {
  const parent = goalPage.parentId ? allPages.find((p) => p.id === goalPage.parentId) : undefined;
  const goalEntries = (await getEntries(db, goalPage.id)).filter((e) => e.status === "current" || e.status === "open");
  // #422 fix: batch-load sources for goal entries
  const goalSourcesMap = await getEntrySourcesBatch(db, goalEntries.map((e) => e.id));
  const lines = [
    `${pageRef(goalPage.id)} ${goalPage.title} [goal, focus]`,
    ...(parent?.about ? [`Area: ${parent.title} — ${parent.about}`] : []),
    ...(goalPage.about ? [`About: ${goalPage.about}`] : []),
    ...goalEntries.map((e) => renderEntry(e, goalSourcesMap)),
  ];

  // #410: Results list (result entries on the goal page and subpages)
  const childPages = allPages.filter((p) => p.parentId === goalPage.id);
  const allGoalPageIds = [goalPage.id, ...childPages.map((c) => c.id)];
  const { memoryEntries: meTable } = await import("../db/schema.js");
  const { and: andOp, eq: eqOp, inArray: inOp, desc: descOp } = await import("drizzle-orm");
  const resultEntries = await db.select().from(meTable)
    .where(andOp(inOp(meTable.pageId, allGoalPageIds), eqOp(meTable.type, "result"), eqOp(meTable.status, "current")))
    .orderBy(descOp(meTable.when))
    .limit(10);
  if (resultEntries.length > 0) {
    const resultLines = resultEntries.map((e) => {
      const val = e.value ? `${e.value}${e.outOf ? `/${e.outOf}` : ""}${e.unit ?? ""}` : "";
      return `- ${entryRef(e.id)} ${e.text}${val ? ` (${val})` : ""}${e.when ? ` (${e.when})` : ""}`;
    });
    lines.push(`Results: ${resultLines.join("; ")}`);
  }

  // #410: open Milestones
  const milestoneEntries = await db.select().from(meTable)
    .where(andOp(inOp(meTable.pageId, allGoalPageIds), eqOp(meTable.type, "milestone"), eqOp(meTable.status, "open")))
    .orderBy(descOp(meTable.when));
  if (milestoneEntries.length > 0) {
    const mLines = milestoneEntries.map((e) => `- ${entryRef(e.id)} ${e.text}${e.when ? ` (${e.when})` : ""}`);
    lines.push(`Milestones: ${mLines.join("; ")}`);
  }

  if (goalPage.goalSlug) {
    const versions = await stepPath(db, tester.id, goalPage.goalSlug);
    if (versions.length) {
      const latest = versions.at(-1)!;
      const steps = versions.map(
        (v) => `v${v.version}: ${v.step}${v.destination ? ` → ${v.destination}` : ""}${v.endsOn ? ` (lighter, through ${v.endsOn})` : ""}${v.id === latest.id ? " (current)" : ""}`,
      );
      lines.push(`Step path: ${steps.join(" → ")}`);
      // #311: the plan itself is on the sheet (it changes mid-reply); where it's headed and why it is what it is are here.
      if (latest.destination) lines.push(`Destination: ${latest.destination}`);
      lines.push(`Why this plan (v${latest.version}): ${latest.reason}`);
    }
    const reasons = await switchReasons(db, tester);
    if (reasons.size > 0) {
      const entries = [...reasons.entries()].map(([pair, r]) => `${pair}: ${r.reason}`);
      lines.push(`Goal switches: ${entries.join("; ")}`);
    }
  }
  sections.push(lines.join("\n"));
}
