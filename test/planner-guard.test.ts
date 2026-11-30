import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { plannerRuns, testers } from "../src/db/schema.js";
import {
  acquireLock, releaseLock, nightlyAllowed, todayNightlyBoundary,
  isPastMemoryRunAt, recordRunStart, recordRunEnd, alertIfExhausted,
  MAX_NIGHTLY_ATTEMPTS, RETRY_AFTER_MS,
} from "../src/schedule/planner-guard.js";
import { eq, count } from "drizzle-orm";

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

describe("planner guard: nightly boundary", () => {
  it("todayNightlyBoundary at 4 am ET returns today's 3 am ET", () => {
    const now = new Date("2026-12-01T09:00:00Z");
    expect(todayNightlyBoundary(now, ET).toISOString()).toBe("2026-12-01T08:00:00.000Z");
  });

  it("todayNightlyBoundary at 2 am ET returns yesterday's 3 am ET", () => {
    const now = new Date("2026-12-01T07:00:00Z");
    expect(todayNightlyBoundary(now, ET).toISOString()).toBe("2026-11-30T08:00:00.000Z");
  });

  it("Pacific tester's boundary is at their local 3 am", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    expect(todayNightlyBoundary(now, PT).toISOString()).toBe("2026-12-01T11:00:00.000Z");
  });
});

describe("planner guard: nightlyAllowed with run attempts", () => {
  it("allowed when no attempts exist", async () => {
    const now = new Date("2026-12-01T08:05:00Z");
    expect(await nightlyAllowed(db, testerId, now, ET)).toEqual({ allowed: true });
  });

  it("blocked after a successful attempt", async () => {
    const now = new Date("2026-12-01T08:05:00Z");
    const runId = await recordRunStart(db, testerId, "nightly", now);
    await recordRunEnd(db, runId, "succeeded", now);
    expect(await nightlyAllowed(db, testerId, now, ET)).toEqual({ allowed: false, reason: "already succeeded today" });
  });

  it("allowed 1 hour after a failed attempt", async () => {
    const failTime = new Date("2026-12-01T08:05:00Z");
    const runId = await recordRunStart(db, testerId, "nightly", failTime);
    await recordRunEnd(db, runId, "failed", failTime, undefined, "API error");

    const tooSoon = new Date(failTime.getTime() + 30 * 60_000);
    expect(await nightlyAllowed(db, testerId, tooSoon, ET)).toEqual({ allowed: false, reason: "retry cooldown (1 hour)" });

    const afterCooldown = new Date(failTime.getTime() + 61 * 60_000);
    expect(await nightlyAllowed(db, testerId, afterCooldown, ET)).toEqual({ allowed: true });
  });

  it("blocked after 3 failed attempts (exhausted)", async () => {
    for (let i = 0; i < 3; i++) {
      const at = new Date(new Date("2026-12-01T08:05:00Z").getTime() + i * 2 * 60 * 60_000);
      const runId = await recordRunStart(db, testerId, "nightly", at);
      await recordRunEnd(db, runId, "failed", at, undefined, "API error");
    }
    const later = new Date("2026-12-01T15:00:00Z");
    expect(await nightlyAllowed(db, testerId, later, ET)).toEqual({ allowed: false, reason: "3 attempts exhausted" });
  });

  it("a 7:45 pm ET success doesn't block the next 3 am ET", async () => {
    const evening = new Date("2026-11-30T00:45:00Z");
    const runId = await recordRunStart(db, testerId, "nightly", evening);
    await recordRunEnd(db, runId, "succeeded", evening);

    const morning = new Date("2026-11-30T08:05:00Z");
    expect(await nightlyAllowed(db, testerId, morning, ET)).toEqual({ allowed: true });
  });

  it("console and rebuild runs don't block nightly", async () => {
    const now = new Date("2026-12-01T08:30:00Z");
    const r1 = await recordRunStart(db, testerId, "console", now);
    await recordRunEnd(db, r1, "succeeded", now);
    const r2 = await recordRunStart(db, testerId, "rebuild", now);
    await recordRunEnd(db, r2, "succeeded", now);

    expect(await nightlyAllowed(db, testerId, now, ET)).toEqual({ allowed: true });
  });
});

describe("planner guard: failure-driven retry scenario", () => {
  it("planner throws every call → 60 ticks → 1 attempt first hour, 3 total, then alert", async () => {
    const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
    let attempts = 0;

    // 60 ticks, 1 minute apart, starting 3:01 am ET
    for (let i = 0; i < 60; i++) {
      const now = new Date(new Date("2026-12-01T08:01:00Z").getTime() + i * 60_000);
      const check = await nightlyAllowed(db, testerId, now, ET);
      if (!check.allowed) continue;
      attempts++;
      const runId = await recordRunStart(db, testerId, "nightly", now);
      await recordRunEnd(db, runId, "failed", now, undefined, "API outage");
    }
    // Only 1 attempt in the first hour (the rest are on cooldown)
    expect(attempts).toBe(1);

    // Continue at 1-hour intervals for 2 more hours
    for (let hour = 1; hour <= 2; hour++) {
      const now = new Date(new Date("2026-12-01T08:01:00Z").getTime() + hour * 60 * 60_000);
      const check = await nightlyAllowed(db, testerId, now, ET);
      if (!check.allowed) continue;
      attempts++;
      const runId = await recordRunStart(db, testerId, "nightly", now);
      await recordRunEnd(db, runId, "failed", now, undefined, "API outage");
    }
    expect(attempts).toBe(3);

    // Exhausted
    const later = new Date("2026-12-01T15:00:00Z");
    expect((await nightlyAllowed(db, testerId, later, ET)).allowed).toBe(false);

    // Alert fires without throwing
    await alertIfExhausted(db, testerId, later, ET, log);
  });

  it("successful run → exactly 1 attempt, no more allowed", async () => {
    const now = new Date("2026-12-01T08:05:00Z");
    const runId = await recordRunStart(db, testerId, "nightly", now);
    await recordRunEnd(db, runId, "succeeded", now, 0.25);

    const later = new Date("2026-12-01T09:00:00Z");
    expect(await nightlyAllowed(db, testerId, later, ET)).toEqual({ allowed: false, reason: "already succeeded today" });

    const [row] = await db.select({ n: count() }).from(plannerRuns).where(eq(plannerRuns.testerId, testerId));
    expect(row?.n).toBe(1);
  });
});

describe("planner guard: lock", () => {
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
});

describe("isPastMemoryRunAt", () => {
  it("true at 3:01 am ET", () => expect(isPastMemoryRunAt(new Date("2026-12-01T08:01:00Z"), ET)).toBe(true));
  it("false at 2:59 am ET", () => expect(isPastMemoryRunAt(new Date("2026-12-01T07:59:00Z"), ET)).toBe(false));
});
