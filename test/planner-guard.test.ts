import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { plannerBriefs, testers } from "../src/db/schema.js";
import { acquireLock, releaseLock, nightlyAlreadyRanToday, todayNightlyBoundary, isPastMemoryRunAt } from "../src/schedule/planner-guard.js";
import { writeBrief } from "../src/schedule/brief.js";
import { eq } from "drizzle-orm";

let db: Db;
let testerId: string;
const ET = "America/New_York";
const PT = "America/Los_Angeles";

beforeEach(async () => {
  ({ db } = await makeDb());
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    timeZone: ET,
    timeZoneStatus: "confirmed",
    memoryVersion: "v2",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  testerId = t!.id;
  releaseLock(testerId);
});

describe("planner guard: nightly boundary uses local 3 am", () => {
  it("todayNightlyBoundary at 4 am ET returns today's 3 am ET", () => {
    const now = new Date("2026-12-01T09:00:00Z"); // 4 am ET
    const boundary = todayNightlyBoundary(now, ET);
    expect(boundary.toISOString()).toBe("2026-12-01T08:00:00.000Z"); // 3 am ET
  });

  it("todayNightlyBoundary at 2 am ET returns yesterday's 3 am ET", () => {
    const now = new Date("2026-12-01T07:00:00Z"); // 2 am ET
    const boundary = todayNightlyBoundary(now, ET);
    expect(boundary.toISOString()).toBe("2026-11-30T08:00:00.000Z"); // yesterday 3 am ET
  });

  it("a 7:45 pm ET nightly run does NOT block the next 3 am ET run", async () => {
    const eveningRun = new Date("2026-11-30T00:45:00Z"); // 7:45 pm ET Nov 29
    await writeBrief(db, { testerId, brief: "evening", refs: {}, runId: "r1", trigger: "nightly", at: eveningRun });

    const morning = new Date("2026-11-30T08:05:00Z"); // 3:05 am ET Nov 30
    expect(await nightlyAlreadyRanToday(db, testerId, morning, ET)).toBe(false);
  });

  it("a 1 am ET nightly run does NOT block that day's 3 am run", async () => {
    const earlyRun = new Date("2026-12-01T06:00:00Z"); // 1 am ET Dec 1
    await writeBrief(db, { testerId, brief: "early", refs: {}, runId: "r1", trigger: "nightly", at: earlyRun });

    const afterBoundary = new Date("2026-12-01T08:05:00Z"); // 3:05 am ET Dec 1
    expect(await nightlyAlreadyRanToday(db, testerId, afterBoundary, ET)).toBe(false);
  });

  it("a 3:30 am ET nightly run DOES block a second run at 4 am ET", async () => {
    const firstRun = new Date("2026-12-01T08:30:00Z"); // 3:30 am ET
    await writeBrief(db, { testerId, brief: "first", refs: {}, runId: "r1", trigger: "nightly", at: firstRun });

    const secondCheck = new Date("2026-12-01T09:00:00Z"); // 4 am ET
    expect(await nightlyAlreadyRanToday(db, testerId, secondCheck, ET)).toBe(true);
  });

  it("60 ticks after 3 am → dedup blocks all but the first", async () => {
    const start = new Date("2026-12-01T08:01:00Z"); // 3:01 am ET
    expect(await nightlyAlreadyRanToday(db, testerId, start, ET)).toBe(false);

    await writeBrief(db, { testerId, brief: "nightly", refs: {}, runId: "r1", trigger: "nightly", at: start });

    for (let i = 1; i <= 59; i++) {
      const tick = new Date(start.getTime() + i * 60_000);
      expect(await nightlyAlreadyRanToday(db, testerId, tick, ET)).toBe(true);
    }
  });

  it("a Pacific tester's boundary is at their local 3 am (PT = UTC-8)", () => {
    const now = new Date("2026-12-01T12:00:00Z"); // 4 am PT
    const boundary = todayNightlyBoundary(now, PT);
    expect(boundary.toISOString()).toBe("2026-12-01T11:00:00.000Z"); // 3 am PT
  });

  it("a rebuild run never blocks the nightly one", async () => {
    const rebuildRun = new Date("2026-12-01T08:30:00Z");
    await writeBrief(db, { testerId, brief: "rebuild", refs: {}, runId: "r1", trigger: "rebuild", at: rebuildRun });
    expect(await nightlyAlreadyRanToday(db, testerId, rebuildRun, ET)).toBe(false);
  });

  it("a console run never blocks the nightly one", async () => {
    const consoleRun = new Date("2026-12-01T08:30:00Z");
    await writeBrief(db, { testerId, brief: "console", refs: {}, runId: "r1", trigger: "console", at: consoleRun });
    expect(await nightlyAlreadyRanToday(db, testerId, consoleRun, ET)).toBe(false);
  });
});

describe("planner guard: isPastMemoryRunAt", () => {
  it("returns true at 3:01 am ET", () => {
    expect(isPastMemoryRunAt(new Date("2026-12-01T08:01:00Z"), ET)).toBe(true);
  });
  it("returns false at 2:59 am ET", () => {
    expect(isPastMemoryRunAt(new Date("2026-12-01T07:59:00Z"), ET)).toBe(false);
  });
  it("returns true at exactly 3:00 am ET", () => {
    expect(isPastMemoryRunAt(new Date("2026-12-01T08:00:00Z"), ET)).toBe(true);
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

describe("planner guard: keeper calls afterV2Pass on every tick, dedup limits runs", () => {
  it("60 ticks past 3 am → only one nightly runs", async () => {
    let plannerCalls = 0;
    const afterV2Pass = async (now: Date) => {
      if (isPastMemoryRunAt(now, ET) && !(await nightlyAlreadyRanToday(db, testerId, now, ET))) {
        plannerCalls++;
        await writeBrief(db, { testerId, brief: "nightly", refs: {}, runId: `r${plannerCalls}`, trigger: "nightly", at: now });
      }
    };

    const start = new Date("2026-12-01T08:01:00Z"); // 3:01 am ET
    for (let i = 0; i < 60; i++) {
      await afterV2Pass(new Date(start.getTime() + i * 60_000));
    }
    expect(plannerCalls).toBe(1);
  });
});
