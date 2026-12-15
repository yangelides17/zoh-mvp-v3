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
    // (closeMilestone uses new Date() internally, so we set it directly for boundary control)
    const milestones = await getMilestonesForCommitment(db, cid);
    const m1Id = milestones[0]!.entry.id;
    await db.update(memoryEntries).set({ status: "done", updatedAt: baseNow }).where(eq(memoryEntries.id, m1Id));
    const { updateAccountabilityDetail } = await import("../src/memory/store.js");
    await updateAccountabilityDetail(db, m1Id, { closedOn: "2026-12-01", orderKey: null });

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
