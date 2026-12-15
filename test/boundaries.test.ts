/**
 * G12 · Boundary tables.
 * Small table tests at the edges: ten or more items, the first day, the last day,
 * lower-is-better.
 *
 * Part of #465. All items in this file land in PR7 (milestones).
 * The tests exercise real milestone tool code and fail because of the actual bugs.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, seedCommitment } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries, memoryEntryAccountability,
  messages, plans, testers, type Tester,
} from "../src/db/schema.js";
import { insertMilestone, getMilestonesForCommitment } from "../src/memory/milestone-tools.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  tester = await insertTester();
});

// ── F21: twelve milestones stay in order (string-ordering bug) ──────────

describe("G12 · twelve milestones stay in order (F21, PR7)", () => {
  it.fails("milestones 1–12 are returned in insertion order", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const commitmentId = committed.commitment.id;

    // Insert 12 milestones sequentially
    for (let i = 1; i <= 12; i++) {
      await insertMilestone(db, {
        testerId: tester.id,
        commitmentId,
        text: `Milestone ${i}`,
        afterLabel: null,
        beforeLabel: null,
        goalPageId: committed.goal.id,
        seenVersion: i - 1,
      });
    }

    const milestones = await getMilestonesForCommitment(db, commitmentId);
    const texts = milestones.map((m) => m.entry.text);

    // F21: the tenth milestone sorts second because of string ordering ("10" < "2").
    // After the fix, they're in numeric/padded order.
    expect(texts).toEqual(Array.from({ length: 12 }, (_, i) => `Milestone ${i + 1}`));
  });
});
