/**
 * #261: standalone v2 memory seeder from a lab night-28 fixture, for use outside the
 * full eval harness. Loads the fixture, converts to v2 format, and seeds the database.
 */

import fs from "node:fs";
import path from "node:path";
import type { Db } from "../src/db/client.js";
import type * as schema from "../src/db/schema.js";
import { addV2Entry, createV2Page, ensureV2RequiredPages, writeV2Daily } from "../src/memory/v2-store.js";
import { insertOutbound } from "../src/db/messages.js";
import type { MemorySnapshot } from "./memory-lab/snapshot.js";

const DAY_MS = 24 * 60 * 60_000;

/**
 * Seed v2 memory from a lab night-28 fixture (rob-night-28.json etc.).
 * Creates the page tree, entries, and daily summaries.
 */
export async function seedV2MemoryFromFixture(
  db: Db,
  tester: schema.Tester,
  scenarioName: string,
  now: Date,
): Promise<void> {
  const fixturePath = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "memory-v2", `${scenarioName}-night-28.json`);
  const snapshot = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as MemorySnapshot;

  const at = new Date(now.getTime() - 30 * DAY_MS);

  // Create a placeholder message for entry sources
  const placeholder = await insertOutbound(db, {
    contactNumber: tester.phone,
    lineNumber: null,
    content: "(memory seed placeholder)",
    sendblueHandle: null,
    status: null,
    inReplyTo: null,
    createdAt: at,
  });

  // Ensure required pages exist
  const required = await ensureV2RequiredPages(db, tester, at);
  const pageByTitle = new Map<string, schema.MemoryV2Page>();
  pageByTitle.set("Root", required.root);
  pageByTitle.set("Coaching", required.coaching);
  pageByTitle.set("People", required.people);
  pageByTitle.set("Places", required.places);

  // Process daily pages first
  for (const p of snapshot.pages) {
    if (p.kind === "daily") {
      const dateStr = p.date ?? p.title;
      const summary = p.summary ?? p.body ?? "";
      if (dateStr && summary) {
        await writeV2Daily(db, tester.id, dateStr, summary, [], at);
      }
    }
  }

  // Process non-daily pages: areas/projects first (tier 1), then leaves (tier 2)
  const tier1Kinds = new Set(["area", "project", "coaching", "people", "places"]);
  const tier2Kinds = new Set(["person", "place", "goal"]);
  const toProcess = snapshot.pages.filter((p) => {
    const kind = p.kind as string;
    return kind !== "daily" && kind !== "self" && kind !== "preferences" && kind !== "subject" && kind !== "root";
  });

  // Tier 1 pages (areas, projects)
  for (const p of toProcess.filter((pp) => tier1Kinds.has(pp.kind as string))) {
    const kind = p.kind as string;
    if (kind === "coaching" || kind === "people" || kind === "places") continue; // already created
    const parentId = required.root.id;
    const result = await createV2Page(db, tester.id, {
      kind: kind as schema.MemoryV2Page["kind"],
      title: p.title,
      about: p.summary ?? "",
      parentId,
      goalSlug: p.goalSlug ?? undefined,
    }, at);
    if (result.ok) pageByTitle.set(p.title, result.value);
  }

  // Tier 2 pages (person, place, goal)
  for (const p of toProcess.filter((pp) => tier2Kinds.has(pp.kind as string))) {
    const kind = p.kind as string;
    let parentId: string | undefined;
    if (kind === "person") parentId = required.people.id;
    else if (kind === "place") parentId = required.places.id;
    else if (kind === "goal") {
      // Find an area page as parent
      const area = toProcess.find((pp) => (pp.kind as string) === "area");
      parentId = area ? pageByTitle.get(area.title)?.id : required.root.id;
    }
    if (!parentId) parentId = required.root.id;

    const result = await createV2Page(db, tester.id, {
      kind: kind as schema.MemoryV2Page["kind"],
      title: p.title,
      about: p.summary ?? "",
      parentId,
      goalSlug: p.goalSlug ?? undefined,
    }, at);
    if (result.ok) pageByTitle.set(p.title, result.value);
  }

  // Add entries to their pages
  for (const p of snapshot.pages) {
    if (p.kind === "daily") continue;
    const page = pageByTitle.get(p.title);
    if (!page) continue;
    const pageFacts = snapshot.facts.filter((f) => f.pageId === p.id);
    for (const f of pageFacts) {
      const [type, status] = f.section.split(":") as [string, string];
      const entryType = type as "fact" | "note" | "unsure" | "todo" | "event" | "followup";
      const entryStatus = (status ?? "current") as string;
      // Only add entries in valid states
      if (!["fact", "note", "unsure", "todo", "event", "followup"].includes(entryType)) continue;
      await addV2Entry(db, {
        pageId: page.id,
        testerId: tester.id,
        type: entryType,
        text: f.text,
        when: f.label ?? undefined,
        sourceMessageId: placeholder.id,
        learnedOn: f.day ?? undefined,
      }, at);
    }
  }
}
