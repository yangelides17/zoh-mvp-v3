/**
 * #302: data loading and shape analysis for the Memory Inspector tab.
 * Read-only: no writes to memory from the console.
 */

import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { localDate } from "../coach/state.js";
import type { Db } from "../db/client.js";
import {
  memoryChanges,
  memoryDaily,
  messages,
  stepDays,
  type MemoryChange,
  type MemoryDaily,
  type MemoryEntry,
  type MemoryLink,
  type MemoryPage,
  type Message,
  type OnboardingCall,
  type Tester,
} from "../db/schema.js";
import { getCall } from "../onboarding/call.js";
import { messageTime } from "../memory/helpers.js";
import {
  getAllLinks,
  getChanges,
  getEntries,
  getEntryPeople,
  getForgetTopics,
  getForgetTopicsWithDates,
  getLinks,
  getPages,
} from "../memory/store.js";
import type { MediaItem } from "./memory-view.js";

// ─── Forgotten-content filter ───────────────────────────────────────────

/**
 * Redact change summaries that mention any forgotten topic.
 * Checks the full topic and each word (≥3 chars) against the summary.
 */
export function redactChanges(changes: MemoryChange[], forgetTopics: string[]): MemoryChange[] {
  if (!forgetTopics.length) return changes;
  // Build a set of phrases to check: each full topic + each word ≥3 chars from each topic
  const phrases = new Set<string>();
  for (const t of forgetTopics) {
    const low = t.toLowerCase();
    phrases.add(low);
    for (const word of low.split(/\s+/)) {
      if (word.length >= 3) phrases.add(word);
    }
  }
  return changes.map((c) => {
    const low = c.summary.toLowerCase();
    if ([...phrases].some((p) => low.includes(p))) {
      return { ...c, summary: "(forgotten)" };
    }
    return c;
  });
}

// ─── Shape warning constants ────────────────────────────────────────────

export const OVERSIZED_THRESHOLD = 30;
export const MAX_TIER = 2;
export const DUPLICATE_TITLE_THRESHOLD = 0.8;

// ─── Types ──────────────────────────────────────────────────────────────

export interface ShapeWarning {
  pageId: string;
  pageTitle: string;
  kind: "empty" | "oversized" | "near_duplicate" | "orphan" | "too_deep";
  detail: string;
}

export interface TreeNode {
  page: MemoryPage;
  entryCount: number;
  warnings: ShapeWarning[];
  children: TreeNode[];
}

export interface EntryWithMeta {
  entry: MemoryEntry;
  change?: MemoryChange;
  people: MemoryPage[];
}

export interface PageInspector {
  page: MemoryPage;
  entries: EntryWithMeta[];
  linksIn: { link: MemoryLink; page: MemoryPage }[];
  linksOut: { link: MemoryLink; page: MemoryPage }[];
}

export interface NightRow {
  night: string;
  changes: MemoryChange[];
  daily?: MemoryDaily;
}

export interface TimelineData {
  nights: NightRow[];
  hasMore: boolean;
}

export interface ForgetItem {
  topic: string;
  at: Date;
}

export interface SummaryStrip {
  lastPassOk: boolean | null;
  lastPassAt: Date | null;
  memoryThrough: string | null;
  pageCount: number;
  entryCount: number;
  warningCount: number;
}

export interface InspectorData {
  summary: SummaryStrip;
  tree: TreeNode[];
  warnings: ShapeWarning[];
  allPages: MemoryPage[];
  forgetTopics: ForgetItem[];
  media: MediaItem[];
  call?: OnboardingCall;
  timeZone: string;
  today: string;
}

// ─── Shape warnings ─────────────────────────────────────────────────────

/** Jaccard similarity on lowered words: |A ∩ B| / |A ∪ B|. */
function titleSimilarity(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const wordsB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (wordsA.size === 0 && wordsB.size === 0) return 1;
  let intersection = 0;
  for (const w of wordsA) if (wordsB.has(w)) intersection++;
  const union = wordsA.size + wordsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function computeWarnings(pages: MemoryPage[], entryCounts: Map<string, number>): ShapeWarning[] {
  const warnings: ShapeWarning[] = [];
  const rootKinds = new Set(["root", "coaching", "people", "places"]);

  for (const page of pages) {
    const count = entryCounts.get(page.id) ?? 0;

    // Empty: no current entries (root-level structural pages exempt)
    if (count === 0 && !rootKinds.has(page.kind)) {
      warnings.push({ pageId: page.id, pageTitle: page.title, kind: "empty", detail: "No current entries" });
    }

    // Oversized
    if (count > OVERSIZED_THRESHOLD) {
      warnings.push({ pageId: page.id, pageTitle: page.title, kind: "oversized", detail: `${count} entries (threshold: ${OVERSIZED_THRESHOLD})` });
    }

    // Orphan: not root and no parent
    if (!rootKinds.has(page.kind) && !page.parentId) {
      warnings.push({ pageId: page.id, pageTitle: page.title, kind: "orphan", detail: "No parent page" });
    }

    // Too deep
    if (page.tier > MAX_TIER) {
      warnings.push({ pageId: page.id, pageTitle: page.title, kind: "too_deep", detail: `Tier ${page.tier} (max: ${MAX_TIER})` });
    }
  }

  // Near-duplicate titles
  for (let i = 0; i < pages.length; i++) {
    for (let j = i + 1; j < pages.length; j++) {
      const sim = titleSimilarity(pages[i]!.title, pages[j]!.title);
      if (sim >= DUPLICATE_TITLE_THRESHOLD) {
        warnings.push({
          pageId: pages[j]!.id,
          pageTitle: pages[j]!.title,
          kind: "near_duplicate",
          detail: `Similar to "${pages[i]!.title}" (${Math.round(sim * 100)}% overlap)`,
        });
      }
    }
  }

  return warnings;
}

// ─── Tree building ──────────────────────────────────────────────────────

export function buildTree(pages: MemoryPage[], entryCounts: Map<string, number>, warnings: ShapeWarning[]): TreeNode[] {
  const warningsByPage = new Map<string, ShapeWarning[]>();
  for (const w of warnings) {
    const arr = warningsByPage.get(w.pageId) ?? [];
    arr.push(w);
    warningsByPage.set(w.pageId, arr);
  }

  const byId = new Map(pages.map((p) => [p.id, p]));
  const childrenOf = new Map<string | null, MemoryPage[]>();
  for (const p of pages) {
    const parentKey = p.parentId;
    const arr = childrenOf.get(parentKey) ?? [];
    arr.push(p);
    childrenOf.set(parentKey, arr);
  }

  function build(parentId: string | null): TreeNode[] {
    const kids = childrenOf.get(parentId) ?? [];
    kids.sort((a, b) => a.title.localeCompare(b.title));
    return kids.map((p) => ({
      page: p,
      entryCount: entryCounts.get(p.id) ?? 0,
      warnings: warningsByPage.get(p.id) ?? [],
      children: build(p.id),
    }));
  }

  return build(null);
}

// ─── Timeline grouping ─────────────────────────────────────────────────

export function groupChangesByNight(changes: MemoryChange[], dailies: MemoryDaily[]): NightRow[] {
  const dailyByNight = new Map(dailies.map((d) => [d.date, d]));

  const nightMap = new Map<string, MemoryChange[]>();
  for (const c of changes) {
    const arr = nightMap.get(c.night) ?? [];
    arr.push(c);
    nightMap.set(c.night, arr);
  }

  // Also include nights that have a daily but no changes
  for (const d of dailies) {
    if (!nightMap.has(d.date)) nightMap.set(d.date, []);
  }

  const nights = [...nightMap.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([night, changes]) => ({
      night,
      changes,
      daily: dailyByNight.get(night),
    }));

  return nights;
}

/** One-line summary of a night's changes: "+4 entries, 1 replaced, 1 new page". */
export function nightSummary(changes: MemoryChange[]): string {
  const counts: Record<string, number> = {};
  for (const c of changes) counts[c.kind] = (counts[c.kind] ?? 0) + 1;
  const parts: string[] = [];
  if (counts.added) parts.push(`+${counts.added} ${counts.added === 1 ? "entry" : "entries"}`);
  if (counts.replaced) parts.push(`${counts.replaced} replaced`);
  if (counts.closed) parts.push(`${counts.closed} closed`);
  if (counts.corrected) parts.push(`${counts.corrected} corrected`);
  if (counts.page_created) parts.push(`${counts.page_created} new ${counts.page_created === 1 ? "page" : "pages"}`);
  return parts.join(", ") || "no changes";
}

// ─── Main data loading ──────────────────────────────────────────────────

/** Load all data for the memory inspector's summary, tree and forget views. */
export async function loadInspectorData(db: Db, tester: Tester, now: Date): Promise<InspectorData> {
  const allPages = await getPages(db, tester.id);

  // Entry counts (current/open only)
  const entryCounts = new Map<string, number>();
  let totalEntries = 0;
  for (const page of allPages) {
    const entries = await getEntries(db, page.id);
    const current = entries.filter((e) => e.status === "current" || e.status === "open").length;
    entryCounts.set(page.id, current);
    totalEntries += current;
  }

  const warnings = computeWarnings(allPages, entryCounts);
  const tree = buildTree(allPages, entryCounts, warnings);
  const forgetTopics = await getForgetTopicsWithDates(db, tester.id);

  // Media items (same as old memory tab)
  const sent = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), isNotNull(messages.mediaUrl)));
  const stepDates = new Set(
    (await db.select({ date: stepDays.date }).from(stepDays).where(eq(stepDays.testerId, tester.id))).map((d) => d.date),
  );
  const media = sent
    .map((message) => {
      const at = messageTime(message);
      const day = localDate(at, tester.timeZone);
      const search = [message.description, message.transcript, message.content].filter(Boolean).join(" ").toLowerCase();
      return { message, at, day, stepDay: stepDates.has(day), search };
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime());

  const call = await getCall(db, tester.id);

  // Summary strip: last pass info from memory_daily
  const [latestDaily] = await db
    .select()
    .from(memoryDaily)
    .where(eq(memoryDaily.testerId, tester.id))
    .orderBy(desc(memoryDaily.date))
    .limit(1);

  const summary: SummaryStrip = {
    lastPassOk: latestDaily ? true : null,
    lastPassAt: latestDaily?.createdAt ?? null,
    memoryThrough: tester.memoryThrough,
    pageCount: allPages.length,
    entryCount: totalEntries,
    warningCount: warnings.length,
  };

  return {
    summary,
    tree,
    warnings,
    allPages,
    forgetTopics,
    media,
    ...(call?.cardApprovedAt ? { call } : {}),
    timeZone: tester.timeZone,
    today: localDate(now, tester.timeZone),
  };
}

/** Load page inspector data for one page. */
export async function loadPageInspector(db: Db, testerId: string, pageId: string): Promise<PageInspector | undefined> {
  const allPages = await getPages(db, testerId);
  const page = allPages.find((p) => p.id === pageId);
  if (!page) return undefined;

  const entries = await getEntries(db, pageId);
  const topics = await getForgetTopics(db, testerId);

  // Load change records for all entries on this page, redacted for forgotten content
  const changesByEntry = new Map<string, MemoryChange>();
  if (entries.length > 0) {
    const rawChanges = await db
      .select()
      .from(memoryChanges)
      .where(and(eq(memoryChanges.testerId, testerId), eq(memoryChanges.pageId, pageId)));
    const changes = redactChanges(rawChanges, topics);
    for (const c of changes) {
      if (c.entryId && !changesByEntry.has(c.entryId)) {
        changesByEntry.set(c.entryId, c);
      }
    }
  }

  // Load people for each entry
  const entriesWithMeta: EntryWithMeta[] = await Promise.all(
    entries.map(async (entry) => ({
      entry,
      change: changesByEntry.get(entry.id),
      people: await getEntryPeople(db, entry.id),
    })),
  );

  // Links
  const links = await getLinks(db, pageId);
  const pageMap = new Map(allPages.map((p) => [p.id, p]));
  const linksOut = links
    .filter((l) => l.fromPageId === pageId)
    .map((link) => ({ link, page: pageMap.get(link.toPageId)! }))
    .filter((l) => l.page);
  const linksIn = links
    .filter((l) => l.toPageId === pageId)
    .map((link) => ({ link, page: pageMap.get(link.fromPageId)! }))
    .filter((l) => l.page);

  return { page, entries: entriesWithMeta, linksIn, linksOut };
}

/** Load timeline data (memory_changes grouped by night, plus dailies). */
export async function loadTimeline(db: Db, testerId: string, limit = 30): Promise<TimelineData> {
  const topics = await getForgetTopics(db, testerId);
  const rawChanges = await getChanges(db, testerId, limit * 10);
  const changes = redactChanges(rawChanges, topics);
  const dailies = await db
    .select()
    .from(memoryDaily)
    .where(eq(memoryDaily.testerId, testerId))
    .orderBy(desc(memoryDaily.date))
    .limit(limit);

  const nights = groupChangesByNight(changes, dailies);
  return {
    nights: nights.slice(0, limit),
    hasMore: nights.length > limit,
  };
}
