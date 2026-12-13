/**
 * #420 layer 1: accountability kinds and structure.
 *
 * Tests the data model: entry types, detail table, milestone tools, structure checks,
 * views, summaries, replace chain, and rebuild partition.
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries,
  memoryPages,
  messages,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { addEntry, addAccountabilityDetail, getAccountabilityDetail, updateAccountabilityDetail, resolveToCurrentVersion, createPage, replaceEntry, deleteMemoryKeepAccountability } from "../src/memory/store.js";
import {
  insertMilestone,
  moveMilestone,
  replaceMilestone,
  closeMilestone,
  dropMilestone,
  getMilestonesForCommitment,
  getCommitmentsForGoal,
  orderKeyBetween,
} from "../src/memory/milestone-tools.js";
import { verifyQuotedYes } from "../src/memory/quoted-yes.js";
import { checkDuplicateLog, checkGoalHasCommitment } from "../src/memory/structure-checks.js";
import { computeAdherence, computePatterns, checkStallSignal, computeStreak, goalPageView } from "../src/memory/views.js";
import { makeDb } from "./helpers.js";
import { eq } from "drizzle-orm";

let db: Db;
let client: PGlite;
let tester: Tester;
let goalPage: MemoryPage;
let rootPage: MemoryPage;
let areaPage: MemoryPage;
let commitmentEntry: MemoryEntry;
let inboundMsg: Message;
const TZ = "America/New_York";
const NOW = new Date("2026-12-10T15:00:00Z");

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  client = handle.client;

  // Create tester
  [tester] = (await db.insert(testers).values({
    phone: "+15551234567",
    name: "Test Tester",
    phase: "active",
    timeZone: TZ,
    timeZoneStatus: "confirmed",
    consentAt: NOW,
    contextStartedAt: NOW,
  }).returning()) as [Tester];

  // Create a message from the tester (for quoted-yes)
  [inboundMsg] = (await db.insert(messages).values({
    direction: "inbound",
    contactNumber: tester.phone,
    content: "Yes, I commit to studying 2 hours a day for the AUD exam",
    createdAt: NOW,
  }).returning()) as [Message];

  // Create memory tree: root → area → goal page
  const rootResult = await createPage(db, tester.id, { kind: "root", title: "Root" }, NOW);
  if (!rootResult.ok) throw new Error(rootResult.error);
  rootPage = rootResult.value;

  const areaResult = await createPage(db, tester.id, { kind: "area", title: "Career", parentId: rootPage.id }, NOW);
  if (!areaResult.ok) throw new Error(areaResult.error);
  areaPage = areaResult.value;

  const goalResult = await createPage(db, tester.id, { kind: "goal", title: "Pass the AUD exam", parentId: areaPage.id }, NOW);
  if (!goalResult.ok) throw new Error(goalResult.error);
  goalPage = goalResult.value;

  // Create a commitment entry
  commitmentEntry = await addEntry(db, {
    pageId: goalPage.id,
    testerId: tester.id,
    type: "commitment",
    text: "Study 2 hours a day for the AUD exam",
    sourceMessageId: inboundMsg.id,
  }, NOW);
  await addAccountabilityDetail(db, commitmentEntry.id, tester.id, {
    quotedYes: "I commit to studying 2 hours a day",
    quoteMessageId: inboundMsg.id,
    routeVersion: 0,
  });
});

// ─── Detail CRUD ────────────────────────────────────────────────────────

describe("accountability detail CRUD", () => {
  it("creates and reads a detail row", async () => {
    const detail = await getAccountabilityDetail(db, commitmentEntry.id);
    expect(detail).not.toBeNull();
    expect(detail!.quotedYes).toBe("I commit to studying 2 hours a day");
    expect(detail!.routeVersion).toBe(0);
  });

  it("updates a detail row", async () => {
    await updateAccountabilityDetail(db, commitmentEntry.id, { routeVersion: 1 });
    const detail = await getAccountabilityDetail(db, commitmentEntry.id);
    expect(detail!.routeVersion).toBe(1);
  });

  it("returns null for a knowledge entry", async () => {
    const fact = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "fact",
      text: "Studies accounting", sourceMessageId: inboundMsg.id,
    }, NOW);
    const detail = await getAccountabilityDetail(db, fact.id);
    expect(detail).toBeNull();
  });
});

// ─── Milestone tools ────────────────────────────────────────────────────

describe("milestone tools", () => {
  it("inserts milestones in order and labels them M1, M2, M3", async () => {
    const r1 = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Section 1", seenVersion: 0,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.milestones).toHaveLength(1);
    expect(r1.milestones[0]!.label).toBe("M1");

    const r2 = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: "M1", beforeLabel: null, text: "Section 2", seenVersion: 1,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.milestones).toHaveLength(2);
    expect(r2.milestones[1]!.label).toBe("M2");

    const r3 = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: "M1", beforeLabel: "M2", text: "Section 1.5", seenVersion: 2,
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.milestones).toHaveLength(3);
    expect(r3.milestones.map((m) => m.entry.text)).toEqual(["Section 1", "Section 1.5", "Section 2"]);
  });

  it("refuses insert between non-adjacent milestones", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "A", seenVersion: 0 });
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M1", beforeLabel: null, text: "B", seenVersion: 1 });
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M2", beforeLabel: null, text: "C", seenVersion: 2 });

    const result = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: "M1", beforeLabel: "M3", text: "Bad insert", seenVersion: 3,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not adjacent/);
  });

  it("refuses insert with stale seen_version", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "A", seenVersion: 0 });

    const result = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "B", seenVersion: 0, // stale
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Route changed/);
  });

  it("closes a milestone by citing a log", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Section 1", seenVersion: 0 });

    // Create a log entry
    const log = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "Finished section 1", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);

    const result = await closeMilestone(db, {
      commitmentId: commitmentEntry.id, milestoneLabel: "M1", logEntryId: log.id,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const closed = result.milestones.find((m) => m.label === "M1")!;
    expect(closed.entry.status).toBe("done");
  });

  it("drops a milestone with a reason", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Skippable", seenVersion: 0 });

    const result = await dropMilestone(db, {
      commitmentId: commitmentEntry.id, milestoneLabel: "M1", reason: "No longer relevant",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const dropped = result.milestones.find((m) => m.label === "M1")!;
    expect(dropped.entry.status).toBe("dropped");
    expect(dropped.detail.dropReason).toBe("No longer relevant");
  });

  it("moves a milestone to a new position", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "A", seenVersion: 0 });
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M1", beforeLabel: null, text: "B", seenVersion: 1 });
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M2", beforeLabel: null, text: "C", seenVersion: 2 });

    // Move C (M3) to before B (between A and B)
    const result = await moveMilestone(db, {
      commitmentId: commitmentEntry.id, milestoneLabel: "M3",
      afterLabel: "M1", beforeLabel: "M2", seenVersion: 3,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.milestones.map((m) => m.entry.text)).toEqual(["A", "C", "B"]);
  });

  it("replaces a milestone's text and measure", async () => {
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Section 1",
      measure: { type: "total", label: "modules", amount: 9 },
      seenVersion: 0,
    });

    const result = await replaceMilestone(db, {
      commitmentId: commitmentEntry.id, milestoneLabel: "M1",
      text: "Section 1 (updated)", measure: { type: "total", label: "modules", amount: 10 },
      seenVersion: 1,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.milestones[0]!.entry.text).toBe("Section 1 (updated)");
    expect(result.milestones[0]!.detail.measureAmount).toBe("10");
  });
});

// ─── Quoted-yes verification ────────────────────────────────────────────

describe("quoted-yes verification", () => {
  it("passes when quote exists in the cited message", async () => {
    const result = await verifyQuotedYes(db, "I commit to studying 2 hours a day", inboundMsg.id, tester.id);
    expect(result.ok).toBe(true);
  });

  it("fails when quote is not in the message", async () => {
    const result = await verifyQuotedYes(db, "I never said this", inboundMsg.id, tester.id);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/does not appear/);
  });

  it("fails for an outbound message", async () => {
    const [outbound] = (await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone, content: "ZOH's reply", createdAt: NOW,
    }).returning()) as [Message];
    const result = await verifyQuotedYes(db, "ZOH's reply", outbound.id, tester.id);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not from the person/);
  });
});

// ─── Structure checks ──────────────────────────────────────────────────

describe("structure checks", () => {
  it("refuses a duplicate log (same message + milestone + amount)", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "S1", seenVersion: 0 });
    const milestones = await getMilestonesForCommitment(db, commitmentEntry.id);
    const msId = milestones[0]!.entry.id;

    // Create the first log
    const log1 = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "Did 2 modules", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, log1.id, tester.id, {
      logMilestoneId: msId, amountLabel: "modules", amountValue: "2",
    });

    // Check duplicate
    const err = await checkDuplicateLog(db, inboundMsg.id, msId, "modules", "2");
    expect(err).not.toBeNull();
  });

  it("allows a log with different amount for the same message", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "S1", seenVersion: 0 });
    const milestones = await getMilestonesForCommitment(db, commitmentEntry.id);
    const msId = milestones[0]!.entry.id;

    const log1 = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "Did 2 modules", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, log1.id, tester.id, {
      logMilestoneId: msId, amountLabel: "modules", amountValue: "2",
    });

    // Different amount for the same message
    const err = await checkDuplicateLog(db, inboundMsg.id, msId, "modules", "3");
    expect(err).toBeNull();
  });

  it("flags a goal page without a commitment after 24h", async () => {
    // Create a bare goal page
    const bareResult = await createPage(db, tester.id, { kind: "goal", title: "Bare goal", parentId: areaPage.id }, NOW);
    if (!bareResult.ok) throw new Error(bareResult.error);
    const barePage = bareResult.value;

    // Not yet 24h — should return null
    const justAfter = new Date(NOW.getTime() + 1000); // 1s after creation
    const earlyCheck = await checkGoalHasCommitment(db, barePage.id, NOW, justAfter);
    expect(earlyCheck).toBeNull();

    // After 24h — should flag
    const dayLater = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
    const lateCheck = await checkGoalHasCommitment(db, barePage.id, NOW, dayLater);
    expect(lateCheck).not.toBeNull();
  });
});

// ─── Replace chain ──────────────────────────────────────────────────────

describe("replace chain", () => {
  it("resolves from an old entry to the current version", async () => {
    // V1
    const v1 = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "commitment",
      text: "V1", sourceMessageId: inboundMsg.id,
    }, NOW);

    // V2 replaces V1
    const v2 = await replaceEntry(db, v1, {
      pageId: goalPage.id, testerId: tester.id, type: "commitment",
      text: "V2", sourceMessageId: inboundMsg.id,
    }, NOW);

    // V3 replaces V2
    const v3 = await replaceEntry(db, v2, {
      pageId: goalPage.id, testerId: tester.id, type: "commitment",
      text: "V3", sourceMessageId: inboundMsg.id,
    }, NOW);

    // Resolve from V1 → should get V3
    const resolved = await resolveToCurrentVersion(db, v1.id);
    expect(resolved).toBe(v3.id);
  });

  it("returns the same ID if no successor exists", async () => {
    const resolved = await resolveToCurrentVersion(db, commitmentEntry.id);
    expect(resolved).toBe(commitmentEntry.id);
  });
});

// ─── Views and summaries ────────────────────────────────────────────────

describe("views and summaries", () => {
  async function addStepWithVerdict(when: string, verdict: "kept" | "partly_kept" | "missed" | "excused") {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: `Step on ${when}`, when, sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, {
      verdict, verdictReason: `Judged ${verdict}`,
    });
    return step;
  }

  it("computes adherence from step judgments", async () => {
    // Create steps over the last 4 weeks
    await addStepWithVerdict("2026-12-01", "kept");
    await addStepWithVerdict("2026-12-02", "kept");
    await addStepWithVerdict("2026-12-03", "missed");
    await addStepWithVerdict("2026-12-04", "excused");
    await addStepWithVerdict("2026-12-05", "kept");

    const adherence = await computeAdherence(db, goalPage.id, "2026-12-10");
    expect(adherence).not.toBeNull();
    expect(adherence).toMatch(/3 of 5 kept/);
    expect(adherence).toMatch(/1 excused/);
    expect(adherence).toMatch(/streak 2/); // Last 2 are kept/excused
  });

  it("computes pattern counts", async () => {
    await addStepWithVerdict("2026-12-05", "excused");
    await addStepWithVerdict("2026-12-06", "excused");
    await addStepWithVerdict("2026-12-07", "excused");
    await addStepWithVerdict("2026-12-08", "excused");
    await addStepWithVerdict("2026-12-09", "missed");
    await addStepWithVerdict("2026-12-10", "missed");

    const patterns = await computePatterns(db, goalPage.id, "2026-12-10");
    expect(patterns.excused7d).toBe(4);
    expect(patterns.missRunLength).toBe(2);
  });

  it("detects stall signal (14 days without progress)", async () => {
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Target", seenVersion: 0,
    });

    // No logs → stall signal should fire after 14 days
    // Use a date far enough in the future from the actual test execution time
    const futureDate = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const stall = await checkStallSignal(db, commitmentEntry.id, futureDate);
    expect(stall).not.toBeNull();
    expect(stall!.daysSinceProgress).toBeGreaterThanOrEqual(14);
  });

  it("computes streak correctly (missed breaks it)", async () => {
    await addStepWithVerdict("2026-12-01", "kept");
    await addStepWithVerdict("2026-12-02", "kept");
    await addStepWithVerdict("2026-12-03", "missed");
    await addStepWithVerdict("2026-12-04", "kept");
    await addStepWithVerdict("2026-12-05", "excused");
    await addStepWithVerdict("2026-12-06", "kept");

    const streak = await computeStreak(db, goalPage.id, "2026-12-10");
    expect(streak.length).toBe(3); // kept, excused, kept after the miss
    expect(streak.excused).toBe(1);
  });

  it("builds a goal page view for the coach", async () => {
    await addStepWithVerdict("2026-12-10", "kept");
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Target", seenVersion: 0,
    });

    const view = await goalPageView(db, goalPage.id, "coach", "2026-12-10");
    expect(view.page.id).toBe(goalPage.id);
    expect(view.commitments).toHaveLength(1);
    expect(view.commitments[0]!.label).toBe("C1");
    expect(view.steps.length).toBeGreaterThanOrEqual(1);
  });
});

// ─── Order key helpers ──────────────────────────────────────────────────

describe("orderKeyBetween", () => {
  it("produces a key between two values", () => {
    expect(orderKeyBetween("1", "2")).toBe("1.5");
    expect(orderKeyBetween("1", "1.5")).toBe("1.25");
  });

  it("produces a key after the last (null high)", () => {
    const key = orderKeyBetween("3", null);
    expect(parseFloat(key)).toBeGreaterThan(3);
  });

  it("produces a key before the first (null low)", () => {
    const key = orderKeyBetween(null, "1");
    expect(parseFloat(key)).toBeLessThan(1);
  });
});

// ─── Rebuild partition ──────────────────────────────────────────────────

describe("rebuild partition", () => {
  it("keeps accountability entries and goal pages, deletes knowledge", async () => {
    // Add a knowledge entry
    const fact = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "fact",
      text: "Studies accounting", sourceMessageId: inboundMsg.id,
    }, NOW);

    // Add a step (accountability)
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study session", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { period: "day" });

    // Run the rebuild partition
    await deleteMemoryKeepAccountability(db, tester.id);

    // The commitment and step should still exist
    const remaining = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    const types = remaining.map((e) => e.type);
    expect(types).toContain("commitment");
    expect(types).toContain("step");
    // The fact should be gone
    expect(types).not.toContain("fact");

    // The goal page should still exist
    const pages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    expect(pages.some((p) => p.kind === "goal")).toBe(true);
  });
});
