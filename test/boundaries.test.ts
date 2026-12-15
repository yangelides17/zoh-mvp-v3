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
import { insertMilestone, getMilestonesForCommitment, replaceMilestone, setRoute } from "../src/memory/milestone-tools.js";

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
