/**
 * PR2 free sim test: verify the tick math reaches 3am and the nightly pass runs.
 * Uses real pipeline with FakeClaudeModel — no paid API calls.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeDb, seedCommitment, FakeClaudeModel, ME } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, testers, onboardingCalls, personNoteRuns, personNotes, type Tester } from "../src/db/schema.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import { zonedTime, addDays, localDate } from "../src/time.js";
import type { Logger } from "../src/pipeline/inbound.js";

const TZ = "America/New_York";
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

let db: Db;
const STEP_MS = 10 * 60 * 1000;

/** Advance a fake clock through 10-min steps, ticking the keeper at the 3am crossing. */
async function advanceTo3am(
  db: Db, tester: Tester, startMs: number, target3amMs: number,
  keeper: ReturnType<typeof createMemoryKeeper>,
) {
  let nowMs = startMs;
  let crossed = false;
  while (nowMs < target3amMs) {
    const next = (Math.floor(nowMs / STEP_MS) + 1) * STEP_MS;
    const to = Math.min(next, target3amMs);
    if (to <= nowMs) break;

    const beforeHour = Number(new Date(nowMs).toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hour12: false }));
    nowMs = to;
    const afterHour = Number(new Date(nowMs).toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hour12: false }));

    if (beforeHour < 3 && afterHour >= 3) {
      crossed = true;
      await keeper.tick(new Date(nowMs));
    }
  }
  return crossed;
}

describe("PR2 · tick math reaches 3am and runs the nightly pass", () => {
  beforeEach(async () => {
    ({ db } = await makeDb());
  });

  it("the loop crosses 3am and the keeper writes person notes", async () => {
    // Create an active tester with a commitment (simulating post-onboarding state)
    const [tester] = await db.insert(testers).values({
      phone: ME, name: "Emma", timeZone: TZ, timeZoneStatus: "confirmed",
      phase: "active", goalSlug: "exercise",
      consentAt: zonedTime("2026-11-02", "09:00", TZ),
      contextStartedAt: zonedTime("2026-11-02", "09:00", TZ),
    }).returning();
    await db.insert(plans).values({
      testerId: tester!.id, goalSlug: "exercise", status: "locked", version: 1,
      step: "Gym session", stepTime: "18:00", days: ["mon", "wed", "fri"], proof: "photo", reason: "agreed",
    });
    await seedCommitment(db, tester!, zonedTime("2026-11-02", "12:00", TZ));

    // Insert some conversation messages so the nightly writer has material
    await db.insert(messages).values([
      { contactNumber: ME, direction: "outbound", content: "Hey Emma! 3x a week at Blink — that right?", createdAt: zonedTime("2026-11-02", "12:00", TZ) },
      { contactNumber: ME, direction: "inbound", content: "yep that sounds right", createdAt: zonedTime("2026-11-02", "12:05", TZ) },
      { contactNumber: ME, direction: "outbound", content: "Locked in! First session tonight.", createdAt: zonedTime("2026-11-02", "12:10", TZ) },
    ]);

    // The keeper with a fake model
    // The writer's compare step expects JSON: { actions: [] } means nothing to file (the day's texts are just the commitment exchange).
    // The writer's compare step expects JSON text: an empty array means nothing to file.
    const model = new FakeClaudeModel("[]");
    const checker = new FakeClaudeModel("SAFE");
    // Person notes writer: returns a card-shaped response
    const notesModel = new FakeClaudeModel("Who they are:\n- Emma, 24\nTheir goal:\n- Get strong\nWhat's in the way:\n- Evening tiredness\nHow they learn best:\n- Not discussed yet.\nLimits:\n- Not known yet.\nHandle with care:\n- None so far.\n\nNOW:\n- Gym 3x a week (Dec 2, m:00000000)\nALSO GOING ON:\n- New job settling in\nPAST 14 DAYS:\n- Nothing yet");
    const { nightlyNotes } = await import("../src/memory/person.js");
    const keeper = createMemoryKeeper({
      db, log: silent, model, checker,
      allowedNumbers: [ME],
      personNotes: (t, now) => nightlyNotes({ db, model: notesModel, checker, log: silent }, t, now),
    });

    // Start at 6pm on Nov 2, advance to 3:10am on Nov 3
    const startMs = zonedTime("2026-11-02", "18:00", TZ).getTime();
    const target3am = zonedTime("2026-11-03", "03:10", TZ).getTime();

    // Simulate the event loop, calling tickTester when we cross 3am
    let nowMs = startMs;
    let crossed = false;
    while (nowMs < target3am) {
      const next = (Math.floor(nowMs / STEP_MS) + 1) * STEP_MS;
      const to = Math.min(next, target3am);
      if (to <= nowMs) break;
      const beforeHour = Number(new Date(nowMs).toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hour12: false }));
      nowMs = to;
      const afterHour = Number(new Date(nowMs).toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hour12: false }));
      if (beforeHour < 3 && afterHour >= 3) {
        crossed = true;
        const [t] = await db.select().from(testers).where(eq(testers.id, tester!.id));
        await keeper.tickTester(t!, new Date(nowMs));
      }
    }
    expect(crossed).toBe(true); // the loop must cross 3am

    // The keeper should have set memoryThrough
    const [fresh] = await db.select().from(testers).where(eq(testers.id, tester!.id));
    expect(fresh!.memoryThrough).toBeTruthy();

    // A person_note_runs row should exist for today's date
    const runs = await db.select().from(personNoteRuns).where(eq(personNoteRuns.testerId, tester!.id));
    expect(runs.length).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
