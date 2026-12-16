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
import { insertMilestone, getMilestonesForCommitment, replaceMilestone, setRoute, closeMilestone } from "../src/memory/milestone-tools.js";
import { accountabilityBlock } from "../src/coach/accountability-context.js";
import { addEntry, addAccountabilityDetail } from "../src/memory/store.js";
import { runTool, type ToolResult } from "../src/coach/tools.js";
import type { CoachState } from "../src/coach/state.js";

let db: Db;
let tester: Tester;
let tester2: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertTester(phone = "+19085550100", name = "Alex"): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone, name,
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
    direction: "inbound", contactNumber: phone,
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  tester = await insertTester();
  tester2 = await insertTester("+19085550200", "Sam");
});

// ── F21: twelve milestones stay in order (string-ordering bug) ──────────

describe("G12 · twelve milestones stay in order (F21, PR7)", () => {
  it("milestones 1–12 are returned in insertion order", async () => {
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

    // Second tester's milestones don't leak into the first's
    const committed2 = await seedCommitment(db, tester2, baseNow);
    await insertMilestone(db, {
      testerId: tester2.id, commitmentId: committed2.commitment.id,
      text: "Other person M1", afterLabel: null, beforeLabel: null,
      goalPageId: committed2.goal.id, seenVersion: 0,
    });
    const after = await getMilestonesForCommitment(db, commitmentId);
    expect(after).toHaveLength(12);
  });
});

// ── N29: insert after a non-last milestone doesn't duplicate positions ──

describe("G12 · insert after non-last milestone (N29, PR7)", () => {
  it("inserting after the first of two gives three distinct positions", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    // Insert two milestones sequentially
    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "Alpha",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id, seenVersion: 0,
    });
    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "Gamma",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id, seenVersion: 1,
    });

    // Insert between M1 and M2 (after M1, before not specified)
    const result = await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "Beta",
      afterLabel: "M1", beforeLabel: null, goalPageId: committed.goal.id, seenVersion: 2,
    });
    expect(result.ok).toBe(true);

    const milestones = await getMilestonesForCommitment(db, cid);
    expect(milestones.map((m) => m.entry.text)).toEqual(["Alpha", "Beta", "Gamma"]);

    // All order keys must be distinct
    const keys = milestones.map((m) => m.detail.orderKey);
    expect(new Set(keys).size).toBe(3);
  });
});

// ── N31: changing a milestone's date updates it on the entry too ──────────

describe("G12 · changing milestone date updates both readers (N31, PR7)", () => {
  it("replace date updates entry.when and detail.byDate together", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "Finish chapter 1",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id,
      date: { by: "2027-01-15" }, seenVersion: 0,
    });

    // Change the date
    const result = await replaceMilestone(db, {
      commitmentId: cid, milestoneLabel: "M1",
      date: { by: "2027-02-01" }, seenVersion: 1,
    });
    expect(result.ok).toBe(true);

    const milestones = await getMilestonesForCommitment(db, cid);
    const m1 = milestones[0]!;
    expect(m1.detail.byDate).toBe("2027-02-01");
    expect(m1.entry.when).toBe("2027-02-01");
  });
});

// ── N28/DEC-21: set_route sets the whole route in one call ───────────────

describe("G12 · set_route sets five milestones in one call (N28, PR7)", () => {
  it("a five-milestone route is created atomically", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    const result = await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0,
      milestones: [
        { text: "Start training", date: { by: "2027-01-01" } },
        { text: "Run 5K", date: { by: "2027-02-01" } },
        { text: "Run 10K", date: { by: "2027-03-01" } },
        { text: "Run half marathon", date: { by: "2027-05-01" } },
        { text: "Run marathon", date: { by: "2027-10-01" }, isFinal: true },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.milestones).toHaveLength(5);
    expect(result.milestones.map((m) => m.entry.text)).toEqual([
      "Start training", "Run 5K", "Run 10K", "Run half marathon", "Run marathon",
    ]);
    expect(result.milestones[4]!.detail.isFinal).toBe(true);

    // Second tester's route is independent
    const committed2 = await seedCommitment(db, tester2, baseNow);
    await setRoute(db, {
      testerId: tester2.id, commitmentId: committed2.commitment.id, goalPageId: committed2.goal.id,
      seenVersion: 0, milestones: [{ text: "Only one" }],
    });
    const mine = await getMilestonesForCommitment(db, cid);
    expect(mine).toHaveLength(5);
  });

  it("set_route updates existing milestones, adds new ones, and drops removed ones", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    // Initial route
    await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0,
      milestones: [
        { text: "Alpha", date: { by: "2027-01-01" } },
        { text: "Beta", date: { by: "2027-02-01" } },
        { text: "Gamma", date: { by: "2027-03-01" } },
      ],
    });

    // Replace: keep M1, update M2, drop M3, add new
    const result = await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 1,
      milestones: [
        { label: "M1", text: "Alpha updated" },
        { label: "M2", text: "Beta", date: { by: "2027-04-01" } },
        { text: "Delta (new)", date: { by: "2027-05-01" } },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const ms = result.milestones;
    // Only open milestones appear (Gamma was dropped)
    const openMs = ms.filter((m) => m.entry.status === "open");
    expect(openMs.map((m) => m.entry.text)).toEqual(["Alpha updated", "Beta", "Delta (new)"]);
  });
});

// ── F8/DEC-22/DEC-33: coach gets milestone tools ──────────────────────

describe("F8 · coach milestone tools through runTool (PR7)", () => {
  it("set_route via runTool requires a quoted yes and returns NOT SAVED on failure", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // Build a minimal CoachState
    const state = {
      tester,
      today: "2026-12-01",
      committed: true,
    } as CoachState;

    // No matching quote in any recent message → NOT SAVED
    const result = await runTool(db, state, "set_route", {
      commitment_id: committed.commitment.id.slice(0, 8),
      quoted_yes: "this exact phrase is nowhere",
      seen_version: 0,
      milestones: [{ text: "M1" }],
    }, baseNow);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/^NOT SAVED/);
    }
  });

  it("set_route via runTool succeeds with a valid quoted yes and 8-char ref", async () => {
    // Insert an inbound message with the quote the coach will use
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yeah let's do three milestones", createdAt: baseNow,
    }).returning();
    // Insert an outbound message before it (so the inbound is "since ZOH last wrote")
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "So here's what I'm thinking", createdAt: new Date(baseNow.getTime() - 1000),
      sentAt: new Date(baseNow.getTime() - 1000),
    });

    const committed = await seedCommitment(db, tester, new Date(baseNow.getTime() - 60000));
    const state = { tester, today: "2026-12-01", committed: true } as CoachState;

    const result = await runTool(db, state, "set_route", {
      commitment_id: committed.commitment.id.slice(0, 8),
      quoted_yes: "let's do three milestones",
      seen_version: 0,
      milestones: [
        { text: "Step 1" },
        { text: "Step 2" },
        { text: "Step 3", is_final: true },
      ],
    }, baseNow);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message).toContain("Route set: 3 milestones");
    }
  });

  it("close_milestone via runTool requires a log entry", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "Chapter 1",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id, seenVersion: 0,
    });

    // Create a log
    const log = await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "log",
      text: "Finished chapter 1", when: "2026-12-01",
      sourceMessageId: committed.yes.id,
    }, baseNow);
    await addAccountabilityDetail(db, log.id, tester.id, {
      logMilestoneId: (await getMilestonesForCommitment(db, cid))[0]!.entry.id,
    });

    const state = { tester, today: "2026-12-01", committed: true } as CoachState;
    const result = await runTool(db, state, "close_milestone", {
      commitment_id: cid.slice(0, 8),
      milestone_label: "M1",
      log_entry_id: log.id.slice(0, 8),
      seen_version: 1,
    }, baseNow);
    expect(result.ok).toBe(true);

    const after = await getMilestonesForCommitment(db, cid);
    // M1 should be done (filtered out of open list)
    expect(after.filter((m) => m.entry.status === "open")).toHaveLength(0);
  });
});

// ── F24: a new current milestone counts stall from when it became current ──

describe("G12 · stall counts from when the milestone became current (F24, PR7)", () => {
  it("closing M1 today means M2 isn't stalled on that same day", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    // Insert two milestones
    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "M1 target",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id,
      date: { by: "2026-12-01" }, seenVersion: 0,
    });
    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "M2 target",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id,
      date: { by: "2027-01-15" }, seenVersion: 1,
    });

    // Close M1 by directly marking it done with closedOn = "2026-12-01"
    const milestones = await getMilestonesForCommitment(db, cid);
    const m1Id = milestones[0]!.entry.id;
    await db.update(memoryEntries).set({ status: "done", updatedAt: baseNow }).where(eq(memoryEntries.id, m1Id));
    const { updateAccountabilityDetail } = await import("../src/memory/store.js");
    await updateAccountabilityDetail(db, m1Id, { closedOn: "2026-12-01" });

    // M2 is now current; check stall signal — should NOT be stalled (became current today)
    const { checkStallSignal } = await import("../src/memory/views.js");
    const stall = await checkStallSignal(db, cid, "2026-12-01", "America/New_York");
    expect(stall).toBeNull();

    // Even 13 days later, still not stalled (threshold is 14)
    const stall13 = await checkStallSignal(db, cid, "2026-12-14", "America/New_York");
    expect(stall13).toBeNull();

    // After 14 days with no log → stalled
    const stall14 = await checkStallSignal(db, cid, "2026-12-15", "America/New_York");
    expect(stall14).not.toBeNull();
    expect(stall14!.daysSinceProgress).toBe(14);
  });
});

// ── F25: threshold goals use best/latest, not sum ───────────────────

describe("G12 · threshold goals use best value (F25, PR7)", () => {
  it("higher-is-better uses the max, not the sum", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    // Insert a threshold milestone: bench 225 lbs
    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "Bench 225",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id,
      measure: { type: "threshold", label: "lbs", amount: 225, direction: "higher" },
      date: { by: "2027-03-01" }, seenVersion: 0,
    });

    const milestones = await getMilestonesForCommitment(db, cid);
    const msId = milestones[0]!.entry.id;

    // Log three bench sessions: 185, 195, 205
    for (const val of ["185", "195", "205"]) {
      const log = await addEntry(db, {
        pageId: committed.goal.id, testerId: tester.id, type: "log",
        text: `Benched ${val} lbs`, when: "2026-12-01", sourceMessageId: committed.yes.id,
      }, baseNow);
      await addAccountabilityDetail(db, log.id, tester.id, {
        logMilestoneId: msId, amountLabel: "lbs", amountValue: val,
      });
    }

    const { computeRouteFacts } = await import("../src/planning/risk.js");
    const facts = await computeRouteFacts(db, tester.id, "2026-12-01");
    expect(facts).toHaveLength(1);
    // Should be 205 (best), not 585 (sum)
    expect(facts[0]!.amountDone).toBe(205);
    expect(facts[0]!.amountTarget).toBe(225);
  });

  it("lower-is-better uses the min, not the sum", async () => {
    const committed = await seedCommitment(db, tester2, baseNow);
    const cid = committed.commitment.id;

    // Insert a threshold milestone: 5K under 25 minutes
    await insertMilestone(db, {
      testerId: tester2.id, commitmentId: cid, text: "5K under 25 min",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id,
      measure: { type: "threshold", label: "minutes", amount: 25, direction: "lower" },
      date: { by: "2027-03-01" }, seenVersion: 0,
    });

    const milestones = await getMilestonesForCommitment(db, cid);
    const msId = milestones[0]!.entry.id;

    // Log three runs: 32, 29, 27
    for (const val of ["32", "29", "27"]) {
      const log = await addEntry(db, {
        pageId: committed.goal.id, testerId: tester2.id, type: "log",
        text: `Ran 5K in ${val} min`, when: "2026-12-01", sourceMessageId: committed.yes.id,
      }, baseNow);
      await addAccountabilityDetail(db, log.id, tester2.id, {
        logMilestoneId: msId, amountLabel: "minutes", amountValue: val,
      });
    }

    const { computeRouteFacts } = await import("../src/planning/risk.js");
    const facts = await computeRouteFacts(db, tester2.id, "2026-12-01");
    expect(facts).toHaveLength(1);
    // Should be 27 (best = lowest), not 88 (sum)
    expect(facts[0]!.amountDone).toBe(27);
  });
});

// ── F23: route at risk flag reaches the coach ───────────────────────

describe("F23 · route-at-risk flag in coach prompt (PR7)", () => {
  it("set the flag; the coach's prompt shows it", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    // Set the risk flag
    await db.update(memoryEntryAccountability)
      .set({ riskSince: "2026-11-25", riskReason: "pace is half what's needed" })
      .where(eq(memoryEntryAccountability.entryId, cid));

    const block = await accountabilityBlock(db, tester, baseNow);
    expect(block).toContain("ROUTE AT RISK");
    expect(block).toContain("pace is half what's needed");
  });
});

// ── N27/DEC-20: route version visible in the coach's data block ────────

describe("N27 · route_version shown in accountability block (PR7)", () => {
  it("the data block includes route_version for each commitment", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    // Set a route to bump the version
    await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0, milestones: [{ text: "First" }],
    });

    const block = await accountabilityBlock(db, tester, baseNow);
    expect(block).toContain("route_version: 1");
  });
});

// ── F22: milestone rules shown with rule_id in planner portrait ────────

describe("F22 · milestone rules in planner needs (PR7)", () => {
  it("the portrait includes rule_id for milestone rules due today", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;

    // Insert a milestone with a by-date 3 days from now
    await insertMilestone(db, {
      testerId: tester.id, commitmentId: cid, text: "Chapter 1 done",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id,
      date: { by: "2026-12-04" }, seenVersion: 0,
    });

    // createPreMilestoneRules is called by insertMilestone when it's the first one,
    // so the -3 day rule fires on 2026-12-01 (by_date - 3 = 2026-12-01)
    const { buildPlanningPortrait } = await import("../src/planning/portrait.js");
    const result = await buildPlanningPortrait(db, tester, new Date("2026-12-01T14:00:00Z"));
    // The portrait should include the milestone rule with its id
    expect(result.text).toContain("rule_id");
    expect(result.text).toContain("Milestone rules due today");
  });
});

// ── Issue 1: labels don't shift on close/drop ─────────────────────────

describe("labels stay stable after close (issue 1, PR7)", () => {
  it("closing M1 keeps M2 and M3 labels unchanged", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;
    await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0,
      milestones: [
        { text: "ch1" }, { text: "ch2" }, { text: "ch3" },
      ],
    });
    const before = await getMilestonesForCommitment(db, cid);
    expect(before.map((m) => `${m.label}:${m.entry.text}`)).toEqual(["M1:ch1", "M2:ch2", "M3:ch3"]);

    // Create a log linked to M1 and close it
    const log = await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "log",
      text: "done ch1", when: "2026-12-01", sourceMessageId: committed.yes.id,
    }, baseNow);
    await addAccountabilityDetail(db, log.id, tester.id, { logMilestoneId: before[0]!.entry.id, commitmentId: cid });
    const closeResult = await closeMilestone(db, {
      commitmentId: cid, milestoneLabel: "M1", logEntryId: log.id,
      seenVersion: 1, now: baseNow, timeZone: "America/New_York",
    });
    expect(closeResult.ok).toBe(true);

    // After closing M1, labels should still be M1(done):ch1, M2:ch2, M3:ch3
    const after = await getMilestonesForCommitment(db, cid);
    expect(after.map((m) => `${m.label}:${m.entry.text}:${m.entry.status}`))
      .toEqual(["M1:ch1:done", "M2:ch2:open", "M3:ch3:open"]);
  });
});

// ── Issue 2: close_milestone validates the log ────────────────────────

describe("close_milestone log validation (issue 2, PR7)", () => {
  it("rejects a log that belongs to a different milestone", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;
    await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0, milestones: [{ text: "ch1" }, { text: "ch2" }],
    });
    const ms = await getMilestonesForCommitment(db, cid);

    // Log linked to M2
    const log = await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "log",
      text: "walked", when: "2026-12-01", sourceMessageId: committed.yes.id,
    }, baseNow);
    await addAccountabilityDetail(db, log.id, tester.id, { logMilestoneId: ms[1]!.entry.id, commitmentId: cid });

    // Try to close M1 with M2's log → refused
    const result = await closeMilestone(db, {
      commitmentId: cid, milestoneLabel: "M1", logEntryId: log.id,
      seenVersion: 1, now: baseNow, timeZone: "America/New_York",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not linked to this milestone");
  });

  it("one log can't close two milestones", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;
    await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0, milestones: [{ text: "ch1" }, { text: "ch2" }],
    });
    const ms = await getMilestonesForCommitment(db, cid);

    const log = await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "log",
      text: "did ch1", when: "2026-12-01", sourceMessageId: committed.yes.id,
    }, baseNow);
    await addAccountabilityDetail(db, log.id, tester.id, { logMilestoneId: ms[0]!.entry.id, commitmentId: cid });

    // Close M1 → ok
    const r1 = await closeMilestone(db, {
      commitmentId: cid, milestoneLabel: "M1", logEntryId: log.id,
      seenVersion: 1, now: baseNow, timeZone: "America/New_York",
    });
    expect(r1.ok).toBe(true);

    // Try to close M2 with the same log (re-linked via update) → refused
    const { updateAccountabilityDetail: uad } = await import("../src/memory/store.js");
    await uad(db, log.id, { logMilestoneId: ms[1]!.entry.id });
    const r2 = await closeMilestone(db, {
      commitmentId: cid, milestoneLabel: "M2", logEntryId: log.id,
      seenVersion: r1.ok ? r1.newVersion! : 2, now: baseNow, timeZone: "America/New_York",
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain("already closed another");
  });
});

// ── Issue 3: milestone e: refs in data block ──────────────────────────

describe("milestone e: refs visible in accountability block (issue 3, PR7)", () => {
  it("each milestone line shows its e: ref", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    await setRoute(db, {
      testerId: tester.id, commitmentId: committed.commitment.id, goalPageId: committed.goal.id,
      seenVersion: 0, milestones: [{ text: "Alpha" }, { text: "Beta" }],
    });
    const block = await accountabilityBlock(db, tester, baseNow);
    // Each milestone line should have [e:xxxxxxxx]
    expect(block).toMatch(/M1 \[e:[a-f0-9]{8}\]: Alpha/);
    expect(block).toMatch(/M2 \[e:[a-f0-9]{8}\]: Beta/);
  });
});

// ── Issue 5: refused call doesn't bump route_version ──────────────────

describe("refusal changes nothing (issue 5, PR7)", () => {
  it("a refused closeMilestone leaves route_version unchanged", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;
    await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0, milestones: [{ text: "ch1" }],
    });

    const { getRouteVersion } = await import("../src/memory/milestone-tools.js");
    const vBefore = await getRouteVersion(db, cid);

    // Try to close with a non-existent log → refused
    const result = await closeMilestone(db, {
      commitmentId: cid, milestoneLabel: "M1", logEntryId: "00000000-0000-0000-0000-000000000000",
      seenVersion: vBefore, now: baseNow, timeZone: "America/New_York",
    });
    expect(result.ok).toBe(false);

    // Version should not have changed
    const vAfter = await getRouteVersion(db, cid);
    expect(vAfter).toBe(vBefore);
  });
});

// ── Issue 6: set_route input validation ───────────────────────────────

describe("set_route validates inputs (issue 6, PR7)", () => {
  it("rejects an invalid date format", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yes let's go", createdAt: baseNow,
    });
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "proposal", createdAt: new Date(baseNow.getTime() - 1000),
      sentAt: new Date(baseNow.getTime() - 1000),
    });
    const state = { tester, today: "2026-12-01", committed: true } as CoachState;
    const result = await runTool(db, state, "set_route", {
      commitment_id: committed.commitment.id.slice(0, 8),
      quoted_yes: "yes let's go",
      seen_version: 0,
      milestones: [{ text: "Bad date", by: "next week" }],
    }, baseNow);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("YYYY-MM-DD");
  });

  it("rejects a closed commitment", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    await db.update(memoryEntries).set({ status: "done" }).where(eq(memoryEntries.id, committed.commitment.id));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yes", createdAt: baseNow,
    });
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "q", createdAt: new Date(baseNow.getTime() - 1000),
      sentAt: new Date(baseNow.getTime() - 1000),
    });
    const state = { tester, today: "2026-12-01", committed: true } as CoachState;
    const result = await runTool(db, state, "set_route", {
      commitment_id: committed.commitment.id.slice(0, 8),
      quoted_yes: "yes",
      seen_version: 0,
      milestones: [{ text: "M1" }],
    }, baseNow);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not open");
  });
});

// ── Issue 8: lower-is-better with no logs ─────────────────────────────

describe("F25 no-logs shows null, not 0 (issue 8, PR7)", () => {
  it("no logs: amountDone is null, not 0", async () => {
    const committed = await seedCommitment(db, tester2, baseNow);
    const cid = committed.commitment.id;
    await insertMilestone(db, {
      testerId: tester2.id, commitmentId: cid, text: "5K under 25",
      afterLabel: null, beforeLabel: null, goalPageId: committed.goal.id,
      measure: { type: "threshold", label: "min", amount: 25, direction: "lower" },
      date: { by: "2027-03-01" }, seenVersion: 0,
    });
    const { computeRouteFacts } = await import("../src/planning/risk.js");
    const facts = await computeRouteFacts(db, tester2.id, "2026-12-01");
    expect(facts[0]!.amountDone).toBeNull();
  });
});

// ── Full lifecycle: set → log → close M1 → close M2 ──────────────────

describe("full milestone lifecycle through runTool (PR7)", () => {
  it("set route, log, close M1, close M2 — labels stable throughout", async () => {
    // Setup: inbound yes message
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "here's the plan", createdAt: new Date(baseNow.getTime() - 2000),
      sentAt: new Date(baseNow.getTime() - 2000),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "sounds good, let's do two chapters", createdAt: new Date(baseNow.getTime() - 1000),
    });
    const committed = await seedCommitment(db, tester, new Date(baseNow.getTime() - 60000));
    const state = { tester, today: "2026-12-01", committed: true } as CoachState;
    const cRef = committed.commitment.id.slice(0, 8);

    // Step 1: set route with 2 milestones
    const r1 = await runTool(db, state, "set_route", {
      commitment_id: cRef, quoted_yes: "let's do two chapters",
      seen_version: 0,
      milestones: [
        { text: "Read ch1", by: "2027-01-15" },
        { text: "Read ch2", by: "2027-02-15" },
      ],
    }, baseNow);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.message).toContain("route_version:");
    const v1 = parseInt(r1.message.match(/route_version: (\d+)/)![1]!);

    // Read the data block to get the milestone e: refs
    const block1 = await accountabilityBlock(db, tester, baseNow);
    const m1Ref = block1.match(/M1 \[e:([a-f0-9]{8})\]/)![1]!;
    const m2Ref = block1.match(/M2 \[e:([a-f0-9]{8})\]/)![1]!;

    // Step 2: log progress toward M1 via add_log
    const logResult = await runTool(db, state, "add_log", {
      milestone: m1Ref,
      amount_value: "1",
      amount_label: "chapters",
    }, baseNow);
    expect(logResult.ok).toBe(true);

    // Extract the log's e: ref from the result
    const logRef = (logResult as { ok: true; message: string }).message.match(/e:([a-f0-9]{8})/)![1]!;

    // Step 3: close M1
    const r3 = await runTool(db, state, "close_milestone", {
      commitment_id: cRef, milestone_label: "M1",
      log_entry_id: logRef, seen_version: v1,
    }, baseNow);
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.message).toContain("route_version:");
    const v2 = parseInt(r3.message.match(/route_version: (\d+)/)![1]!);
    expect(v2).toBe(v1 + 1);

    // After closing M1, labels should still be M1(done) and M2(open)
    const block2 = await accountabilityBlock(db, tester, baseNow);
    expect(block2).toMatch(/M1.*ch1.*done/);
    expect(block2).toMatch(/M2.*ch2.*← current/);

    // Step 4: log toward M2
    const log2 = await runTool(db, state, "add_log", {
      milestone: m2Ref,
      amount_value: "1",
      amount_label: "chapters",
    }, baseNow);
    expect(log2.ok).toBe(true);
    const logRef2 = (log2 as { ok: true; message: string }).message.match(/e:([a-f0-9]{8})/)![1]!;

    // Step 5: close M2 with the new version
    const r5 = await runTool(db, state, "close_milestone", {
      commitment_id: cRef, milestone_label: "M2",
      log_entry_id: logRef2, seen_version: v2,
    }, baseNow);
    expect(r5.ok).toBe(true);

    // Both done, labels unchanged
    const after = await getMilestonesForCommitment(db, committed.commitment.id);
    expect(after.map((m) => `${m.label}:${m.entry.status}`)).toEqual(["M1:done", "M2:done"]);
  });
});

// ── Fix 1: set_route doesn't crash on second change ──────────────────

describe("set_route survives repeated changes (fix 1, PR7)", () => {
  it("close a, then set route four times with swaps and drops, a stays M1 done", async () => {
    // Setup: yes message
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "proposal", createdAt: new Date(baseNow.getTime() - 2000),
      sentAt: new Date(baseNow.getTime() - 2000),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yes let's do it all", createdAt: new Date(baseNow.getTime() - 1000),
    });
    const committed = await seedCommitment(db, tester, new Date(baseNow.getTime() - 60000));
    const state = { tester, today: "2026-12-01", committed: true } as CoachState;
    const cRef = committed.commitment.id.slice(0, 8);

    // Set initial route: a, b, c
    const r1 = await runTool(db, state, "set_route", {
      commitment_id: cRef, quoted_yes: "yes let's do it all",
      seen_version: 0,
      milestones: [{ text: "a" }, { text: "b" }, { text: "c" }],
    }, baseNow) as { ok: true; message: string };
    expect(r1.ok).toBe(true);
    const v1 = parseInt(r1.message.match(/route_version: (\d+)/)![1]!);

    // Log and close M1 (a)
    const block = await accountabilityBlock(db, tester, baseNow);
    const m1Ref = block.match(/M1 \[e:([a-f0-9]{8})\]/)![1]!;
    await runTool(db, state, "add_log", { milestone: m1Ref }, baseNow);
    const logRef = ((await runTool(db, state, "add_log", { milestone: m1Ref }, baseNow)) as { ok: true; message: string }).message.match(/e:([a-f0-9]{8})/)![1]!;
    const closeR = await runTool(db, state, "close_milestone", {
      commitment_id: cRef, milestone_label: "M1", log_entry_id: logRef, seen_version: v1,
    }, baseNow) as { ok: true; message: string };
    expect(closeR.ok).toBe(true);
    let v = parseInt(closeR.message.match(/route_version: (\d+)/)![1]!);

    // Change 1: keep b and c (a is done and stays). Read labels from the block.
    const block2 = await accountabilityBlock(db, tester, baseNow);
    const bLabel1 = block2.match(/(M\d+).*?: b/)![1]!;
    const cLabel1 = block2.match(/(M\d+).*?: c/)![1]!;
    const r2 = await runTool(db, state, "set_route", {
      commitment_id: cRef, quoted_yes: "yes let's do it all",
      seen_version: v,
      milestones: [{ label: bLabel1, text: "b" }, { label: cLabel1, text: "c" }],
    }, baseNow) as { ok: true; message: string };
    expect(r2.ok).toBe(true);
    v = parseInt(r2.message.match(/route_version: (\d+)/)![1]!);

    // Change 2: swap b and c. Read labels again.
    const block3 = await accountabilityBlock(db, tester, baseNow);
    const bLabel2 = block3.match(/(M\d+).*?: b/)![1]!;
    const cLabel2 = block3.match(/(M\d+).*?: c/)![1]!;
    const r3 = await runTool(db, state, "set_route", {
      commitment_id: cRef, quoted_yes: "yes let's do it all",
      seen_version: v,
      milestones: [{ label: cLabel2, text: "c" }, { label: bLabel2, text: "b" }],
    }, baseNow) as { ok: true; message: string };
    expect(r3.ok).toBe(true);
    v = parseInt(r3.message.match(/route_version: (\d+)/)![1]!);

    // Change 3: drop c, add d. Read labels again.
    const block4 = await accountabilityBlock(db, tester, baseNow);
    const bLabel3 = block4.match(/(M\d+).*?: b/)![1]!;
    const r4 = await runTool(db, state, "set_route", {
      commitment_id: cRef, quoted_yes: "yes let's do it all",
      seen_version: v,
      milestones: [{ label: bLabel3, text: "b" }, { text: "d" }],
    }, baseNow) as { ok: true; message: string };
    expect(r4.ok).toBe(true);
    v = parseInt(r4.message.match(/route_version: (\d+)/)![1]!);

    // Change 4: drop_milestone on b, then set route again. Read b's label.
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yeah drop b", createdAt: baseNow,
    });
    const block4b = await accountabilityBlock(db, tester, baseNow);
    const bLabel4 = block4b.match(/(M\d+).*?: b/)![1]!;
    const dropR = await runTool(db, state, "drop_milestone", {
      commitment_id: cRef, milestone_label: bLabel4, reason: "done differently",
      quoted_yes: "yeah drop b", seen_version: v,
    }, baseNow) as { ok: true; message: string };
    expect(dropR.ok).toBe(true);
    v = parseInt(dropR.message.match(/route_version: (\d+)/)![1]!);

    // Read the block to find d's current label
    const block5 = await accountabilityBlock(db, tester, baseNow);
    const dLabel = block5.match(/(M\d+).*?: d/)![1]!;
    const r5 = await runTool(db, state, "set_route", {
      commitment_id: cRef, quoted_yes: "yes let's do it all",
      seen_version: v,
      milestones: [{ label: dLabel, text: "d" }, { text: "e" }],
    }, baseNow) as { ok: true; message: string };
    expect(r5.ok).toBe(true);

    // After all changes, "a" must be M1 and done
    const final = await getMilestonesForCommitment(db, committed.commitment.id);
    const aMs = final.find((m) => m.entry.text === "a");
    expect(aMs).toBeDefined();
    expect(aMs!.label).toBe("M1");
    expect(aMs!.entry.status).toBe("done");
  });
});

// ── Fix 2: impossible dates refused ──────────────────────────────────

describe("impossible dates refused (fix 2, PR7)", () => {
  it("2026-02-31 is not a real date", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yes", createdAt: baseNow,
    });
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "q", createdAt: new Date(baseNow.getTime() - 1000),
      sentAt: new Date(baseNow.getTime() - 1000),
    });
    const state = { tester, today: "2026-12-01", committed: true } as CoachState;
    const result = await runTool(db, state, "set_route", {
      commitment_id: committed.commitment.id.slice(0, 8),
      quoted_yes: "yes",
      seen_version: 0,
      milestones: [{ text: "M1", by: "2026-02-31" }],
    }, baseNow);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not a real date");
  });
});

// ── Fix 3: atomic version bump ───────────────────────────────────────

describe("atomic version bump (fix 3, PR7)", () => {
  it("bumpRouteVersion fails if version moved since check", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const cid = committed.commitment.id;
    await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 0, milestones: [{ text: "ch1" }],
    });
    // Version is now 1. Manually bump it to simulate a concurrent change.
    await db.update(memoryEntryAccountability)
      .set({ routeVersion: 99 })
      .where(eq(memoryEntryAccountability.entryId, cid));

    // Try to set route with seenVersion 1 — should fail at bump time
    const result = await setRoute(db, {
      testerId: tester.id, commitmentId: cid, goalPageId: committed.goal.id,
      seenVersion: 1, milestones: [{ text: "ch1 updated" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Route changed");
  });
});
