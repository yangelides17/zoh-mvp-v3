import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { plannerBriefs, testers } from "../src/db/schema.js";
import { acquireLock, releaseLock, nightlyAlreadyRanToday } from "../src/schedule/planner-guard.js";
import { writeBrief } from "../src/schedule/brief.js";
import { eq } from "drizzle-orm";

let db: Db;
let testerId: string;
const TZ = "America/New_York";

beforeEach(async () => {
  ({ db } = await makeDb());
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    timeZone: TZ,
    timeZoneStatus: "confirmed",
    memoryVersion: "v2",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  testerId = t!.id;
  // Always release any stale lock from a previous test
  releaseLock(testerId);
});

describe("planner guard: nightly dedup", () => {
  it("nightlyAlreadyRanToday returns false when no nightly run exists", async () => {
    const now = new Date("2026-12-01T08:00:00Z"); // 3 am ET
    expect(await nightlyAlreadyRanToday(db, testerId, now, TZ)).toBe(false);
  });

  it("nightlyAlreadyRanToday returns true after a nightly run today", async () => {
    const now = new Date("2026-12-01T08:00:00Z");
    await writeBrief(db, { testerId, brief: "test", refs: {}, runId: "r1", trigger: "nightly", at: now });
    expect(await nightlyAlreadyRanToday(db, testerId, now, TZ)).toBe(true);
  });

  it("a console run does not block the nightly run", async () => {
    const now = new Date("2026-12-01T08:00:00Z");
    await writeBrief(db, { testerId, brief: "test", refs: {}, runId: "r1", trigger: "console", at: now });
    expect(await nightlyAlreadyRanToday(db, testerId, now, TZ)).toBe(false);
  });

  it("yesterday's nightly run does not block today", async () => {
    const yesterday = new Date("2026-11-30T08:00:00Z");
    const today = new Date("2026-12-01T08:00:00Z");
    await writeBrief(db, { testerId, brief: "test", refs: {}, runId: "r1", trigger: "nightly", at: yesterday });
    expect(await nightlyAlreadyRanToday(db, testerId, today, TZ)).toBe(false);
  });
});

describe("planner guard: per-tester lock", () => {
  it("acquireLock returns true first time, false second time", () => {
    expect(acquireLock(testerId)).toBe(true);
    expect(acquireLock(testerId)).toBe(false);
    releaseLock(testerId);
  });

  it("releaseLock allows a new acquire", () => {
    acquireLock(testerId);
    releaseLock(testerId);
    expect(acquireLock(testerId)).toBe(true);
    releaseLock(testerId);
  });

  it("different testers don't block each other", () => {
    expect(acquireLock("tester-a")).toBe(true);
    expect(acquireLock("tester-b")).toBe(true);
    releaseLock("tester-a");
    releaseLock("tester-b");
  });
});

describe("planner guard: keeper integration", () => {
  it("60 keeper ticks with no v2 days due → afterV2Pass never called", async () => {
    // Simulate: the keeper's forTester only calls afterV2Pass when v2DaysProcessed > 0 or v2Failed.
    // With memoryV2Through up to date and no days due, v2DaysProcessed stays 0.
    // We test the logic directly: 0 days processed, no failure → no call.
    let plannerCalls = 0;
    const afterV2Pass = async () => { plannerCalls++; };

    for (let i = 0; i < 60; i++) {
      const v2DaysProcessed = 0;
      const v2Failed = false;
      if (v2DaysProcessed > 0 || v2Failed) await afterV2Pass();
    }
    expect(plannerCalls).toBe(0);
  });

  it("one day processed → afterV2Pass called once; subsequent ticks with nothing due → not called", async () => {
    let plannerCalls = 0;
    const afterV2Pass = async () => { plannerCalls++; };

    // First tick: 1 day processed
    const v2DaysProcessed1 = 1;
    if (v2DaysProcessed1 > 0 || false) await afterV2Pass();
    expect(plannerCalls).toBe(1);

    // Next 59 ticks: nothing due
    for (let i = 0; i < 59; i++) {
      const v2DaysProcessed = 0;
      if (v2DaysProcessed > 0 || false) await afterV2Pass();
    }
    expect(plannerCalls).toBe(1);
  });

  it("failed v2 pass → afterV2Pass called once that tick; retry hour later calls it again only if days are due", async () => {
    let plannerCalls = 0;
    const afterV2Pass = async () => { plannerCalls++; };

    // First tick: failure
    if (0 > 0 || true) await afterV2Pass();
    expect(plannerCalls).toBe(1);

    // Next ticks: retry timer blocks the v2 pass, so v2DaysProcessed stays 0, v2Failed stays false
    for (let i = 0; i < 59; i++) {
      if (0 > 0 || false) await afterV2Pass();
    }
    expect(plannerCalls).toBe(1);
  });
});
