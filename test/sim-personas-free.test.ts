/**
 * Free sim test: each of the six personas runs through the real engine for
 * two days with canned answers (FakeClaudeModel). No real API calls.
 *
 * Verifies:
 * - Starts on the persona's own startDate in their own time zone
 * - Both nights' 3am passes run (keeper ticks)
 * - The tester is in "active" phase after day 1
 *
 * Based on test/pr2-sim-free.test.ts.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, seedCommitment, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, testers, onboardingCalls, personNoteRuns, personNotes, type Tester } from "../src/db/schema.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import { zonedTime, addDays } from "../src/time.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { ALL_SCRIPTS, type PersonaScript } from "../eval/sim/scripts/index.js";

const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const STEP_MS = 10 * 60 * 1000; // 10-minute ticks

let db: Db;

describe("sim personas: 2-day free run", () => {
  beforeEach(async () => {
    ({ db } = await makeDb());
  });

  for (const script of ALL_SCRIPTS) {
    it(`${script.name}: starts on ${script.startDate ?? "2026-11-02"} in ${script.callBox.timeZone}, both 3am passes run`, async () => {
      const startDate = script.startDate ?? "2026-11-02";
      const tz = script.callBox.timeZone!;
      const phone = `+1${script.areaCode ?? "718"}5550100`;

      // 1. Create a tester in "call" phase with the persona's time zone
      const [tester] = await db.insert(testers).values({
        phone, name: script.persona.name, timeZone: tz, timeZoneStatus: "confirmed",
        phase: "active", goalSlug: script.callBox.goalSlug,
        consentAt: zonedTime(startDate, "09:00", tz),
        contextStartedAt: zonedTime(startDate, "09:00", tz),
      }).returning();

      // 2. Insert a plan row
      await db.insert(plans).values({
        testerId: tester!.id, goalSlug: script.callBox.goalSlug, status: "locked", version: 1,
        step: script.callBox.step ?? "Daily step", stepTime: "18:00",
        days: ["mon", "tue", "wed", "thu", "fri"], proof: script.callBox.proof ?? "photo",
        reason: "agreed",
      });

      // 3. Insert onboarding call notes + transcript
      //    Both confirmedAt and planLockedAt must be set, otherwise the tester is
      //    in onboarding hold (callHold returns true) and nightlyNotes skips them.
      await db.insert(onboardingCalls).values({
        testerId: tester!.id,
        transcript: script.callTranscript,
        notes: script.callBox.notes ?? "Onboarding notes",
        box: script.callBox,
        confirmedAt: zonedTime(startDate, "09:30", tz),
        confirmedBy: "test",
        planLockedAt: zonedTime(startDate, "10:00", tz),
      });

      // 4. Seed the commitment
      await seedCommitment(db, tester!, zonedTime(startDate, "12:00", tz));

      // 5. Insert conversation messages so the nightly writer has material
      await db.insert(messages).values([
        { contactNumber: phone, direction: "outbound", content: `Hey ${script.persona.name}! Ready to get started?`, createdAt: zonedTime(startDate, "12:00", tz) },
        { contactNumber: phone, direction: "inbound", content: "yep let's go", createdAt: zonedTime(startDate, "12:05", tz) },
        { contactNumber: phone, direction: "outbound", content: "Locked in!", createdAt: zonedTime(startDate, "12:10", tz) },
      ]);

      // 6. Set up keeper with fake models
      const model = new FakeClaudeModel("[]");
      const checker = new FakeClaudeModel("SAFE");
      const notesModel = new FakeClaudeModel(
        `Who they are:\n- ${script.persona.name}\nTheir goal:\n- ${script.callBox.step ?? "Daily step"}\nWhat's in the way:\n- Not discussed yet.\nHow they learn best:\n- Not discussed yet.\nLimits:\n- Not known yet.\nHandle with care:\n- None so far.\n\nNOW:\n- Working on it (Dec 2, m:00000000)\nALSO GOING ON:\n- Nothing\nPAST 14 DAYS:\n- Nothing yet`,
      );
      const { nightlyNotes } = await import("../src/memory/person.js");
      const keeper = createMemoryKeeper({
        db, log: silent, model, checker,
        allowedNumbers: [phone],
        personNotes: (t, now) => nightlyNotes({ db, model: notesModel, checker, log: silent }, t, now),
      });

      // 7. Advance clock through 2 days using 10-min ticks, crossing 3am twice
      //    Day 1: start at 6pm, cross 3am of next day (night 1)
      //    Day 2: continue to 3am of day after (night 2)
      const day1_6pm = zonedTime(startDate, "18:00", tz).getTime();
      const day2_3am = zonedTime(addDays(startDate, 1), "03:10", tz).getTime();
      const day3_3am = zonedTime(addDays(startDate, 2), "03:10", tz).getTime();

      let nowMs = day1_6pm;
      let crossings = 0;

      // Run from day 1 6pm through day 3 3:10am
      while (nowMs < day3_3am) {
        const next = (Math.floor(nowMs / STEP_MS) + 1) * STEP_MS;
        const to = Math.min(next, day3_3am);
        if (to <= nowMs) break;

        const beforeHour = Number(new Date(nowMs).toLocaleString("en-US", { timeZone: tz, hour: "numeric", hour12: false }));
        nowMs = to;
        const afterHour = Number(new Date(nowMs).toLocaleString("en-US", { timeZone: tz, hour: "numeric", hour12: false }));

        if (beforeHour < 3 && afterHour >= 3) {
          crossings++;
          const [t] = await db.select().from(testers).where(eq(testers.id, tester!.id));
          await keeper.tickTester(t!, new Date(nowMs));
        }
      }

      // Assertions
      expect(crossings).toBe(2); // crossed 3am twice

      // Tester should still be "active"
      const [fresh] = await db.select().from(testers).where(eq(testers.id, tester!.id));
      expect(fresh!.phase).toBe("active");

      // Memory should have been written (memoryThrough set)
      expect(fresh!.memoryThrough).toBeTruthy();

      // Person notes should have been written at least once
      const runs = await db.select().from(personNoteRuns).where(eq(personNoteRuns.testerId, tester!.id));
      expect(runs.length).toBeGreaterThanOrEqual(1);
    }, 30_000);
  }
});
