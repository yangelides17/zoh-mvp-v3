import { and, eq, isNotNull } from "drizzle-orm";
import { localDate } from "../coach/state.js";
import type { Db } from "../db/client.js";
import { messages, stepDays, type MemoryEntry, type MemoryPage, type Message, type OnboardingCall, type Tester } from "../db/schema.js";
import { getCall } from "../onboarding/call.js";
import { messageTime } from "../memory/helpers.js";
import { findPage, getChildren, getEntries, getPages } from "../memory/store.js";
import { loadInspectorData, loadPageInspector, loadTimeline, type InspectorData, type PageInspector, type TimelineData } from "./memory-inspector.js";

/**
 * #302: Memory inspector data loading. Replaces the old card-grid data.
 * Kept: MemoryPageView for the individual page sub-route.
 */

export interface MediaItem {
  message: Message;
  at: Date;
  day: string;
  stepDay: boolean;
  search: string;
}

export interface MemoryPageView {
  page: MemoryPage;
  entries: MemoryEntry[];
  children: MemoryPage[];
}

/** Load the full inspector data for the Memory tab. */
export async function memoryInspector(db: Db, tester: Tester, now: Date): Promise<{ data: InspectorData; timeline: TimelineData }> {
  const [data, timeline] = await Promise.all([
    loadInspectorData(db, tester, now),
    loadTimeline(db, tester.id),
  ]);
  return { data, timeline };
}

/** Load page inspector for a specific page (from tree click). */
export async function memoryPageInspector(db: Db, tester: Tester, now: Date, pageId: string): Promise<{ data: InspectorData; timeline: TimelineData; inspector: PageInspector | undefined }> {
  const [data, timeline, inspector] = await Promise.all([
    loadInspectorData(db, tester, now),
    loadTimeline(db, tester.id),
    loadPageInspector(db, tester.id, pageId),
  ]);
  return { data, timeline, inspector };
}

/** One page, only if it's this tester's. For the /memory/:pid sub-route. */
export async function memoryPageView(db: Db, testerId: string, pageId: string): Promise<MemoryPageView | undefined> {
  const page = await findPage(db, testerId, pageId);
  if (!page) return undefined;
  const entries = await getEntries(db, page.id);
  const children = await getChildren(db, page.id);
  return { page, entries, children };
}
