/**
 * Memory snapshot: captures the state of a tester's memory after each night (#147).
 * Used by the replay runner to record and compare memory across nights and runs.
 *
 * #268: v1 tables removed; snapshots now always read from v2 tables and map into the
 * grader's existing shape (MemoryPage / MemoryFact / MemoryLink aliases).
 */

import fs from "node:fs";
import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../../src/db/client.js";
import {
  memoryForgotten,
  memoryV2Pages,
  memoryV2Entries,
  memoryV2Links,
  memoryV2Daily,
  messages,
} from "../../src/db/schema.js";

/** A page in the grader's snapshot shape (mapped from v2). */
export interface MemoryPage {
  id: string;
  testerId: string;
  kind: string;
  title: string;
  summary: string;
  body: string;
  goalSlug: string | null;
  status: string;
  date: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A fact in the grader's snapshot shape (mapped from v2 entries). */
export interface MemoryFact {
  id: string;
  pageId: string;
  testerId: string;
  section: string;
  label: string | null;
  text: string;
  sourceMessageId: string | null;
  day: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A link in the grader's snapshot shape (mapped from v2 links). */
export interface MemoryLink {
  id: string;
  testerId: string;
  fromPageId: string;
  toPageId: string;
  kind: string;
  createdAt: Date;
}

/** A fact row extended with the source message's text for traceability. */
export type SnapshotFact = MemoryFact & { sourceText: string | null };

export interface MemorySnapshot {
  pages: MemoryPage[];
  facts: SnapshotFact[];
  links: MemoryLink[];
  forgotten: Array<{ id: string; testerId: string; messageId: string; createdAt: Date }>;
}

/** Query all v2 memory rows for a tester at this moment. The `v2` parameter is kept for call-site compat but ignored. */
export async function takeSnapshot(db: Db, testerId: string, _v2 = true): Promise<MemorySnapshot> {
  const v2Pages = await db.select().from(memoryV2Pages).where(eq(memoryV2Pages.testerId, testerId));
  const v2Entries = await db.select().from(memoryV2Entries).where(eq(memoryV2Entries.testerId, testerId));
  const v2Links = await db.select().from(memoryV2Links);
  const v2Dailies = await db.select().from(memoryV2Daily).where(eq(memoryV2Daily.testerId, testerId));
  const forgotten = await db.select().from(memoryForgotten).where(eq(memoryForgotten.testerId, testerId));

  // Look up source texts for entries
  const sourceIds = v2Entries.map((e) => e.sourceMessageId).filter((id): id is string => id !== null);
  const sourceMap = new Map<string, string>();
  if (sourceIds.length > 0) {
    const sourceRows = await db.select({ id: messages.id, content: messages.content }).from(messages).where(inArray(messages.id, sourceIds));
    for (const row of sourceRows) {
      if (row.content) sourceMap.set(row.id, row.content);
    }
  }

  // Map v2 pages into MemoryPage shape for the grader
  const pages: MemoryPage[] = v2Pages.map((p) => ({
    id: p.id,
    testerId: p.testerId,
    kind: p.kind,
    title: p.title,
    summary: p.about,
    body: "",
    goalSlug: p.goalSlug,
    status: p.status,
    date: null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }));

  // Add daily summaries as "daily" pages
  for (const d of v2Dailies) {
    pages.push({
      id: d.id,
      testerId: d.testerId,
      kind: "daily",
      title: d.date,
      summary: d.summary,
      body: d.summary,
      goalSlug: null,
      status: "active",
      date: d.date,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    });
  }

  // Map v2 entries into MemoryFact shape
  const facts: SnapshotFact[] = v2Entries.map((e) => ({
    id: e.id,
    pageId: e.pageId,
    testerId: e.testerId,
    section: `${e.type}:${e.status}`,
    label: e.when ?? null,
    text: e.text + (e.detail ? ` (${e.detail})` : ""),
    sourceMessageId: e.sourceMessageId,
    day: e.learnedOn,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    sourceText: e.sourceMessageId ? (sourceMap.get(e.sourceMessageId) ?? null) : null,
  }));

  // Map v2 links
  const links: MemoryLink[] = v2Links.map((l) => ({
    id: l.id,
    testerId: v2Pages[0]?.testerId ?? testerId,
    fromPageId: l.fromPageId,
    toPageId: l.toPageId,
    kind: l.kind,
    createdAt: l.createdAt,
  }));

  return { pages, facts, links, forgotten };
}

/** Remove source message IDs, source text and forgotten message IDs so the grader sees only structure. */
export function stripForGrader(snapshot: MemorySnapshot): MemorySnapshot {
  return {
    pages: snapshot.pages.map((p) => ({ ...p })),
    facts: snapshot.facts.map((f) => ({ ...f, sourceMessageId: null, sourceText: null })),
    links: snapshot.links.map((l) => ({ ...l })),
    forgotten: snapshot.forgotten.map((f) => ({ ...f, messageId: "" })),
  };
}

/** Write a snapshot's JSON and rendered text to files in the run directory. */
export function saveSnapshot(dir: string, day: number, snapshot: MemorySnapshot, rendered: string): void {
  const pad = String(day).padStart(2, "0");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `night-${pad}.json`), JSON.stringify(snapshot, null, 2));
  fs.writeFileSync(path.join(dir, `night-${pad}.txt`), rendered);
}
