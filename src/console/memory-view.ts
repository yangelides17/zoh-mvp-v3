import { and, eq, isNotNull } from "drizzle-orm";
import { localDate } from "../coach/state.js";
import type { Db } from "../db/client.js";
import { messages, stepDays, type MemoryEntry, type MemoryPage, type Message, type OnboardingCall, type Tester } from "../db/schema.js";
import { getCall } from "../onboarding/call.js";
import { messageTime } from "../memory/helpers.js";
import { findPage, getChildren, getEntries, getPages } from "../memory/store.js";

/**
 * Memory for the founders (#63): cards to browse and a page to read, Sentience-style. Read only, and
 * separate from `renderPage` (memory as the coach reads it), which stays as it is.
 */

export interface MemoryCard {
  page: MemoryPage;
  /** Entry count on this page. */
  entryCount: number;
  /** The about line, or the first entries' text. */
  preview: string;
  /** Lower-cased title, about, entries, for the search box. */
  search: string;
}

/** #98: one photo, voice note, video or file they sent. */
export interface MediaItem {
  message: Message;
  at: Date;
  /** Their local day it came in. */
  day: string;
  /** That day has a step day, so it links to it. */
  stepDay: boolean;
  /** Lower-cased description, transcript and words, for the search box. */
  search: string;
}

export interface MemoryTabData {
  cards: MemoryCard[];
  /** Everything they sent with media, newest first (#98). */
  media: MediaItem[];
  /** #284: their onboarding call once its card is approved (both recordings, transcripts, notes, the card). */
  call?: OnboardingCall;
  /** Their zone and local today, for the timeline and the media times. */
  timeZone: string;
  today: string;
}

/** Every v2 page as a card, most recently updated first. */
export async function memoryCards(db: Db, tester: Tester, now: Date): Promise<MemoryTabData> {
  const pages = await getPages(db, tester.id);
  const entriesByPage = new Map<string, MemoryEntry[]>();
  for (const page of pages) {
    const entries = await getEntries(db, page.id);
    entriesByPage.set(page.id, entries);
  }
  const cards = pages.map((page) => {
    const entries = (entriesByPage.get(page.id) ?? []).filter((e) => e.status === "current" || e.status === "open");
    const preview = page.about || entries.map((e) => e.text).join(" · ");
    const search = [page.title, page.about, ...entries.map((e) => e.text)].join(" ").toLowerCase();
    return { page, entryCount: entries.length, preview, search };
  });
  cards.sort((a, b) => b.page.updatedAt.getTime() - a.page.updatedAt.getTime());
  const sent = await db
    .select()
    .from(messages)
    // Theirs, and (#168) the founders' files ZOH sent them, labeled on the card.
    .where(and(eq(messages.contactNumber, tester.phone), isNotNull(messages.mediaUrl)));
  const stepDates = new Set((await db.select({ date: stepDays.date }).from(stepDays).where(eq(stepDays.testerId, tester.id))).map((d) => d.date));
  const media = sent
    .map((message) => {
      const at = messageTime(message);
      const day = localDate(at, tester.timeZone);
      const search = [message.description, message.transcript, message.content].filter(Boolean).join(" ").toLowerCase();
      return { message, at, day, stepDay: stepDates.has(day), search };
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const call = await getCall(db, tester.id);
  return { cards, media, ...(call?.cardApprovedAt ? { call } : {}), timeZone: tester.timeZone, today: localDate(now, tester.timeZone) };
}

export interface MemoryPageView {
  page: MemoryPage;
  entries: MemoryEntry[];
  children: MemoryPage[];
}

/** One v2 page, only if it's this tester's. */
export async function memoryPageView(db: Db, testerId: string, pageId: string): Promise<MemoryPageView | undefined> {
  const page = await findPage(db, testerId, pageId);
  if (!page) return undefined;
  const entries = await getEntries(db, page.id);
  const children = await getChildren(db, page.id);
  return { page, entries, children };
}
