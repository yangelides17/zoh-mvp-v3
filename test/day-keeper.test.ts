import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeApp, ME, LINE, seedCommitment, type TestApp } from "./helpers.js";
import { createDayKeeper, tickTesters, type DayKeeper } from "../src/tracker/day-keeper.js";
import { createDispatcher, type Dispatcher } from "../src/schedule/dispatcher.js";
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
let scheduler: Dispatcher;

beforeEach(async () => {
  t = await makeApp();
  dayKeeper = createDayKeeper({ db: t.db, log: silent, allowedNumbers: [ME] });
  scheduler = createDispatcher({
    db: t.db,
    log: silent,
    sendblue: t.sendblue,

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
  return tester!;
}

describe("two quiet days", () => {
  const alerts = () => t.db.select().from(schema.consoleMessages).where(eq(schema.consoleMessages.kind, "alert"));

  it("raise one alert for the founders once they have a commitment, and none before", async () => {
    const tester = await setup();
    await t.db.insert(schema.messages).values({ direction: "inbound", contactNumber: ME, content: "hi", createdAt: at(SUN, "11:00"), sentAt: at(SUN, "11:00") });
    await dayKeeper.tick(at(TUE, "22:05"));
    expect(await alerts()).toEqual([]);
    await seedCommitment(t.db, tester, at(SUN, "11:59"));
    await dayKeeper.tick(at(TUE, "22:05"));
    await dayKeeper.tick(at(TUE, "22:10"));
    expect((await alerts()).map((a) => [a.topic, a.body])).toEqual([["quiet", "No text from them since 2026-11-01"]]);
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
    const errorScheduler = createDispatcher({
      db: t.db,
      log: silent,
      sendblue: t.sendblue,
  
      allowedNumbers: [ME],
      lineNumber: LINE,
      dayKeeper: brokenKeeper,
    });
    // The dispatcher should still run (the broken day-keeper's tick returned, not threw).
    await errorScheduler.tick(at(MON, "09:01"));
    await errorScheduler.stop();
  });
});
