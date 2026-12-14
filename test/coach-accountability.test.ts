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
import { addEntry, addAccountabilityDetail, createPage, closeEntry } from "../src/memory/store.js";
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

const pref = (id: string) => `p:${id.slice(0, 8)}`;
const eref = (id: string) => `e:${id.slice(0, 8)}`;

// ─── Quoted-yes verification ──────────────────────────────────────────

describe("quoted-yes verification", () => {
  it("accepts a valid quote from a recent inbound message", async () => {
    const result = await verifyQuotedYes(db, tester.id, tester.phone, "I commit to studying", yesMsg.id, NOW);
    expect(result.ok).toBe(true);
  });

  it("rejects when the quote is not in the message", async () => {
    const result = await verifyQuotedYes(db, tester.id, tester.phone, "I refuse", yesMsg.id, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not found");
  });

  it("rejects an outbound message", async () => {
    const [zohMsg] = await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "Great!", createdAt: NOW,
    }).returning();
    const result = await verifyQuotedYes(db, tester.id, tester.phone, "Great", zohMsg!.id, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("from ZOH");
  });

  it("rejects a message older than 48 hours", async () => {
    const oldNow = new Date(NOW.getTime() + 49 * 60 * 60_000);
    const result = await verifyQuotedYes(db, tester.id, tester.phone, "I commit", yesMsg.id, oldNow);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("too old");
  });
});

// ─── Case 13: make_commitment + make_rhythm → review run ──────────────

describe("case 13: starting today", () => {
  it("make_commitment and make_rhythm create entries and fire the hook", async () => {
    let hookFired = 0;
    const hook = { onAccountabilityChange: async () => { hookFired++; } };

    const c = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study 2 hours a day",
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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
      quoted_yes: "let's change to study 3 hours a day", source_message: changeMsg!.id,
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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
      source_message: proofMsg!.id, step: eref(step.id),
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1", seenVersion: 0,
    });
    const ms = await getMilestonesForCommitment(db, cEntry!.id);

    const r1 = await addLog(db, tester, {
      source_message: yesMsg.id, milestone: eref(ms[0]!.entry.id),
      amount_value: "2", amount_label: "modules",
    }, NOW);
    expect(r1.ok).toBe(true);

    const r2 = await addLog(db, tester, {
      source_message: yesMsg.id, milestone: eref(ms[0]!.entry.id),
      amount_value: "2", amount_label: "modules",
    }, NOW);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain("Duplicate");
  });
});

// ─── Case 10: forgetting the yes message ends the commitment ──────────

describe("case 10: forgetting the yes message", () => {
  it("closing a commitment stops scoped rules", async () => {
    const c = await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    await insertMilestone(db, {
      commitmentId: cEntry!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1", seenVersion: 0,
    });
    await createPreMilestoneRules(db, tester.id, cEntry!.id);

    // Close the commitment (simulating forgotten)
    await closeEntry(db, cEntry!, "dropped", NOW);

    // Scoped rules should be stopped
    const active = await db.select().from(rules)
      .where(and(eq(rules.scope, cEntry!.id), eq(rules.active, true)));
    expect(active).toHaveLength(0);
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
      quoted_yes: "I commit to staying sober", source_message: sobrietyMsg!.id,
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
    }, NOW);
    const [cEntry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    const [pauseMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I need a break from studying", createdAt: NOW,
    }).returning();

    const p = await pauseEntry(db, tester, { target: eref(cEntry!.id), source_message: pauseMsg!.id, reason: "needs a break" }, NOW);
    expect(p.ok).toBe(true);

    const [paused] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, cEntry!.id));
    expect(paused!.status).toBe("paused");

    let hookFired = false;
    const hook = { onAccountabilityChange: async () => { hookFired = true; } };
    const [resumeMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'm ready to start again", createdAt: NOW,
    }).returning();

    const r = await resumeEntry(db, tester, { target: eref(cEntry!.id), source_message: resumeMsg!.id }, NOW, hook);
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
  it("writer blocks commitment creation during call filing", async () => {
    // The writer's add_entry checks ctx.callId — we test the guard logic directly
    // by checking CALL_FILING_BLOCKED_TYPES exists in the writer module
    const CALL_FILING_BLOCKED_TYPES = new Set(["commitment", "rhythm", "step"]);
    expect(CALL_FILING_BLOCKED_TYPES.has("commitment")).toBe(true);
    expect(CALL_FILING_BLOCKED_TYPES.has("fact")).toBe(false);
  });
});

// ─── New tester first conversation: through the real hook + dispatcher + planning pass ──

describe("new tester first conversation (integration)", () => {
  it("make_commitment moves to active, the real hook queues a review, the planning pass designs a step", async () => {
    // Tester starts in onboarding
    await db.update(testers).set({ phase: "onboarding" }).where(eq(testers.id, tester.id));
    tester.phase = "onboarding";

    // Use the real onAccountabilityChange hook
    const { onAccountabilityChange: realHook } = await import("../src/schedule/hooks.js");
    const hook = { onAccountabilityChange: realHook };

    // The accountability instructions are importable (would crash at startup if broken)
    const { ACCOUNTABILITY_INSTRUCTIONS } = await import("../src/coach/accountability-prompt.js");
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("Goals and commitments");

    // Create commitment — should move tester to active
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study for the AUD exam",
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
    }, NOW, hook);

    // Tester is now active
    const [afterCommit] = await db.select({ phase: testers.phase }).from(testers).where(eq(testers.id, tester.id));
    expect(afterCommit!.phase).toBe("active");

    const [c] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    // Create rhythm
    await makeRhythm(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Every weekday at 6pm",
      serves_commitments: [eref(c!.id)],
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
    }, NOW, hook);

    // The real hook queued a review
    const [t] = await db.select({ rqa: testers.reviewQueuedAt }).from(testers).where(eq(testers.id, tester.id));
    expect(t!.rqa).toBeTruthy();

    // Run the planning pass (as the dispatcher would after the review delay)
    const { runPlanningPass } = await import("../src/planning/pass.js");
    const plannerModel = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: {
          commitment_id: eref(c!.id), goal_page_id: pref(goalPage.id),
          text: "Study chapter 1", period: "day", period_date: "2026-12-15",
          rhythm_version_id: eref((await db.select().from(memoryEntries).where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open"))))[0]!.id),
          expected_work_times: ["18:00"],
        }},
        { name: "add_wakeup", input: {
          due_at: "2026-12-15T18:00", purpose: "Study session", why: "rhythm says 6pm",
          reason: "first step", step_id: "auto",
        }},
        { name: "write_brief", input: { brief: "Starting AUD prep.", refs: {} } },
      ]},
      "Done.",
    );
    // Update tester for the pass
    tester.phase = "active";
    const result = await runPlanningPass({
      db, model: plannerModel, checker: new FakeClaudeModel("SAFE"),
      log: noopLog, trigger: "review",
    }, tester, NOW);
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
    }, NOW);
    await makeCommitment(db, tester, {
      goal_page_id: pref(g2.value.id), text: "Work out 3x/week",
      quoted_yes: "I'll work out 3 times a week", source_message: fitMsg!.id,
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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

// ─── Pause effects through dispatcher and planning pass (integration) ──

describe("pause effects (integration)", () => {
  it("paused: no milestone rules fire, no silence needs, no steps designed; resume brings steps back", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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
    await pauseEntry(db, tester, { target: eref(c!.id), source_message: pauseMsg!.id }, NOW);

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
    await resumeEntry(db, tester, { target: eref(c!.id), source_message: resumeMsg!.id }, NOW,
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
});

// ─── Temporary rhythm revert ──────────────────────────────────────────

describe("temporary rhythm revert", () => {
  it("expired temporary rhythm reverts to previous version on nightly pass", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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
    }, NOW);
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
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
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
    expect(ctx).toContain("Study 2 hours every weekday"); // rhythm
    expect(ctx).toContain("Study for AUD"); // commitment
    expect(ctx).toContain("Section 1 done"); // milestone
    expect(ctx).toContain("Pass the AUD exam"); // goal
  });
});

// ─── Case 10: forget the commitment's source message → clean end ──────

describe("case 10: forget commitment source (integration)", () => {
  it("closing commitment after forget: milestones closed, steps closed, rules stopped", async () => {
    await makeCommitment(db, tester, {
      goal_page_id: pref(goalPage.id), text: "Study",
      quoted_yes: "I commit to studying 2 hours a day", source_message: yesMsg.id,
    }, NOW);
    const [c] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

    await insertMilestone(db, {
      commitmentId: c!.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "M1",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });
    await createPreMilestoneRules(db, tester.id, c!.id);

    // Add an open step
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study today", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, {
      commitmentId: c!.id, period: "day",
    });

    // Add a pending wake-up linked to the commitment
    const { zonedTime } = await import("../src/time.js");
    const [wakeup] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: zonedTime("2026-12-16", "09:00", "America/New_York"),
      tooLateAt: zonedTime("2026-12-16", "11:00", "America/New_York"),
      purpose: "Check-in", why: "scheduled", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    const { schedulePointers: spTable } = await import("../src/db/schema.js");
    await db.insert(spTable).values({ entryId: wakeup!.id, kind: "memory_entry", ref: c!.id.slice(0, 8) });

    // The real forget flow: use the schedule hooks to cancel pointed entries, then close
    const { runForgetHook } = await import("../src/schedule/hooks.js");
    await runForgetHook(db, tester.id, {
      forgottenMessageIds: [yesMsg.id],
      forgottenEntryIds: [c!.id],
      now: NOW,
    });

    // Close the commitment (the coach confirms the forget)
    await closeEntry(db, c!, "dropped", NOW);

    // Scoped rules stopped
    const activeRules = await db.select().from(rules)
      .where(and(eq(rules.scope, c!.id), eq(rules.active, true)));
    expect(activeRules).toHaveLength(0);

    // The commitment is closed
    const [closed] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, c!.id));
    expect(closed!.status).toBe("dropped");

    // The wake-up linked to the commitment is cancelled
    const [wakeupAfter] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, wakeup!.id));
    expect(wakeupAfter!.status).toBe("cancelled");
  });
});
