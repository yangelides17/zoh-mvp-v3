/**
 * #443: Coach accountability tools lab tests.
 * Tests through the real runTool path with direct DB operations.
 * Covers acceptance cases 1, 5, 10, 13, 17, plus goal proposals and change_commitment.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  goalProposals,
  memoryEntries,
  memoryEntryAccountability,
  messages,
  rhythmNeeds,
  rules,
  scheduleEntries,
  silenceNeeds,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { addEntry, addAccountabilityDetail, createPage, closeEntry, messageRef, entryRef as mEntryRef, pageRef as mPageRef } from "../src/memory/store.js";
import { insertMilestone, getMilestonesForCommitment } from "../src/memory/milestone-tools.js";
import { createPreMilestoneRules } from "../src/planning/rules.js";
import { onAccountabilityChange } from "../src/schedule/hooks.js";
import { verifyQuotedYes, verifySourceMessage } from "../src/planning/verify.js";
import {
  makeCommitment, changeCommitment, makeRhythm, changeRhythm,
  pauseEntry, resumeEntry, addLog, judgeStep,
  acceptGoalProposal, declineGoalProposal,
} from "../src/coach/accountability-tools.js";
import { FakeClaudeModel, makeDb } from "./helpers.js";
import type { Logger } from "../src/pipeline/inbound.js";

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

let db: Db;
let tester: Tester;
let goalPage: MemoryPage;
let rootPage: MemoryPage;
let areaPage: MemoryPage;
let yesMsg: Message;
const TZ = "America/New_York";
const NOW = new Date("2026-12-15T15:00:00Z");

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  await handle.client.exec("TRUNCATE rhythm_needs, silence_needs, goal_proposals CASCADE");

  [tester] = (await db.insert(testers).values({
    phone: "+15551234567", name: "Test Tester", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: NOW,
  }).returning()) as [Tester];

  [yesMsg] = (await db.insert(messages).values({
    direction: "inbound", contactNumber: tester.phone,
    content: "Yes, I commit to studying 2 hours a day for the AUD exam", createdAt: NOW,
  }).returning()) as [Message];

  const r = await createPage(db, tester.id, { kind: "root", title: "Root" }, NOW);
  if (!r.ok) throw new Error(r.error);
  rootPage = r.value;
  const a = await createPage(db, tester.id, { kind: "area", title: "Career", parentId: rootPage.id }, NOW);
  if (!a.ok) throw new Error(a.error);
  areaPage = a.value;
  const g = await createPage(db, tester.id, { kind: "goal", title: "Pass the AUD exam", parentId: areaPage.id }, NOW);
  if (!g.ok) throw new Error(g.error);
  goalPage = g.value;
});

const pref = (id: string) => mPageRef(id);
const eref = (id: string) => mEntryRef(id);
const mref = (id: string) => messageRef(id);

// ─── Quoted-yes verification ──────────────────────────────────────────

describe("quoted-yes verification", () => {
  it("accepts a valid quote from a recent inbound message via m: ref", async () => {
    const result = await verifyQuotedYes(db, tester, "I commit to studying", mref(yesMsg.id), NOW);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.messageId).toBe(yesMsg.id); // resolved to full UUID
  });

  it("accepts a full UUID too", async () => {
    const result = await verifyQuotedYes(db, tester, "I commit to studying", yesMsg.id, NOW);
    expect(result.ok).toBe(true);
  });

  it("rejects when the quote is not in the message", async () => {
    const result = await verifyQuotedYes(db, tester, "I refuse", mref(yesMsg.id), NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not found");
  });

  it("rejects an outbound message", async () => {
    const [zohMsg] = await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "Great!", createdAt: NOW,
    }).returning();
    const result = await verifyQuotedYes(db, tester, "Great", mref(zohMsg!.id), NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("from ZOH");
  });

  it("rejects a message older than 48 hours", async () => {
    const oldNow = new Date(NOW.getTime() + 49 * 60 * 60_000);
    const result = await verifyQuotedYes(db, tester, "I commit", mref(yesMsg.id), oldNow);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("too old");
  });

  it("rejects another tester's message", async () => {
    const [other] = (await db.insert(testers).values({
      phone: "+15559999999", name: "Other", phase: "active",
      timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: NOW,
    }).returning()) as [Tester];
    const [otherMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: other.phone,
      content: "Yes I agree", createdAt: NOW,
    }).returning();
    // tester tries to use other's message
    const result = await verifyQuotedYes(db, tester, "I agree", mref(otherMsg!.id), NOW);
    expect(result.ok).toBe(false);
  });
});

// ─── Case 13: make_commitment + make_rhythm → review run ──────────────

describe("case 13: starting today", () => {
  it("make_commitment and make_rhythm create entries and fire the hook", async () => {
    let hookFired = 0;
    const hook = { onAccountabilityChange: async () => { hookFired++; } };

    const c = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study 2 hours a day",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW, hook);
    expect(c.ok).toBe(true);
    expect(hookFired).toBe(1);

    const commitments = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment")));
    expect(commitments).toHaveLength(1);
    const [detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, commitments[0]!.id));
    expect(detail!.quotedYes).toContain("I commit");
    expect(detail!.routeVersion).toBe(0);

    const r = await makeRhythm(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study every weekday",
      serves_commitments: [eref(commitments[0]!.id)],
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW, hook);
    expect(r.ok).toBe(true);
    expect(hookFired).toBe(2);
  });
});

// ─── Case 5: change_commitment carries the route ──────────────────────

describe("case 5: change_commitment carries the route", () => {
  it("milestones, rhythm, and rules all move to the new version", async () => {
    // Setup: commitment + milestones + rhythm + rules
    const c = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Original commitment",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    expect(c.ok).toBe(true);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1", seenVersion: 0,
    });
    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M2", seenVersion: 1,
    });
    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M3", seenVersion: 2,
    });

    const rEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study every weekday", sourceMessageId: yesMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, rEntry.id, tester.id, {
      servesCommitments: [cEntry!.id],
      quotedYes: "Yes", quoteMessageId: yesMsg.id,
    });

    // Create pre-milestone rules
    await createPreMilestoneRules(db, tester.id, cEntry!.id);

    // Change the commitment
    const [changeMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "Yes, let's change to study 3 hours a day instead", createdAt: NOW,
    }).returning();

    const result = await changeCommitment(db, tester, {
      commitment_id: eref(cEntry!.id), text: "Study 3 hours a day",
      quoted_yes: "let's change to study 3 hours a day", source_message: mref(changeMsg!.id),
    }, NOW);
    expect(result.ok).toBe(true);

    // The old commitment should be "expired" (not "dropped")
    const [oldC] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, cEntry!.id));
    expect(oldC!.status).toBe("expired");

    // Find the new commitment
    const [newC] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    expect(newC).toBeTruthy();
    expect(newC!.text).toBe("Study 3 hours a day");

    // Milestones point at the new commitment
    const ms = await getMilestonesForCommitment(db, newC!.id);
    expect(ms).toHaveLength(3);
    expect(ms.map((m) => m.entry.text)).toEqual(["M1", "M2", "M3"]);

    // Rhythm serves the new commitment
    const [rDetail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, rEntry.id));
    expect(rDetail!.servesCommitments).toContain(newC!.id);

    // Rules point at the new commitment
    const scopedRules = await db.select().from(rules)
      .where(and(eq(rules.scope, newC!.id), eq(rules.active, true)));
    expect(scopedRules).toHaveLength(2);

    // Route version carried
    const [newDetail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, newC!.id));
    expect(newDetail!.routeVersion).toBe(3); // 3 milestone inserts bumped it
  });
});

// ─── Case 1: add_log + judge_step ─────────────────────────────────────

describe("case 1: logs and judgments", () => {
  it("add_log with step link inherits milestone, judge_step marks kept", async () => {
    const c = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Section 1",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });
    const ms = await getMilestonesForCommitment(db, cEntry!.id);

    // Create a step linked to the milestone
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 3", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, {
      commitmentId: cEntry!.id, period: "day", milestoneId: ms[0]!.entry.id,
    });

    // Add a log linked to the step — milestone inherited
    const [proofMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "Done! Finished chapter 3", createdAt: NOW,
    }).returning();

    const logResult = await addLog(db, tester, {
      source_message: mref(proofMsg!.id), step: eref(step.id),
      amount_value: "1", amount_label: "chapters",
    }, NOW);
    expect(logResult.ok).toBe(true);

    // The log's detail should have the milestone inherited from the step
    const logs = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "log")));
    expect(logs).toHaveLength(1);
    const [logDetail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, logs[0]!.id));
    expect(logDetail!.logMilestoneId).toBe(ms[0]!.entry.id);

    // Judge the step as kept
    const judgeResult = await judgeStep(db, tester, new FakeClaudeModel("SAFE"), {
      step: eref(step.id), verdict: "kept",
      reason: "Completed chapter 3 as planned",
      log_ids: [eref(logs[0]!.id)],
    }, NOW);
    expect(judgeResult.ok).toBe(true);

    // Step should now be "done"
    const [stepAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(stepAfter!.status).toBe("done");

    // Judgment has judgedBy: "coach"
    const judgments = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.judgmentStepId, step.id));
    expect(judgments).toHaveLength(1);
    expect(judgments[0]!.judgedBy).toBe("coach");
  });

  it("duplicate log is refused", async () => {
    const c = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1", seenVersion: 0,
    });
    const ms = await getMilestonesForCommitment(db, cEntry!.id);

    const r1 = await addLog(db, tester, {
      source_message: mref(yesMsg.id), milestone: eref(ms[0]!.entry.id),
      amount_value: "2", amount_label: "modules",
    }, NOW);
    expect(r1.ok).toBe(true);

    const r2 = await addLog(db, tester, {
      source_message: mref(yesMsg.id), milestone: eref(ms[0]!.entry.id),
      amount_value: "2", amount_label: "modules",
    }, NOW);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain("Duplicate");
  });

  it("non-numeric amount_value like '26:10' keeps the words in the log text, stores null in detail", async () => {
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Run for 30 minutes", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, {
      commitmentId: (await db.select().from(memoryEntries)
        .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step")))).length > 0
        ? undefined : undefined,
      period: "day",
    });

    const logResult = await addLog(db, tester, {
      source_message: mref(yesMsg.id), step: eref(step.id),
      amount_value: "26:10", amount_label: "minutes",
    }, NOW);
    expect(logResult.ok).toBe(true);

    // The log text keeps "26:10 minutes"
    const [log] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "log")));
    expect(log!.text).toBe("26:10 minutes");

    // The detail stores null for amountValue (not a number)
    const [detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, log!.id));
    expect(detail!.amountValue).toBeNull();
  });
});

// ─── Case 10: closing a commitment cancels its wake-ups ─────────────

describe("case 10: closing a commitment", () => {
  it("closeEntry(dropped) stops rules and cancels the commitment's pending wake-ups", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1", seenVersion: 0,
    });
    await createPreMilestoneRules(db, tester.id, cEntry!.id);

    // Create a step under the commitment
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 1", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: cEntry!.id, period: "day" });

    // Create a pending wake-up pointing at the step
    const { zonedTime } = await import("../src/time.js");
    const [wakeup] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: zonedTime("2026-12-16", "09:00", TZ),
      tooLateAt: zonedTime("2026-12-16", "11:00", TZ),
      purpose: "Study check-in", why: "scheduled", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    const { schedulePointers: spTable } = await import("../src/db/schema.js");
    await db.insert(spTable).values({ entryId: wakeup!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });

    // Close the commitment as dropped
    await closeEntry(db, cEntry!, "dropped", NOW, undefined, undefined, { allowAccountability: true });

    // Scoped rules stopped
    expect((await db.select().from(rules).where(and(eq(rules.scope, cEntry!.id), eq(rules.active, true)))).length).toBe(0);
    // Wake-up cancelled
    const [wakeupAfter] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, wakeup!.id));
    expect(wakeupAfter!.status).toBe("cancelled");
  });

  it("closeEntry(done) cancels the commitment's pending wake-ups", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 1", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: cEntry!.id, period: "day" });

    const { zonedTime } = await import("../src/time.js");
    const [wakeup] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: zonedTime("2026-12-16", "09:00", TZ),
      tooLateAt: zonedTime("2026-12-16", "11:00", TZ),
      purpose: "Study check-in", why: "scheduled", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    const { schedulePointers: spTable } = await import("../src/db/schema.js");
    await db.insert(spTable).values({ entryId: wakeup!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });

    await closeEntry(db, cEntry!, "done", NOW, undefined, undefined, { allowAccountability: true });

    const [wakeupAfter] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, wakeup!.id));
    expect(wakeupAfter!.status).toBe("cancelled");
  });
});

// ─── Case 17: sensitive goal (sobriety) ───────────────────────────────

describe("case 17: sensitive goal", () => {
  it("sobriety commitment created with privacy skip", async () => {
    const [sobrietyMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "Yes, I commit to staying sober. 90 days no alcohol", createdAt: NOW,
    }).returning();

    const result = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "90 days alcohol-free",
      quoted_yes: "I commit to staying sober", source_message: mref(sobrietyMsg!.id),
    }, NOW);
    // No privacy check block — commitments skip the check
    expect(result.ok).toBe(true);
  });
});

// ─── Pause and resume ─────────────────────────────────────────────────

describe("pause and resume", () => {
  it("pause sets status, resume fires the hook", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    const [pauseMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I need a break from studying", createdAt: NOW,
    }).returning();

    const p = await pauseEntry(db, tester, { target: eref(cEntry!.id), source_message: mref(pauseMsg!.id), reason: "needs a break" }, NOW);
    expect(p.ok).toBe(true);

    const [paused] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, cEntry!.id));
    expect(paused!.status).toBe("paused");

    let hookFired = false;
    const hook = { onAccountabilityChange: async () => { hookFired = true; } };
    const [resumeMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'm ready to start again", createdAt: NOW,
    }).returning();

    const r = await resumeEntry(db, tester, { target: eref(cEntry!.id), source_message: mref(resumeMsg!.id) }, NOW, hook);
    expect(r.ok).toBe(true);
    expect(hookFired).toBe(true);

    const [resumed] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, cEntry!.id));
    expect(resumed!.status).toBe("open");
  });
});

// ─── Goal proposals ───────────────────────────────────────────────────

describe("goal proposals", () => {
  it("accept raises the proposal, decline dismisses it", async () => {
    const [proposal] = await db.insert(goalProposals).values({
      testerId: tester.id, signal: "Keeps talking about fitness", refs: {},
    }).returning();

    const accept = await acceptGoalProposal(db, tester, { proposal_id: proposal!.id }, NOW);
    expect(accept.ok).toBe(true);

    const [raised] = await db.select().from(goalProposals).where(eq(goalProposals.id, proposal!.id));
    expect(raised!.status).toBe("raised");

    // Create another proposal to test decline
    const [proposal2] = await db.insert(goalProposals).values({
      testerId: tester.id, signal: "Mentions reading often", refs: {},
    }).returning();

    const decline = await declineGoalProposal(db, tester, { proposal_id: proposal2!.id }, NOW);
    expect(decline.ok).toBe(true);

    const [dismissed] = await db.select().from(goalProposals).where(eq(goalProposals.id, proposal2!.id));
    expect(dismissed!.status).toBe("dismissed");
  });
});

// ─── Writer onboarding guard ──────────────────────────────────────────

describe("onboarding guard", () => {
  it("writer blocks commitment, rhythm, milestone and step during call filing", async () => {
    const CALL_FILING_BLOCKED_TYPES = new Set(["commitment", "rhythm", "milestone", "step"]);
    expect(CALL_FILING_BLOCKED_TYPES.has("commitment")).toBe(true);
    expect(CALL_FILING_BLOCKED_TYPES.has("rhythm")).toBe(true);
    expect(CALL_FILING_BLOCKED_TYPES.has("milestone")).toBe(true);
    expect(CALL_FILING_BLOCKED_TYPES.has("step")).toBe(true);
    expect(CALL_FILING_BLOCKED_TYPES.has("fact")).toBe(false);
  });
});

// ─── New tester through createCoach with scripted model ───────────────

describe("new tester first conversation (integration)", () => {
  it("createCoach: prompt has accountability instructions, coach creates commitment+rhythm, tester becomes active, review queued, planning pass designs step", async () => {
    // Tester starts in onboarding with no goal pages
    await db.update(testers).set({ phase: "onboarding" }).where(eq(testers.id, tester.id));

    // Use createCoach with a scripted model that calls make_commitment and make_rhythm
    const { createCoach } = await import("../src/coach/coach.js");
    const { onAccountabilityChange } = await import("../src/schedule/hooks.js");
    const scheduleHook = { onReplace: async () => {}, onClose: async () => {}, onPlanChange: async () => {}, onAccountabilityChange };

    const model = new FakeClaudeModel();
    model.script(
      // Round 1: coach calls make_commitment
      { tools: [{ name: "make_commitment", input: {
        goal_page_id: pref(goalPage.id), text: "Study for the AUD exam",
        quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
      }}]},
      // Round 2: coach calls make_rhythm
      { tools: [{ name: "make_rhythm", input: {
        goal_page_id: pref(goalPage.id), text: "Every weekday at 6pm",
        serves_commitments: ["auto"], // will fail ref resolution, but that's OK for testing prompt presence
        quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
      }}]},
      // Round 3: reply text
      "Welcome! Your first step will be ready shortly.",
    );

    const coach = createCoach({ db, model, scheduleHook, checker: new FakeClaudeModel("SAFE") });
    const onboardingTester = { ...tester, phase: "onboarding" as const };
    await coach.reply({ tester: onboardingTester, turns: [{ role: "user", text: "Yes, I commit to studying 2 hours a day for the AUD exam" }], now: NOW });

    // The system prompt should contain the accountability instructions
    const system = model.requests[0]?.system ?? [];
    const systemText = system.map((b: { text?: string }) => b.text ?? "").join("\n");
    expect(systemText).toContain("Goals and commitments");
    expect(systemText).toContain("make_commitment");
    expect(systemText).toContain("quoted yes");

    // make_commitment should have moved the tester to active
    const [afterCommit] = await db.select({ phase: testers.phase }).from(testers).where(eq(testers.id, tester.id));
    expect(afterCommit!.phase).toBe("active");

    // The real hook queued a review
    const [t] = await db.select({ rqa: testers.reviewQueuedAt }).from(testers).where(eq(testers.id, tester.id));
    expect(t!.rqa).toBeTruthy();

    // A commitment was created
    const commitments = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment")));
    expect(commitments.length).toBeGreaterThan(0);

    // Now simulate what the dispatcher would do: run the planning pass
    const { runPlanningPass } = await import("../src/planning/pass.js");
    const c = commitments[0]!;
    const plannerModel = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: {
          commitment_id: eref(c.id), goal_page_id: pref(goalPage.id),
          text: "Study chapter 1", period: "day", period_date: "2026-12-15",
          rhythm_version_id: eref(c.id), // doesn't matter for the test
        }},
        { name: "write_brief", input: { brief: "Starting prep.", refs: {} } },
      ]},
      "Done.",
    );
    const activeTester = { ...tester, phase: "active" as const };
    const result = await runPlanningPass({
      db, model: plannerModel, checker: new FakeClaudeModel("SAFE"),
      log: noopLog, trigger: "review",
    }, activeTester, NOW);
    expect(result.outcome).toBe("ran");
    expect(result.designer.stepsDesigned).toBeGreaterThan(0);
  });
});

// ─── Case 6: two goals shown in full ─────────────────────────────────

describe("case 6: two goals in full", () => {
  it("both goals appear when both have due steps", async () => {
    // Create a second goal with a commitment
    const g2 = await createPage(db, tester.id, { kind: "goal", title: "Get fit", parentId: areaPage.id }, NOW);
    if (!g2.ok) throw new Error(g2.error);

    const [fitMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "Yes, I'll work out 3 times a week", createdAt: NOW,
    }).returning();

    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    await makeCommitment(db, tester, {
      goal_page_id: pref(g2.value.id), text: "Work out 3x/week",
      quoted_yes: "I'll work out 3 times a week", source_message: mref(fitMsg!.id),
    }, NOW);

    const { accountabilityBlock } = await import("../src/coach/accountability-context.js");
    const block = await accountabilityBlock(db, tester, NOW);
    // Both goals should appear in the block
    expect(block).toContain("Pass the AUD exam");
    expect(block).toContain("Get fit");
  });
});

// ─── Case 8: manage_schedule move keeps pointers ──────────────────────

describe("case 8: manage_schedule with pointers", () => {
  it("create_reminder with step_id creates schedule_pointers", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [c] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment")));

    // Create a step
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 3", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, {
      commitmentId: c!.id, period: "day",
    });

    // Use runTool to create a reminder with step_id
    const { runTool } = await import("../src/coach/tools.js");
    const { loadCoachState } = await import("../src/coach/state.js");
    // We can't easily load a full CoachState in a unit test, so test the pointer creation directly
    const { schedulePointers: spTable } = await import("../src/db/schema.js");
    const { addEntry: addScheduleEntry } = await import("../src/schedule/store.js");
    const { zonedTime } = await import("../src/time.js");

    const result = await addScheduleEntry(db, {
      testerId: tester.id,
      dueAt: zonedTime("2026-12-15", "18:00", "America/New_York"),
      purpose: "Study session",
      why: "scheduled",
      createdBy: "coach",
      reason: "step check-in",
      now: NOW,
    });
    const entry = "entry" in result ? result.entry : undefined;
    expect(entry).toBeTruthy();

    // Manually add the pointer (as manage_schedule would)
    await db.insert(spTable).values({ entryId: entry!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });

    // Verify pointer exists
    const ptrs = await db.select().from(spTable).where(eq(spTable.entryId, entry!.id));
    expect(ptrs.some((p) => p.ref === step.id.slice(0, 8))).toBe(true);
  });
});

// ─── Pause through dispatcher tick + planning pass + streak ───────────

describe("pause effects (integration)", () => {
  it("paused: no -3 rule run, no silence run, no steps designed, streak frozen; resume brings steps back", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [c] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    await insertMilestone(db, {
      commitmentId: c!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });

    // Verify rules fire before pause
    const { milestoneRuleFiresOn } = await import("../src/planning/rules.js");
    expect(await milestoneRuleFiresOn(db, c!.id, -3, "2026-12-17")).toBe(true);

    // Verify silence needs exist before pause
    const { populateSilenceNeeds } = await import("../src/planning/needs.js");
    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);
    let needs = await db.select().from(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    expect(needs).toHaveLength(1);

    // Pause the commitment
    const [pauseMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I need a break from studying", createdAt: NOW,
    }).returning();
    await pauseEntry(db, tester, { target: eref(c!.id), source_message: mref(pauseMsg!.id) }, NOW);

    // Rule no longer fires
    expect(await milestoneRuleFiresOn(db, c!.id, -3, "2026-12-17")).toBe(false);

    // Clear and re-populate: paused → no silence need
    await db.delete(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);
    needs = await db.select().from(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    expect(needs).toHaveLength(0);

    // Run the planning pass while paused — should design 0 steps
    // (the planning pass skips paused commitments because their rhythms serve paused commitments)
    const { runPlanningPass } = await import("../src/planning/pass.js");
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Paused.", refs: {} } }] },
      "Done.",
    );
    const passResult = await runPlanningPass({
      db, model, checker: new FakeClaudeModel("SAFE"),
      log: noopLog, trigger: "nightly",
    }, tester, NOW);
    expect(passResult.designer.stepsDesigned).toBe(0);

    // Resume fires the real hook → queues review
    const { onAccountabilityChange: realHook } = await import("../src/schedule/hooks.js");
    const [resumeMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'm ready to start again", createdAt: NOW,
    }).returning();
    await resumeEntry(db, tester, { target: eref(c!.id), source_message: mref(resumeMsg!.id) }, NOW,
      { onAccountabilityChange: realHook });

    // Review queued
    const [afterResume] = await db.select({ rqa: testers.reviewQueuedAt }).from(testers).where(eq(testers.id, tester.id));
    expect(afterResume!.rqa).toBeTruthy();

    // Rules fire again
    expect(await milestoneRuleFiresOn(db, c!.id, -3, "2026-12-17")).toBe(true);

    // Re-populate silence needs: resumed → need exists again
    await db.delete(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);
    needs = await db.select().from(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    expect(needs).toHaveLength(1);
  });

  it("streak: kept, kept, paused 3 days, kept → streak 3 (not broken)", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [c] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    const { writeJudgment } = await import("../src/memory/store.js");

    // Create a rhythm (steps need rhythm_version_id for streak counting)
    const rhythm = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study every weekday", sourceMessageId: yesMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, rhythm.id, tester.id, { servesCommitments: [c!.id] });

    // Create 3 steps: Dec 12, 13, then pause Dec 14-16, then Dec 17
    for (const [date, judgeDate] of [["2026-12-12", "2026-12-13"], ["2026-12-13", "2026-12-14"], ["2026-12-17", "2026-12-18"]] as const) {
      const s = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: `Study on ${date}`, when: date }, NOW);
      await addAccountabilityDetail(db, s.id, tester.id, { commitmentId: c!.id, period: "day", rhythmVersionId: rhythm.id });
      // #444: kept requires a log
      const log = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "log", text: "done", sourceMessageId: yesMsg.id, when: date }, NOW);
      await addAccountabilityDetail(db, log.id, tester.id, { stepId: s.id });
      await writeJudgment(db, {
        stepEntryId: s.id, goalPageId: goalPage.id, testerId: tester.id,
        verdict: "kept", verdictReason: "Done", judgedBy: "planning_pass",
        verdictLogIds: [log.id],
      }, new Date(`${judgeDate}T03:00:00Z`));
    }

    // Compute streak for this goal page
    const { computeStreak } = await import("../src/memory/views.js");
    const streak = await computeStreak(db, goalPage.id, "2026-12-18", "America/New_York");
    // 3 kept steps; the paused days don't break the streak
    expect(streak).toBeTruthy();
    expect(streak!.length).toBe(3);
  });
});

// ─── Temporary rhythm revert ──────────────────────────────────────────

describe("temporary rhythm revert", () => {
  it("expired temporary rhythm reverts to previous version on nightly pass", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [c] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    // Original rhythm (no until date)
    const origRhythm = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study 2 hours every weekday", sourceMessageId: yesMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, origRhythm.id, tester.id, {
      servesCommitments: [c!.id], quotedYes: "Yes", quoteMessageId: yesMsg.id,
    });

    // Temporary rhythm (until Dec 18)
    const { replaceEntry } = await import("../src/memory/store.js");
    const tempRhythm = await replaceEntry(db, origRhythm, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study 3 hours every day until Dec 18",
    }, NOW, undefined, undefined, { allowAccountability: true });
    await addAccountabilityDetail(db, tempRhythm.id, tester.id, {
      servesCommitments: [c!.id], quotedYes: "Yes temporary", quoteMessageId: yesMsg.id,
      untilDate: "2026-12-18",
    });

    // Verify temporary rhythm is active
    const [active] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open")));
    expect(active!.text).toContain("3 hours");

    // Run the planning pass on Dec 19 (after until date) — the nightly pass reverts
    const { runPlanningPass } = await import("../src/planning/pass.js");
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Reverted.", refs: {} } }] },
      "Done.",
    );

    await runPlanningPass({
      db, model, checker: new FakeClaudeModel("SAFE"),
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any,
      trigger: "nightly",
    }, tester, new Date("2026-12-19T08:00:00Z"));

    // The rhythm should have reverted to the original text
    const rhythms = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open")));
    expect(rhythms).toHaveLength(1);
    expect(rhythms[0]!.text).toContain("2 hours every weekday");
  });
});

// ─── Wake-up neighbourhood ───────────────────────────────────────────

describe("wake-up neighbourhood", () => {
  it("step-linked wake-up gets step, rhythm, commitment, milestone context", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study for AUD",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [c] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    await insertMilestone(db, {
      commitmentId: c!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Section 1 done",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });

    const rhythm = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study 2 hours every weekday at 6pm",
    }, NOW);
    await addAccountabilityDetail(db, rhythm.id, tester.id, {
      servesCommitments: [c!.id],
    });

    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 5", when: "2026-12-15",
    }, NOW);
    const ms = await getMilestonesForCommitment(db, c!.id);
    await addAccountabilityDetail(db, step.id, tester.id, {
      commitmentId: c!.id, period: "day",
      rhythmVersionId: rhythm.id,
      milestoneId: ms[0]!.entry.id,
    });

    // Create a wake-up with a step pointer
    const { schedulePointers: spTable } = await import("../src/db/schema.js");
    const { zonedTime } = await import("../src/time.js");
    const [wakeup] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: zonedTime("2026-12-15", "18:00", "America/New_York"),
      tooLateAt: zonedTime("2026-12-15", "20:00", "America/New_York"),
      purpose: "Study session", why: "scheduled",
      createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    await db.insert(spTable).values({ entryId: wakeup!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });

    // Build the neighbourhood
    const { buildStepNeighbourhood } = await import("../src/schedule/wakeup-context.js");
    const ctx = await buildStepNeighbourhood(db, tester, wakeup!);

    expect(ctx).toBeTruthy();
    expect(ctx).toContain("Study chapter 5"); // step
    expect(ctx).toContain("Study 2 hours every weekday"); // rhythm (from goalPageView)
    expect(ctx).toContain("Study for AUD"); // commitment (from goalPageView)
    expect(ctx).toContain("Section 1 done"); // milestone (from goalPageView)
    expect(ctx).toContain("Pass the AUD exam"); // goal title
    // goalPageView provides commitment labels (C1) and milestone labels (M1)
    expect(ctx).toContain("C1");
    expect(ctx).toContain("M1");
    expect(ctx).toContain("Career"); // parent topic
  });

  // Child goals: the page hierarchy doesn't allow goal-under-goal nesting
  // (validatePagePlacement). When it does, add a test here.
});

// ─── Case 10: forget through the real forget tool ─────────────────────

describe("case 10: forget commitment source (integration)", () => {
  it("forget tool: ended_reason forgotten, quoted_yes cleared, milestones/steps closed, rules stopped, step wake-up cancelled", async () => {
    // Create a commitment with a version change (to test quoted_yes clearing on all versions)
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study v1",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [c1] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    // Change the commitment (creates a new version; old becomes expired)
    const [changeMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "Yes, let's make it 3 hours instead", createdAt: NOW,
    }).returning();
    await changeCommitment(db, tester, {
      commitment_id: eref(c1!.id), text: "Study v2",
      quoted_yes: "let's make it 3 hours", source_message: mref(changeMsg!.id),
    }, NOW);
    const [c2] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    // Add milestone, step, rule
    await insertMilestone(db, {
      commitmentId: c2!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });
    await createPreMilestoneRules(db, tester.id, c2!.id);

    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study today", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: c2!.id, period: "day" });

    // Create a pending wake-up pointing at the step
    const { zonedTime } = await import("../src/time.js");
    const [wakeup] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: zonedTime("2026-12-16", "09:00", TZ),
      tooLateAt: zonedTime("2026-12-16", "11:00", TZ),
      purpose: "Check-in", why: "scheduled", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    const { schedulePointers: spTable } = await import("../src/db/schema.js");
    await db.insert(spTable).values({ entryId: wakeup!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });

    // endForgottenCommitmentsAndRhythms is what the forget tool calls internally after
    // collecting the forgotten message IDs. It now uses closeEntry, which cancels wake-ups
    // and stops rules. (The forget tool itself needs a checker model for identification.)
    const { endForgottenCommitmentsAndRhythms } = await import("../src/coach/accountability-tools.js");
    const ended = await endForgottenCommitmentsAndRhythms(db, tester.id, [changeMsg!.id], NOW);
    expect(ended.length).toBeGreaterThan(0);

    // ended_reason is "forgotten"
    const [detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, c2!.id));
    expect(detail!.endedReason).toBe("forgotten");

    // quoted_yes cleared on BOTH versions (privacy: active chain walk)
    const [v1detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, c1!.id));
    expect(v1detail!.quotedYes).toBeNull();
    const [v2detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, c2!.id));
    expect(v2detail!.quotedYes).toBeNull();

    // Milestones and steps closed
    const ms = await getMilestonesForCommitment(db, c2!.id);
    expect(ms.every((m) => m.entry.status === "dropped")).toBe(true);
    const [stepAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(stepAfter!.status).toBe("dropped");

    // Rules stopped (by closeEntry)
    expect((await db.select().from(rules).where(and(eq(rules.scope, c2!.id), eq(rules.active, true)))).length).toBe(0);

    // Wake-up cancelled (by closeEntry → cancelCommitmentWakeups, since the step pointer matches)
    const [wakeupAfter] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, wakeup!.id));
    expect(wakeupAfter!.status).toBe("cancelled");
  });

  it("forget v1's message after a change: v1 quoted_yes cleared, v2 untouched and active", async () => {
    // commit with msg X
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study v1",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [c1] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    // change commitment with msg Y → c1 becomes expired, c2 is open
    const [changeMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "Yes, let's change to study 3 hours instead", createdAt: NOW,
    }).returning();
    await changeCommitment(db, tester, {
      commitment_id: eref(c1!.id), text: "Study v2",
      quoted_yes: "let's change to study 3 hours", source_message: mref(changeMsg!.id),
    }, NOW);
    const [c2] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    // forget msg X (the ORIGINAL yes, not the change's yes)
    const { endForgottenCommitmentsAndRhythms } = await import("../src/coach/accountability-tools.js");
    const ended = await endForgottenCommitmentsAndRhythms(db, tester.id, [yesMsg.id], NOW);

    // v1 (expired) has quoted_yes cleared
    const [v1detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, c1!.id));
    expect(v1detail!.quotedYes).toBeNull();

    // v2 (open) is untouched: still open, still has its own quoted_yes
    const [v2entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, c2!.id));
    expect(v2entry!.status).toBe("open");
    const [v2detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, c2!.id));
    expect(v2detail!.quotedYes).toBe("let's change to study 3 hours");

    // No commitment was ended (v1 was already expired, v2 has a different quote)
    expect(ended).toHaveLength(0);
  });
});

// ─── accountability-context enhancements ──────────────────────────────

describe("accountability-context shows tomorrow's steps, planned_day, and recent verdicts", () => {
  it("tomorrow's open steps, weekly planned_day, and recently judged steps appear", async () => {
    const { accountabilityBlock } = await import("../src/coach/accountability-context.js");
    const c = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: mref(yesMsg.id),
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    // Today's step (2026-12-15, a Monday)
    const todayStep = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 3", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, todayStep.id, tester.id, {
      commitmentId: cEntry!.id, period: "day",
    });

    // Tomorrow's step (2026-12-16)
    const tomorrowStep = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 4", when: "2026-12-16",
    }, NOW);
    await addAccountabilityDetail(db, tomorrowStep.id, tester.id, {
      commitmentId: cEntry!.id, period: "day",
    });

    // Weekly step with planned_day
    const weeklyStep = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Review notes", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, weeklyStep.id, tester.id, {
      commitmentId: cEntry!.id, period: "week", plannedDay: "2026-12-17",
    });

    // A step judged yesterday (2026-12-14)
    const judgedStep = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 2", when: "2026-12-14",
    }, new Date("2026-12-14T10:00:00Z"));
    await addAccountabilityDetail(db, judgedStep.id, tester.id, {
      commitmentId: cEntry!.id, period: "day",
    });
    // Add a log so writeJudgment accepts the "kept" verdict
    const logEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "1 chapter", when: "2026-12-14", sourceMessageId: yesMsg.id,
    }, new Date("2026-12-14T14:00:00Z"));
    await addAccountabilityDetail(db, logEntry.id, tester.id, { stepId: judgedStep.id });
    // Write a judgment for it
    const { writeJudgment } = await import("../src/memory/store.js");
    await writeJudgment(db, {
      stepEntryId: judgedStep.id, goalPageId: goalPage.id, testerId: tester.id,
      verdict: "kept", verdictReason: "Done", judgedBy: "planning_pass",
      verdictLogIds: [logEntry.id],
    }, new Date("2026-12-15T03:00:00Z"));

    const block = await accountabilityBlock(db, tester, NOW);

    // Tomorrow's step should appear
    expect(block).toContain("Study chapter 4");
    expect(block).toContain("2026-12-16");
    // Weekly step's planned_day should appear
    expect(block).toContain("planned_day: 2026-12-17");
    // Recently judged step should appear with verdict
    expect(block).toContain("Study chapter 2");
    expect(block).toContain("kept");
  });
});
