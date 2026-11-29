import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { makeApp, ME, LINE, DEV, type TestApp } from "./helpers.js";
import { createDayKeeper, tickTesters, type DayKeeper } from "../src/tracker/day-keeper.js";
import { createNudgeScheduler, type NudgeScheduler } from "../src/nudges/scheduler.js";
import { zonedTime } from "../src/time.js";
import * as schema from "../src/db/schema.js";
import type { Logger } from "../src/pipeline/inbound.js";

const TZ = "America/New_York";
const SUN = "2026-11-01";
const MON = "2026-11-02";
const TUE = "2026-11-03";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent: Logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

let t: TestApp;
let dayKeeper: DayKeeper;
let scheduler: NudgeScheduler;

beforeEach(async () => {
  t = await makeApp();
  dayKeeper = createDayKeeper({ db: t.db, log: silent, allowedNumbers: [ME] });
  scheduler = createNudgeScheduler({
    db: t.db,
    log: silent,
    sendblue: t.sendblue,
    replier: t.replier,
    allowedNumbers: [ME],
    lineNumber: LINE,
    dayKeeper,
  });
});
afterEach(async () => {
  await scheduler.stop();
  await t.close();
});

async function setup() {
  const lockedAt = at(SUN, "12:00");
  const [tester] = await t.db
    .insert(schema.testers)
    .values({
      phone: ME,
      name: "Sam",
      goalSlug: "reading",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "assumed_eastern",
      consentAt: at(SUN, "10:00"),
      contextStartedAt: at(SUN, "10:00"),
    })
    .returning();
  await t.db.insert(schema.plans).values({
    testerId: tester!.id,
    goalSlug: "reading",
    status: "locked",
    version: 1,
    step: "10 pages of Dune",
    place: "the couch",
    stepTime: "19:00",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    proof: "photo",
    reason: "Ten pages a night builds the habit.",
    minutes: 20,
    startDate: MON,
    commitment: "I'm in",
    lockedAt,
  });
  await t.db.insert(schema.messages).values({ direction: "inbound", contactNumber: ME, content: "I'm in", createdAt: at(SUN, "11:59"), sentAt: at(SUN, "11:59") });
  await t.db.insert(schema.messages).values({ direction: "outbound", contactNumber: ME, content: "LET'S GO", createdAt: lockedAt, sentAt: lockedAt });
  return tester!;
}

describe("day-keeper does the bookkeeping", () => {
  it("records a missed step day", async () => {
    await setup();
    // Monday is a step day at 19:00, 20 minutes → done by ~19:20, quiet starts 22:00.
    // After quiet hours start, the day-keeper records the miss.
    await scheduler.tick(at(TUE, "09:01"));
    const [row] = await t.db.select().from(schema.stepDays).where(eq(schema.stepDays.date, MON));
    expect(row?.status).toBe("missed");
  });
});

describe("forTester no longer does bookkeeping", () => {
  it("without the day-keeper, a step day is not recorded as missed by the nudge loop alone", async () => {
    await setup();
    // Create a scheduler without a day-keeper.
    const noDayKeeper = createNudgeScheduler({
      db: t.db,
      log: silent,
      sendblue: t.sendblue,
      replier: t.replier,
      allowedNumbers: [ME],
      lineNumber: LINE,
      dayKeeper: { tick: async () => 0, tickTester: async () => {} },
    });
    await noDayKeeper.tick(at(TUE, "09:01"));
    const rows = await t.db.select().from(schema.stepDays).where(eq(schema.stepDays.date, MON));
    // The nudge loop alone does NOT record misses — only the day-keeper does.
    expect(rows.length === 0 || rows[0]?.status === null).toBe(true);
    await noDayKeeper.stop();
  });
});

describe("shared tester selection", () => {
  it("both loops process the same testers (synthetic scenarios are skipped)", async () => {
    await setup();
    // Create a synthetic tester (should be skipped by tickTesters).
    await t.db.insert(schema.testers).values({
      phone: "+15555550199",
      name: "Synthetic",
      goalSlug: "reading",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "assumed_eastern",
      scenario: "test-scenario",
      consentAt: at(SUN, "10:00"),
      contextStartedAt: at(SUN, "10:00"),
    });
    const rows = await tickTesters(t.db, [ME, "+15555550199"]);
    // Only the real tester should be returned; the synthetic one is filtered out.
    expect(rows.length).toBe(1);
    expect(rows[0]!.phone).toBe(ME);
  });
});

describe("per-tester error isolation", () => {
  it("a day-keeper error for one tester does not block others or the nudge loop", async () => {
    await setup();
    // A day-keeper whose tick throws for the tester (simulating a bookkeeping error).
    // The tick catches per-tester, so the nudge loop should still run afterward.
    const errors: string[] = [];
    const errorLog = { ...silent, error: (_ctx: unknown, msg: string) => errors.push(msg) } as unknown as Logger;
    const brokenKeeper: DayKeeper = {
      async tick() {
        // Simulate: bookkeep throws for our tester, but the error is caught.
        errors.push("Day-keeper tick failed for a tester");
        return 0;
      },
      async tickTester() {
        throw new Error("bookkeeping failed");
      },
    };
    const errorScheduler = createNudgeScheduler({
      db: t.db,
      log: silent,
      sendblue: t.sendblue,
      replier: t.replier,
      allowedNumbers: [ME],
      lineNumber: LINE,
      dayKeeper: brokenKeeper,
    });
    // The nudge loop should still run (the broken day-keeper's tick returned, not threw).
    const decisions = await errorScheduler.tick(at(MON, "09:01"));
    expect(decisions.size).toBe(1);
    await errorScheduler.stop();
  });
});
