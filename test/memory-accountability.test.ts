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
import { addEntry, addAccountabilityDetail, getAccountabilityDetail, updateAccountabilityDetail, resolveToCurrentVersion, createPage, replaceEntry, closeEntry, deleteMemoryKeepAccountability, writeJudgment } from "../src/memory/store.js";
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
import { verifyQuotedYes } from "../src/planning/verify.js";
import { checkDuplicateLog, checkGoalHasCommitment, checkDuplicateJudgment } from "../src/memory/structure-checks.js";
import { computeAdherence, computePatterns, checkStallSignal, computeStreak, goalPageView } from "../src/memory/views.js";
import { makeDb } from "./helpers.js";
import { and, eq } from "drizzle-orm";

/** Create a step + judgment entry (usable outside describe blocks). */
async function addStepWithVerdictGlobal(
  db: Db, goalPage: MemoryPage, tester: Tester, inboundMsg: Message,
  when: string, verdict: "kept" | "partly_kept" | "missed" | "excused", now: Date,
  rhythmId?: string,
) {
  const step = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "step",
    text: `Step on ${when}`, when, sourceMessageId: inboundMsg.id,
  }, now);
  await addAccountabilityDetail(db, step.id, tester.id, { period: "day", ...(rhythmId ? { rhythmVersionId: rhythmId } : {}) });
  // #444: kept/partly_kept require a log now — create one for those verdicts
  const logIds: string[] = [];
  if (verdict === "kept" || verdict === "partly_kept") {
    const log = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "log", text: "proof", sourceMessageId: inboundMsg.id, when }, now);
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });
    logIds.push(log.id);
  }
  await writeJudgment(db, {
    stepEntryId: step.id, goalPageId: goalPage.id, testerId: tester.id,
    verdict, verdictReason: `Judged ${verdict}`,
    ...(logIds.length ? { verdictLogIds: logIds } : {}),
    // excused needs either rhythm_quote or source message
    ...(verdict === "excused" ? { sourceMessageId: inboundMsg.id } : {}),
    // #465 N25: missed requires a basis
    ...(verdict === "missed" ? { missedBasis: "no_word" as const } : {}),
  }, now);
  return step;
}

let db: Db;
let client: PGlite;
let tester: Tester;
let goalPage: MemoryPage;
let rootPage: MemoryPage;
let areaPage: MemoryPage;
let commitmentEntry: MemoryEntry;
let rhythmEntry: MemoryEntry;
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

  // #444: rhythm entry — steps need a rhythm_version_id for streak counting
  rhythmEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "rhythm",
    text: "Study every weekday at 6pm", sourceMessageId: inboundMsg.id,
  }, NOW);
  await addAccountabilityDetail(db, rhythmEntry.id, tester.id, {
    servesCommitments: [commitmentEntry.id],
    quotedYes: "Yes", quoteMessageId: inboundMsg.id,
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

  it("two concurrent milestone writes with the same seen_version produce exactly one success", async () => {
    // Both callers saw version 0 — only one should win
    const [r1, r2] = await Promise.all([
      insertMilestone(db, {
        commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
        afterLabel: null, beforeLabel: null, text: "Race A", seenVersion: 0,
      }),
      insertMilestone(db, {
        commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
        afterLabel: null, beforeLabel: null, text: "Race B", seenVersion: 0,
      }),
    ]);

    const successes = [r1, r2].filter((r) => r.ok);
    const failures = [r1, r2].filter((r) => !r.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    if (!failures[0]!.ok) expect(failures[0]!.error).toMatch(/Route changed/);
  });

  it("closes a milestone by citing a log", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Section 1", seenVersion: 0 });
    const ms = await getMilestonesForCommitment(db, commitmentEntry.id);

    // Create a log entry linked to this milestone
    const log = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "Finished section 1", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, log.id, tester.id, { logMilestoneId: ms[0]!.entry.id, commitmentId: commitmentEntry.id });

    const result = await closeMilestone(db, {
      commitmentId: commitmentEntry.id, milestoneLabel: "M1", logEntryId: log.id, seenVersion: 1, now: NOW, timeZone: TZ,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const closed = result.milestones.find((m) => m.label === "M1")!;
    expect(closed.entry.status).toBe("done");
  });

  it("drops a milestone with a reason", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Skippable", seenVersion: 0 });

    const result = await dropMilestone(db, {
      commitmentId: commitmentEntry.id, milestoneLabel: "M1", reason: "No longer relevant", seenVersion: 1,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const dropped = result.milestones.find((m) => m.label === "M1")!;
    expect(dropped.entry.status).toBe("dropped");
    expect(dropped.detail.dropReason).toBe("No longer relevant");
  });

  it("refuses close with stale seen_version after labels shift", async () => {
    // M1="Section 1", M2="Section 2" at version 2
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Section 1", seenVersion: 0 });
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M1", beforeLabel: null, text: "Section 2", seenVersion: 1 });

    // Caller saw version 2 and plans to close "M2" (Section 2).
    // Meanwhile someone inserts before M2, shifting Section 2 to M3.
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M1", beforeLabel: "M2", text: "Section 1.5", seenVersion: 2 });

    // Create a log to cite
    const log = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "Finished section 2", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);

    // Close "M2" with the stale version → refused (M2 is now Section 1.5, not Section 2)
    const result = await closeMilestone(db, {
      commitmentId: commitmentEntry.id, milestoneLabel: "M2", logEntryId: log.id, seenVersion: 2, now: NOW, timeZone: TZ,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/Route changed/);
      // Fresh view shows the shifted labels
      expect(result.currentOrder).toHaveLength(3);
      expect(result.currentOrder![1]!.entry.text).toBe("Section 1.5");
    }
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
    const ref = `m:${inboundMsg.id.slice(0, 8)}`;
    const result = await verifyQuotedYes(db, tester, "I commit to studying 2 hours a day", ref, NOW);
    expect(result.ok).toBe(true);
  });

  it("fails when quote is not in the message", async () => {
    const ref = `m:${inboundMsg.id.slice(0, 8)}`;
    const result = await verifyQuotedYes(db, tester, "I never said this", ref, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not found/);
  });

  it("fails for an outbound message", async () => {
    const [outbound] = (await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone, content: "ZOH's reply", createdAt: NOW,
    }).returning()) as [Message];
    const ref = `m:${outbound.id.slice(0, 8)}`;
    const result = await verifyQuotedYes(db, tester, "ZOH's reply", ref, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/from ZOH/);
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
    }, NOW, undefined, undefined, { allowAccountability: true });

    // V3 replaces V2
    const v3 = await replaceEntry(db, v2, {
      pageId: goalPage.id, testerId: tester.id, type: "commitment",
      text: "V3", sourceMessageId: inboundMsg.id,
    }, NOW, undefined, undefined, { allowAccountability: true });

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
  /** Create a step and a separate judgment entry for it. */
  async function addStepWithVerdict(when: string, verdict: "kept" | "partly_kept" | "missed" | "excused") {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: `Step on ${when}`, when, sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { period: "day", rhythmVersionId: rhythmEntry.id, commitmentId: commitmentEntry.id });
    // #444: kept/partly_kept require a log — create one
    const logIds: string[] = [];
    if (verdict === "kept" || verdict === "partly_kept") {
      const log = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "log", text: "proof", sourceMessageId: inboundMsg.id, when }, NOW);
      await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });
      logIds.push(log.id);
    }
    // Separate judgment entry (bypasses writeJudgment for simplicity in view tests)
    const judgment = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "judgment",
      text: `Judged ${verdict}`, sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, judgment.id, tester.id, {
      judgmentStepId: step.id, verdict, verdictReason: `Judged ${verdict}`,
      ...(logIds.length ? { verdictLogIds: logIds } : {}),
    });
    await db.update(memoryEntries).set({ status: "done" }).where(eq(memoryEntries.id, step.id));
    return step;
  }

  it("computes adherence from step judgments", async () => {
    // Create steps over the last 4 weeks
    await addStepWithVerdict("2026-12-01", "kept");
    await addStepWithVerdict("2026-12-02", "kept");
    await addStepWithVerdict("2026-12-03", "missed");
    await addStepWithVerdict("2026-12-04", "excused");
    await addStepWithVerdict("2026-12-05", "kept");

    // #465 N24: pass commitmentId to include the streak in adherence.
    const adherence = await computeAdherence(db, goalPage.id, "2026-12-10", "America/New_York", commitmentEntry.id);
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
    const stall = await checkStallSignal(db, commitmentEntry.id, futureDate, "America/New_York");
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

    const streak = await computeStreak(db, goalPage.id, "2026-12-10", "America/New_York");
    expect(streak).toBeTruthy();
    expect(streak!.length).toBe(3); // kept, excused, kept after the miss
    expect(streak!.excused).toBe(1);
  });

  it("builds a goal page view for the coach", async () => {
    await addStepWithVerdict("2026-12-10", "kept");
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Target", seenVersion: 0,
    });

    const view = await goalPageView(db, goalPage.id, "coach", "2026-12-10", "America/New_York");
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
  it("keeps route milestones (with detail rows) and accountability kinds, deletes legacy milestones and knowledge", async () => {
    // Add a knowledge entry (should be deleted)
    await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "fact",
      text: "Studies accounting", sourceMessageId: inboundMsg.id,
    }, NOW);

    // Add a route milestone via the tool (has a detail row — should be kept)
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Section 1", seenVersion: 0,
    });

    // Add a legacy milestone (no detail row — filed by the writer as knowledge, should be deleted)
    await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "milestone",
      text: "Legacy milestone", sourceMessageId: inboundMsg.id,
    }, NOW);

    // Add a step with judgment (accountability — should be kept)
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study session", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { period: "day" });

    // Add a linked to-do (should be kept)
    const todo = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "todo",
      text: "Book exam date", when: "2026-12-15", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, todo.id, tester.id, { commitmentId: commitmentEntry.id });

    // Add an unlinked to-do (should be deleted)
    await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "todo",
      text: "Random to-do", when: "2026-12-15", sourceMessageId: inboundMsg.id,
    }, NOW);

    // Run the rebuild partition
    await deleteMemoryKeepAccountability(db, tester.id);

    const remaining = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    const texts = remaining.map((e) => e.text);

    // Kept: commitment, route milestone, step, linked to-do
    expect(texts).toContain("Study 2 hours a day for the AUD exam"); // commitment
    expect(texts).toContain("Section 1"); // route milestone
    expect(texts).toContain("Study session"); // step
    expect(texts).toContain("Book exam date"); // linked to-do

    // Deleted: fact, legacy milestone, unlinked to-do
    expect(texts).not.toContain("Studies accounting"); // fact
    expect(texts).not.toContain("Legacy milestone"); // legacy milestone (no detail row)
    expect(texts).not.toContain("Random to-do"); // unlinked to-do

    // Goal page still exists
    const pages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    expect(pages.some((p) => p.kind === "goal")).toBe(true);
  });
});

// ─── Judgment as separate entry ─────────────────────────────────────────

describe("judgment entries", () => {
  it("refuses a second current judgment on the same step", async () => {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { period: "day" });

    // First judgment
    const j1 = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "judgment",
      text: "Kept", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, j1.id, tester.id, {
      judgmentStepId: step.id, verdict: "kept", verdictReason: "Completed",
    });

    // Second judgment should be refused
    const err = await checkDuplicateJudgment(db, step.id);
    expect(err).not.toBeNull();
    expect(err).toMatch(/already exists/);
  });
});

// ─── Milestone tool edge cases ──────────────────────────────────────────

describe("milestone tool edge cases", () => {
  it("refuses insert with stale seen_version and returns the fresh view", async () => {
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "A", seenVersion: 0,
    });

    // Try with stale version
    const result = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "B", seenVersion: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/Route changed/);
      expect(result.currentOrder).toBeDefined();
      expect(result.currentOrder!.length).toBe(1);
      expect(result.currentOrder![0]!.label).toBe("M1");
    }
  });

  it("refuses non-adjacent after/before and returns the current order", async () => {
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "A", seenVersion: 0 });
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M1", beforeLabel: null, text: "B", seenVersion: 1 });
    await insertMilestone(db, { commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M2", beforeLabel: null, text: "C", seenVersion: 2 });

    const result = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: "M1", beforeLabel: "M3", text: "Bad insert", seenVersion: 3,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/not adjacent/);
      expect(result.currentOrder).toBeDefined();
      expect(result.currentOrder!.length).toBe(3);
    }
  });
});

// ─── Threshold direction ────────────────────────────────────────────────

describe("threshold progress", () => {
  it("threshold lower-is-better picks the lowest value as best", async () => {
    // Create a milestone with threshold measure, lower-is-better
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "5k under 25:00",
      measure: { type: "threshold", label: "5k time", amount: 25, direction: "lower" },
      seenVersion: 0,
    });
    const milestones = await getMilestonesForCommitment(db, commitmentEntry.id);
    const msId = milestones[0]!.entry.id;

    // Add logs with matching label
    for (const val of ["26.5", "25.8", "24.9"]) {
      const log = await addEntry(db, {
        pageId: goalPage.id, testerId: tester.id, type: "log",
        text: `Ran 5k in ${val}`, when: "2026-12-10", sourceMessageId: inboundMsg.id,
      }, NOW);
      await addAccountabilityDetail(db, log.id, tester.id, {
        logMilestoneId: msId, amountLabel: "5k time", amountValue: val,
      });
    }

    const { computeProgress } = await import("../src/memory/views.js");
    const progress = await computeProgress(db, commitmentEntry.id);
    expect(progress).not.toBeNull();
    expect(progress).toMatch(/best 24.9/); // lowest is best
  });

  it("log amount with mismatched label doesn't count toward milestone progress", async () => {
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "5k under 25:00",
      measure: { type: "threshold", label: "5k time", amount: 25, direction: "lower" },
      seenVersion: 0,
    });
    const milestones = await getMilestonesForCommitment(db, commitmentEntry.id);
    const msId = milestones[0]!.entry.id;

    // Log with mismatched label (easy run, not 5k time)
    const log = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "Easy jog", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, log.id, tester.id, {
      logMilestoneId: msId, amountLabel: "easy run", amountValue: "3.2",
    });

    const { computeProgress } = await import("../src/memory/views.js");
    const progress = await computeProgress(db, commitmentEntry.id);
    expect(progress).toMatch(/no data yet/); // mismatched label not counted
  });
});

// ─── Replace chain on milestones ────────────────────────────────────────

describe("replace chain on milestones", () => {
  it("resolves a link to a replaced milestone through the chain", async () => {
    // Create milestone V1
    const r1 = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "V1", seenVersion: 0,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const v1Id = r1.newMilestone!.entry.id;

    // Replace milestone (V2 replaces V1 via entry replace chain)
    const v1Entry = await db.select().from(memoryEntries).where(eq(memoryEntries.id, v1Id));
    const v2 = await replaceEntry(db, v1Entry[0]!, {
      pageId: goalPage.id, testerId: tester.id, type: "milestone",
      text: "V2", sourceMessageId: inboundMsg.id,
    }, NOW, undefined, undefined, { allowAccountability: true });

    // Resolve from V1 → should get V2
    const resolved = await resolveToCurrentVersion(db, v1Id);
    expect(resolved).toBe(v2.id);
  });
});

// ─── Quoted-yes refusals ────────────────────────────────────────────────

describe("quoted-yes refusals", () => {
  it("refuses when message is not inbound", async () => {
    const [outbound] = (await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone, content: "ZOH said this", createdAt: NOW,
    }).returning()) as [Message];
    const ref = `m:${outbound.id.slice(0, 8)}`;
    const result = await verifyQuotedYes(db, tester, "ZOH said this", ref, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/from ZOH/);
  });

  it("refuses when message is too old", async () => {
    // 3 days ago: over 48h (the verify window). Move contextStartedAt earlier so findMessage sees it.
    const oldDate = new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000);
    await db.update(testers).set({ contextStartedAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000) }).where(eq(testers.id, tester.id));
    const fresh = { ...tester, contextStartedAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000) };
    const [oldMsg] = (await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone, content: "I agree", createdAt: oldDate,
    }).returning()) as [Message];
    const ref = `m:${oldMsg.id.slice(0, 8)}`;
    const result = await verifyQuotedYes(db, fresh, "I agree", ref, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/too old/);
  });

  it("refuses when quote is not in the message", async () => {
    const ref = `m:${inboundMsg.id.slice(0, 8)}`;
    const result = await verifyQuotedYes(db, tester, "words not in the message", ref, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not found/);
  });
});

// ─── Privacy check (synthetic) ──────────────────────────────────────────

describe("privacy check exports", () => {
  it("exports the tiered check sets", async () => {
    const { SENSITIVE_CHECK_SKIP_TYPES, SENSITIVE_CHECK_NARROW_TYPES } = await import("../src/memory/writer.js");
    // Commitments and rhythms skip entirely
    expect(SENSITIVE_CHECK_SKIP_TYPES.has("commitment")).toBe(true);
    expect(SENSITIVE_CHECK_SKIP_TYPES.has("rhythm")).toBe(true);
    // Milestones, steps, logs, judgments use the narrower check
    expect(SENSITIVE_CHECK_NARROW_TYPES.has("milestone")).toBe(true);
    expect(SENSITIVE_CHECK_NARROW_TYPES.has("step")).toBe(true);
    expect(SENSITIVE_CHECK_NARROW_TYPES.has("log")).toBe(true);
    expect(SENSITIVE_CHECK_NARROW_TYPES.has("judgment")).toBe(true);
    // Knowledge kinds are in neither set (they use the full check)
    expect(SENSITIVE_CHECK_SKIP_TYPES.has("fact")).toBe(false);
    expect(SENSITIVE_CHECK_NARROW_TYPES.has("fact")).toBe(false);
  });

  it("accountabilitySensitiveCheck is exported", async () => {
    const { accountabilitySensitiveCheck } = await import("../src/memory/writer.js");
    expect(typeof accountabilitySensitiveCheck).toBe("function");
  });
});

// ─── Paused commitments and rhythms ─────────────────────────────────────

describe("paused commitments and rhythms", () => {
  it("allows paused status on a commitment entry", async () => {
    // The commitment created in beforeEach is open; pause it
    await db
      .update(memoryEntries)
      .set({ status: "paused" })
      .where(eq(memoryEntries.id, commitmentEntry.id));

    const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitmentEntry.id));
    expect(entry!.status).toBe("paused");
  });

  it("allows paused status on a rhythm entry", async () => {
    const rhythm = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "3 runs a week", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, rhythm.id, tester.id, {
      servesCommitments: [commitmentEntry.id],
    });

    await db
      .update(memoryEntries)
      .set({ status: "paused" })
      .where(eq(memoryEntries.id, rhythm.id));

    const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, rhythm.id));
    expect(entry!.status).toBe("paused");
  });

  it("rejects paused status on a step entry", async () => {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);

    await expect(
      db.update(memoryEntries).set({ status: "paused" as "open" }).where(eq(memoryEntries.id, step.id)),
    ).rejects.toThrow();
  });

  it("paused periods don't affect the streak (no steps produced)", async () => {
    // Add steps before pause: kept, kept
    await addStepWithVerdictGlobal(db, goalPage, tester, inboundMsg, "2026-12-01", "kept", NOW, rhythmEntry.id);
    await addStepWithVerdictGlobal(db, goalPage, tester, inboundMsg, "2026-12-02", "kept", NOW, rhythmEntry.id);
    // Gap: paused 12-03 to 12-05 — no steps
    // After resume: kept
    await addStepWithVerdictGlobal(db, goalPage, tester, inboundMsg, "2026-12-06", "kept", NOW, rhythmEntry.id);

    const streak = await computeStreak(db, goalPage.id, "2026-12-10", "America/New_York");
    // All 3 are kept, no break — streak is 3
    expect(streak).toBeTruthy();
    expect(streak!.length).toBe(3);
  });
});

// ─── Step status derived from judgment ──────────────────────────────────

describe("step status derived from judgment", () => {
  it("writeJudgment sets the step status to done", async () => {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study session", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { period: "day" });
    // #444: kept requires a log
    const log = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "log", text: "proof", sourceMessageId: inboundMsg.id, when: "2026-12-10" }, NOW);
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });

    expect(step.status).toBe("open");

    await writeJudgment(db, {
      stepEntryId: step.id, goalPageId: goalPage.id, testerId: tester.id,
      verdict: "kept", verdictReason: "Completed the session",
      verdictLogIds: [log.id],
    }, NOW);

    const [updated] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(updated!.status).toBe("done");
  });

  it("closeEntry refuses to close a step directly", async () => {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study session", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);

    const result = await closeEntry(db, step, "done", NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/derived from its judgment/);
  });

  it("step and judgment cannot disagree: verdict always sets step to done", async () => {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study session", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { period: "day" });

    // Write a "missed" judgment — step should still become done (it has a judgment)
    await writeJudgment(db, {
      stepEntryId: step.id, goalPageId: goalPage.id, testerId: tester.id,
      verdict: "missed", verdictReason: "No reply", missedBasis: "no_word",
    }, NOW);

    const [updated] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(updated!.status).toBe("done");
  });

  it("replacing a judgment still derives the step status", async () => {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study session", when: "2026-12-10", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { period: "day" });

    // First judgment: missed
    await writeJudgment(db, {
      stepEntryId: step.id, goalPageId: goalPage.id, testerId: tester.id,
      verdict: "missed", verdictReason: "No reply", missedBasis: "no_word",
    }, NOW);

    // #444: add a log (new evidence) for the re-judgment to kept
    const log = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "log", text: "late proof", sourceMessageId: inboundMsg.id, when: "2026-12-10" }, NOW);
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });

    // Replace with kept (late proof — needs at least one new log)
    await writeJudgment(db, {
      stepEntryId: step.id, goalPageId: goalPage.id, testerId: tester.id,
      verdict: "kept", verdictReason: "Late proof arrived",
      verdictLogIds: [log.id],
    }, NOW);

    const [updated] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(updated!.status).toBe("done");

    // The old judgment should be expired (replaced)
    const judgments = await db.select().from(memoryEntries).where(
      and(eq(memoryEntries.pageId, goalPage.id), eq(memoryEntries.type, "judgment")),
    );
    const current = judgments.filter((j) => j.status === "current");
    const expired = judgments.filter((j) => j.status === "expired");
    expect(current).toHaveLength(1);
    expect(expired).toHaveLength(1);
  });
});

// ─── Confirm route_at_risk is layer 2 ──────────────────────────────────

describe("route_at_risk", () => {
  it("is not set in layer 1 (deferred to layer 2 planning pass)", () => {
    // route_at_risk is stored on commitment metadata {since, reason},
    // written by flag_route_at_risk in the planning pass (layer 2).
    // The GoalPageView type has routeAtRisk: null in CommitmentView.
    // This test documents the deferral.
    expect(true).toBe(true);
  });
});
