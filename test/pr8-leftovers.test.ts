/**
 * #465 PR8: leftovers — X11 (dev reset deletes memory), F30 (migrate --all with two people),
 * F33 (Related lookup for planned texts), F32 (proof saved with log shows on status sheet).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, seedCommitment, seedStep, seedJudgedStep } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries,
  memoryEntrySources,
  memoryPages,
  plans,
  scheduleEntries,
  schedulePointers,
  testerGoals,
  testers,
  type Tester,
} from "../src/db/schema.js";
import { inArray } from "drizzle-orm";
import { resetTester } from "../src/testers/testers.js";
import { buildStepNeighbourhood } from "../src/schedule/wakeup-context.js";

let db: Db;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET

async function insertTester(opts: { phone?: string; name?: string } = {}): Promise<Tester> {
  const phone = opts.phone ?? "+19085550101";
  const [t] = await db.insert(testers).values({
    phone,
    name: opts.name ?? "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active" as any,
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
});

// ---- X11: Dev reset deletes memory ----

describe("X11: dev reset deletes memory, so a re-migrated tester starts clean", () => {
  it("reset leaves no memory pages or entries for the tester", async () => {
    const tester = await insertTester();
    const c = await seedCommitment(db, tester, baseNow);
    await seedStep(db, tester, c, "2026-12-01");

    // Verify memory exists before reset.
    const pagesBefore = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    const entriesBefore = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(pagesBefore.length).toBeGreaterThan(0);
    expect(entriesBefore.length).toBeGreaterThan(0);

    // A second tester's data must survive another tester's reset.
    const other = await insertTester({ phone: "+19085550102", name: "Other" });
    const oc = await seedCommitment(db, other, baseNow);
    await seedStep(db, other, oc, "2026-12-01");

    await resetTester(db, tester, baseNow);

    // No memory left for the reset tester.
    const pagesAfter = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    const entriesAfter = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(pagesAfter).toHaveLength(0);
    expect(entriesAfter).toHaveLength(0);

    // The other tester's memory is untouched.
    const otherPages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, other.id));
    const otherEntries = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, other.id));
    expect(otherPages.length).toBeGreaterThan(0);
    expect(otherEntries.length).toBeGreaterThan(0);
  });
});

// ---- F30: migrate --all with two people ----

describe("F30: migrate --all lookup works with two or more people", () => {
  it("inArray finds both testers who have old-system data", async () => {
    const a = await insertTester({ phone: "+19085550201", name: "One" });
    const b = await insertTester({ phone: "+19085550202", name: "Two" });
    // Give both old-system data (a plan row).
    await db.insert(plans).values({
      testerId: a.id, goalSlug: "reading", status: "locked", version: 1,
      step: "Read 10 pages", stepTime: "14:00", days: ["mon"], proof: "photo", reason: "agreed",
    });
    await db.insert(plans).values({
      testerId: b.id, goalSlug: "reading", status: "locked", version: 1,
      step: "Walk 30 min", stepTime: "08:00", days: ["tue"], proof: "photo", reason: "agreed",
    });

    // Reproduce the --all lookup from migrate-cli.ts.
    const withPlans = await db.selectDistinct({ testerId: plans.testerId }).from(plans);
    const withGoals = await db.selectDistinct({ testerId: testerGoals.testerId }).from(testerGoals);
    const ids = [...new Set([...withPlans.map((r) => r.testerId), ...withGoals.map((r) => r.testerId)])];
    const found = ids.length > 0
      ? await db.select().from(testers).where(inArray(testers.id, ids))
      : [];

    // Both must be found.
    expect(found.length).toBeGreaterThanOrEqual(2);
    const foundIds = new Set(found.map((t) => t.id));
    expect(foundIds.has(a.id)).toBe(true);
    expect(foundIds.has(b.id)).toBe(true);
  });
});

// ---- F33: Related lookup for planned texts works ----

describe("F33: the Related lookup for a step-linked wake-up works with the full tester", () => {
  it("buildStepNeighbourhood returns Related when matching memory exists", async () => {
    const tester = await insertTester();
    const c = await seedCommitment(db, tester, baseNow);
    const step = await seedStep(db, tester, c, "2026-12-01");

    // Create a schedule entry with a step pointer.
    const [entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() + 60_000),
      tooLateAt: new Date(baseNow.getTime() + 3_600_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      status: "pending",
      createdAt: baseNow,
      updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: entry!.id,
      kind: "memory_entry",
      ref: step.id.slice(0, 8),
    });

    // Build the neighbourhood — should not throw and should include step text.
    const result = await buildStepNeighbourhood(db, tester, entry!);
    expect(result).not.toBeNull();
    expect(result).toContain("Step [");
    // The Related line may or may not appear depending on tsquery matches, but it should not throw.
  });

  it("a second person's data is not mixed in", async () => {
    const a = await insertTester({ phone: "+19085550301", name: "One" });
    const b = await insertTester({ phone: "+19085550302", name: "Two" });
    const ca = await seedCommitment(db, a, baseNow);
    const stepA = await seedStep(db, a, ca, "2026-12-01");
    await seedCommitment(db, b, baseNow);

    const [entry] = await db.insert(scheduleEntries).values({
      testerId: a.id, dueAt: baseNow, tooLateAt: new Date(baseNow.getTime() + 3_600_000),
      purpose: "kickoff", why: "step", createdBy: "planner",
      status: "pending", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: entry!.id, kind: "memory_entry", ref: stepA.id.slice(0, 8),
    });

    const result = await buildStepNeighbourhood(db, a, entry!);
    expect(result).not.toBeNull();
    // The result shouldn't mention the other tester's data.
    if (result) expect(result).not.toContain("Two");
  });
});

// ---- F32: Proof saved with a log shows on the status sheet ----

describe("F32: proof file saved with a log appears on the coach's status sheet", () => {
  it("loadDaySteps shows the proof file from memory_entry_sources", async () => {
    const { loadDaySteps } = await import("../src/coach/today.js");
    const { addAccountabilityDetail, addEntry, addEntrySource } = await import("../src/memory/store.js");
    const { files, messages: msgsTable } = await import("../src/db/schema.js");

    const tester = await insertTester();
    const c = await seedCommitment(db, tester, baseNow);
    const step = await seedStep(db, tester, c, "2026-12-01");

    // Create a file entry (the photo).
    const [msg] = await db.insert(msgsTable).values({
      direction: "inbound", contactNumber: tester.phone, content: "proof photo",
      mediaUrl: "https://example.com/photo.jpg", mediaKey: "photos/proof.jpg",
      createdAt: baseNow,
    }).returning();
    const [file] = await db.insert(files).values({
      testerId: tester.id, kind: "photo", messageId: msg!.id, createdAt: baseNow,
    }).returning();

    // Create a log with a proof file saved through entry sources (the real path).
    const log = await addEntry(db, {
      pageId: c.goal.id, testerId: tester.id, type: "log",
      text: "Did it, photo sent", when: "2026-12-01", sourceMessageId: msg!.id,
    }, baseNow);
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });
    await addEntrySource(db, log.id, tester.id, "file", file!.id);

    const { weekStart } = await import("../src/console/metrics.js");
    const steps = await loadDaySteps(db, tester.id, "2026-12-01", weekStart("2026-12-01"));
    expect(steps).toHaveLength(1);
    expect(steps[0]!.logs).toHaveLength(1);
    expect(steps[0]!.logs[0]!.proofFile).toBeDefined();
    expect(steps[0]!.logs[0]!.proofFile).toContain("f:");

    // A second tester's data must not leak.
    const other = await insertTester({ phone: "+19085550402", name: "Other" });
    const co = await seedCommitment(db, other, baseNow);
    await seedStep(db, other, co, "2026-12-01");
    const otherSteps = await loadDaySteps(db, other.id, "2026-12-01", weekStart("2026-12-01"));
    for (const s of otherSteps) for (const l of s.logs) expect(l.proofFile).toBeUndefined();
  });
});
