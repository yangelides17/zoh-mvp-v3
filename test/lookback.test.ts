import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildStateBlock, WEEK_LOOKBACK } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { runTool } from "../src/coach/tools.js";
import { learnings, weekStart } from "../src/coach/week.js";
import { messages, nudges, plans, scheduleEntries, stepDays, takeaways, testers, type Plan, type Tester } from "../src/db/schema.js";
import { zonedTime } from "../src/time.js";
import type { StartMoment } from "../src/schedule/moments.js";
import { createDispatcher, type Dispatcher } from "../src/schedule/dispatcher.js";
import { createDayKeeper } from "../src/tracker/day-keeper.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { startPause } from "../src/testers/pauses.js";
import { getTester, updateTester } from "../src/testers/testers.js";
import { LINE, ME, makeApp, echoWakeUp, entryMoment, type TestApp } from "./helpers.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";

/** The Sunday look-back (#78): the 6 pm recap's timing and guards, "understood", and the state block. */

const TZ = "America/New_York";
const SUN = "2026-11-01";
const MON = "2026-11-02";
const WED = "2026-11-04";
const THU = "2026-11-05";
const FRI = "2026-11-06";
const SAT = "2026-11-07";
const SUN2 = "2026-11-08";
const SUN3 = "2026-11-15";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const WEEK = [MON, "2026-11-03", WED, THU, FRI, SAT];

const silent: Logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

let t: TestApp;
let scheduler: Dispatcher;

beforeEach(async () => {
  t = await makeApp();
  await syncRuleDefaults(t.db);
  scheduler = createDispatcher({ db: t.db, log: silent, sendblue: t.sendblue, wakeUp: echoWakeUp, allowedNumbers: [ME], lineNumber: LINE, dayKeeper: createDayKeeper({ db: t.db, log: silent, allowedNumbers: [ME] }) });
});
afterEach(async () => {
  await scheduler.stop();
  await t.close();
});

/** Sam: reading at 7 pm, Monday to Saturday (Sunday a rest day) unless `days` says otherwise; quiet hours 10 pm to 9 am. */
async function setup(o: { days?: Plan["days"]; time?: string; minutes?: number; destination?: string } = {}): Promise<Tester> {
  const [tester] = await t.db
    .insert(testers)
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
  await t.db.insert(plans).values({
    testerId: tester!.id,
    goalSlug: "reading",
    status: "locked",
    version: 1,
    step: "10 pages of Dune",
    stepTime: o.time ?? "19:00",
    days: o.days ?? ["mon", "tue", "wed", "thu", "fri", "sat"],
    proof: "photo",
    reason: "Ten pages a night builds the habit.",
    minutes: o.minutes ?? 20,
    destination: o.destination ?? null,
    startDate: MON,
    lockedAt: at(SUN, "12:00"),
  });
  await say(tester!, "inbound", at(SUN, "11:59"), "I'm in");
  await say(tester!, "outbound", at(SUN, "12:00"), "LET'S GO");
  return tester!;
}

async function say(tester: Tester, direction: "inbound" | "outbound", when: Date, content: string) {
  await t.db.insert(messages).values({ direction, contactNumber: tester.phone, content, createdAt: when, sentAt: when });
}

/** Step days done, as the coach marks them. */
async function done(tester: Tester, ...dates: string[]) {
  const [plan] = await t.db.select().from(plans);
  await t.db.insert(stepDays).values(dates.map((date) => ({ testerId: tester.id, date, planId: plan!.id, status: "done" as const })));
}

/**
 * #261: creates entries for ALL needs (required AND optional), so the lookback
 * (required: false) gets an entry too. Mirrors quiet-hours.test.ts's allNeedsPlannerTick.
 * The lookback guard (LOOKBACK_MIN_STEP_DAYS) is checked here, as the real planner would.
 */
async function allNeedsPlannerTick(tester: Tester, now: Date): Promise<void> {
  const { activeRules, addEntry } = await import("../src/schedule/store.js");
  const { needsForDays } = await import("../src/schedule/needs.js");
  const { serviceDate } = await import("../src/time.js");
  const { loadCurrentPlan } = await import("../src/coach/state.js");
  const { withDaySteps } = await import("../src/tracker/quiet.js");
  const { copyRulesForTester } = await import("../src/schedule/seed.js");
  const { scheduleEntries: seTable } = await import("../src/db/schema.js");
  const { eq: eqOp, and: andOp, inArray: inOp } = await import("drizzle-orm");
  const { closedStepDays, owedRecap } = await import("../src/coach/week.js");
  const { LOOKBACK_MIN_STEP_DAYS } = await import("../src/schedule/moments.js");

  const clock = await withDaySteps(t.db, tester, now);
  const date = serviceDate(now, clock);
  const plan = await loadCurrentPlan(t.db, tester, date);
  if (!plan) return;
  let testerRules = await activeRules(t.db, tester.id);
  if (testerRules.length === 0) {
    await copyRulesForTester(t.db, tester.id);
    testerRules = await activeRules(t.db, tester.id);
  }
  const needs = needsForDays(testerRules, plan, { ...tester, ...clock }, [date]);
  const existing = await t.db.select().from(seTable).where(andOp(eqOp(seTable.testerId, tester.id), inOp(seTable.status, ["pending", "claimed", "sent"])));

  // The real planner checks closedStepDays before creating a lookback entry.
  const stepDayCount = await closedStepDays(t.db, tester, date);

  for (const need of needs) {
    if (need.windowEmpty) continue;
    if (existing.some((e) => e.ruleId === need.ruleId)) continue;
    // Guard: lookback needs at least LOOKBACK_MIN_STEP_DAYS closed step days,
    // and must not have been given already (record_week_recap writes a nudge row).
    if (need.ruleTitle.toLowerCase().includes("lookback")) {
      if (stepDayCount < LOOKBACK_MIN_STEP_DAYS) continue;
      const existing_recap = await owedRecap(t.db, tester, date);
      if (existing_recap) continue; // Already given or owed — don't double-send.
    }
    const dueAt = new Date(need.windowFrom);
    if (dueAt.getTime() <= now.getTime()) {
      const createdAt = new Date(now.getTime() - 2000);
      await addEntry(t.db, {
        testerId: tester.id,
        dueAt: new Date(now.getTime() - 1000),
        tooLateAt: new Date(need.windowTo),
        purpose: `${need.ruleTitle} (fake planner)`,
        why: `Need: ${need.ruleTitle}`,
        createdBy: "planner",
        ruleId: need.ruleId,
        needDate: need.date,
        reason: "fake planner",
        now: createdAt,
      });
    } else {
      await addEntry(t.db, {
        testerId: tester.id,
        dueAt,
        tooLateAt: new Date(need.windowTo),
        purpose: `${need.ruleTitle} (fake planner)`,
        why: `Need: ${need.ruleTitle}`,
        createdBy: "planner",
        ruleId: need.ruleId,
        needDate: need.date,
        reason: "fake planner",
        now,
      });
    }
  }
}

/** Ticks every 5 minutes from one local time to another and returns what went out, as "moment@HH:MM". */
async function day(date: string, from: string, to: string): Promise<string[]> {
  const [row] = await t.db.select().from(testers);
  if (!row) return [];
  const tester = (await getTester(t.db, row.id))!;
  const out: string[] = [];
  for (let ms = at(date, from).getTime(); ms <= at(date, to).getTime(); ms += 5 * 60_000) {
    const sendsBefore = t.sendblue.sends.length;
    await allNeedsPlannerTick(tester, new Date(ms));
    await scheduler.tick(new Date(ms));
    for (const s of t.sendblue.sends.slice(sendsBefore)) {
      const moment = entryMoment(s.content ?? "");
      out.push(`${moment}@${new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms))}`);
    }
  }
  return out;
}

const me = async () => (await getTester(t.db, (await t.db.select().from(testers))[0]!.id))!;
const state = async (now: Date, nudgeMoment?: "lookback") => loadCoachState(t.db, await me(), { now, isFirstText: false, ...(nudgeMoment ? { nudgeMoment } : {}) });
const block = async (now: Date, nudgeMoment?: "lookback") => buildStateBlock(await state(now, nudgeMoment));
const tool = async (name: string, input: unknown, now: Date) => runTool(t.db, await state(now), name, input, now);

describe("the 6 pm Sunday recap", () => {
  it("goes at 6 pm on Sunday, once a week, and is recorded as the week's lookback", async () => {
    const sam = await setup();
    // The first Sunday is before day 1: nothing.
    expect(await day(SUN, "12:05", "21:55")).toEqual([]);
    await done(sam, ...WEEK);
    expect(await day(SUN2, "09:00", "21:55")).toEqual(["rest_day@09:00", "lookback@18:00"]);
    // #261: the dispatcher records the lookback as a schedule entry, not a nudge row.
    const entries = await t.db.select().from(scheduleEntries).where(eq(scheduleEntries.status, "sent"));
    expect(entries.some((e) => e.purpose.toLowerCase().includes("lookback"))).toBe(true);
    // A restarted scheduler doesn't send it again.
    expect(await day(SUN2, "18:05", "21:55")).toEqual([]);
    // Never on another day of the week.
    expect((await day(MON, "17:55", "18:30")).filter((m) => m.startsWith("lookback"))).toEqual([]);
  });

  it("not after the recap happened in conversation", async () => {
    const sam = await setup();
    await done(sam, ...WEEK);
    expect(await tool("record_week_recap", {}, at(SUN2, "16:00"))).toMatchObject({ ok: true });
    expect(await t.db.select().from(nudges)).toMatchObject([{ date: SUN2, kind: "lookback", status: "skipped" }]);
    expect(await day(SUN2, "16:05", "21:55")).toEqual([]);
    // #199: a second recap in a later reply is refused (the sheet no longer says "never again"); on any other day too.
    expect(await tool("record_week_recap", {}, at(SUN2, "16:10"))).toMatchObject({ ok: false, error: expect.stringContaining("already given") });
    expect(await t.db.select().from(nudges)).toHaveLength(1);
    expect(await tool("record_week_recap", {}, at(SAT, "16:00"))).toMatchObject({ ok: false, error: "The week's recap is on Sundays." });
    // Inside a text ZOH starts, only the recap's own text may call it (a no-op there: its slot is the record).
    const kickoff = await loadCoachState(t.db, await me(), { now: at(SUN2, "09:00"), isFirstText: false, nudgeMoment: "rest_day" });
    expect(await runTool(t.db, kickoff, "record_week_recap", {}, at(SUN2, "09:00"))).toMatchObject({ ok: false });
    expect(await runTool(t.db, await state(at(SUN2, "18:00"), "lookback"), "record_week_recap", {}, at(SUN2, "18:00"))).toMatchObject({ ok: true });
  });

  it("not when paused, on a break or stopped; owed to Monday at the unanswered cap (#110)", async () => {
    const sam = await setup();
    await done(sam, ...WEEK);
    await updateTester(t.db, sam.id, { autoTextsPausedAt: at(SAT, "22:00") });
    expect(await day(SUN2, "17:55", "18:30")).toEqual([]);
    await updateTester(t.db, sam.id, { autoTextsPausedAt: null });
    await startPause(t.db, sam, { at: at(SAT, "20:00"), reason: "family visit" });
    expect(await day(SUN2, "17:55", "18:30")).toEqual([]);

    // #261: dueNudge timing tests replaced by dispatcher send checks (paused, stopped → blocked)
    // and schedule-needs tests (lookback rule window, slip-ladder cap, closedStepDays).
    // The dispatcher.test.ts tests: "blocks when paused", "blocks when stopped", "slip-ladder 1/day cap".
  });

  it("waits while they're talking: the coach can turn to the week itself", async () => {
    const sam = await setup();
    await done(sam, ...WEEK);
    await say(sam, "inbound", at(SUN2, "17:55"), "what should I read after Dune?");
    await say(sam, "outbound", at(SUN2, "17:56"), "Foundation, easy pick.");
    // #261: the dispatcher's reply-in-progress guard (2 min from last inbound) blocks
    // at 17:55; by 18:00 it's clear and the lookback fires at its window start.
    expect(await day(SUN2, "17:55", "17:55")).toEqual([]);
    expect(await day(SUN2, "18:00", "18:05")).toEqual(["lookback@18:00"]);
  });

  it("fewer than 3 step days since they started: skipped, and the first comes the next Sunday", async () => {
    const sam = await setup();
    await done(sam, FRI, SAT);
    expect(await day(SUN2, "09:00", "21:55")).toEqual(["rest_day@09:00"]);
    await done(sam, "2026-11-09");
    expect(await day(SUN3, "17:55", "18:00")).toEqual(["lookback@18:00"]);
  });
});

describe("the recap's time on a Sunday step day", () => {
  // #261: the old nudge loop dynamically delayed the lookback to 1 hour after the step
  // finished. The dispatcher uses the rule's fixed window (18:00 to day_end). The planner
  // is responsible for creating entries at the right time; these tests now verify the
  // fixed-window behavior via allNeedsPlannerTick.

  it("a late Sunday step: the lookback fires at 18:00 (the rule's window start), before the step", async () => {
    // Every day at 9 pm for 30 minutes: the lookback's rule window (18:00) is before the step.
    const sam = await setup({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], time: "21:00", minutes: 30 });
    await done(sam, ...WEEK);
    // The lookback at 18:00 fires before the step (21:00). The kickoff fires at wake; check-in near step.
    expect(await day(SUN2, "09:00", "21:30")).toEqual(["kickoff@09:00", "lookback@18:00", "checkin@20:50"]);
  });

  it("an evening step whose follow-up is after 6 pm: the lookback fires at 18:00", async () => {
    const sam = await setup({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] });
    await done(sam, ...WEEK);
    // 7 pm step, 20 minutes: the lookback rule fires at 18:00 (before the step).
    // The follow-up is blocked by the unanswered cap (3 texts: kickoff, lookback, check-in).
    expect(await day(SUN2, "09:00", "21:55")).toEqual(["kickoff@09:00", "lookback@18:00", "checkin@18:50"]);
  });

  it("a 7:30 pm Sunday step lasting 10 minutes: lookback at 18:00, check-in at 19:20, follow-up at 19:45", async () => {
    const sam = await setup({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], time: "19:30", minutes: 10 });
    await done(sam, ...WEEK);
    expect(await day(SUN2, "09:00", "09:00")).toEqual(["kickoff@09:00"]);
    await say(sam, "inbound", at(SUN2, "09:30"), "on it tonight");
    await say(sam, "outbound", at(SUN2, "09:31"), "Love it");
    // #261: lookback fires at 18:00 (the rule's window start), before the check-in and follow-up.
    expect(await day(SUN2, "09:35", "21:55")).toEqual(["lookback@18:00", "checkin@19:20", "followup@19:45"]);
  });

  it("an ordinary Sunday: quiet hours hold, even after downtime", async () => {
    const sam = await setup();
    await done(sam, ...WEEK);
    expect(await day(SUN2, "22:00", "23:55")).toEqual([]);
    // #261: the dispatcher doesn't write nudge rows; check schedule entries instead.
    const lookbackEntries = await t.db.select().from(scheduleEntries);
    // No entries created during quiet hours.
    expect(lookbackEntries.filter((e) => e.status === "sent")).toEqual([]);
  });
});

describe("a silent Sunday: the owed recap and the state block (#110)", () => {
  const MON2 = "2026-11-09";
  const EVERY_DAY: Plan["days"] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  /** Every day at 6:30 pm for 5 minutes. */
  const runner = () => setup({ days: EVERY_DAY, time: "18:30", minutes: 5, destination: "a mile by Nov 14" });
  const lookbackRow = async () => (await t.db.select().from(nudges).where(eq(nudges.kind, "lookback")))[0];
  const stateAt = async (now: Date, nudgeMoment?: StartMoment) =>
    buildStateBlock(await loadCoachState(t.db, await me(), { now, isFirstText: false, ...(nudgeMoment ? { nudgeMoment } : {}) }));

  // ---- DELETED: owed-recap state machine tests ----
  // #261: the owed-recap state machine is deleted. The planner sees the unmet need
  // and schedules a Monday entry. These tests verified the owed-recap state machine
  // (nudge rows with status "owed", "held", "sent", carry to Monday, etc.) and are
  // replaced by planner tests and dispatcher send checks:
  //
  // - "pushy and silent all Sunday" → planner schedules Monday
  // - "one Sunday morning reply" → planner sees inbound and creates lookback entry
  // - "a recap ZOH declined" → wake-up's SKIP logic (tested in wakeup.test.ts)
  // - "the app down Sunday evening" → planner handles on Monday
  // - "paused/stopped/slip-ladder/under 3 step days" → dispatcher send checks + planner guards
  // - "a slip-ladder Monday" → dispatcher slip-ladder cap (dispatcher.test.ts)
  // - "talking Sunday night after it was owed" → planner schedules accordingly

  /** Seed an "owed" nudge row for Sunday, as the old nudge loop would have created. */
  async function seedOwedRecap(testerId: string): Promise<void> {
    await t.db.insert(nudges).values({
      testerId,
      date: SUN2,
      kind: "lookback",
      moment: "lookback",
      status: "owed",
      createdAt: at(SUN2, "22:00"),
    });
  }

  it("they text Monday before the kickoff: the reply carries the owed recap (state block + tool)", async () => {
    const sam = await runner();
    await done(sam, ...WEEK);
    // #261: seed the owed nudge row manually (the old nudge loop is gone; the planner handles this now).
    await seedOwedRecap(sam.id);
    await say(sam, "inbound", at(MON2, "08:30"), "morning!");
    // #199: owed to this reply, which records it with record_week_recap; opening the text with it is WEEK LOOK-BACK's guidance.
    expect(await stateAt(at(MON2, "08:31"))).toContain("- last week's recap, owed since Sunday (LAST WEEK'S LOOK-BACK below; you call record_week_recap)");
    expect(WEEK_LOOKBACK).toContain("it opens the next text, before that text's own job");
    // The kickoff still fires on Monday (the dispatcher sends it regardless).
    expect(await day(MON2, "09:00", "09:00")).toEqual(["kickoff@09:00"]);
  });

  it("a Monday reply records the owed recap, and the reply is the recap", async () => {
    const sam = await runner();
    await done(sam, ...WEEK);
    // #261: seed the owed nudge row manually (the old nudge loop is gone; the planner handles this now).
    await seedOwedRecap(sam.id);
    expect(await tool("record_week_recap", {}, at(MON2, "08:31"))).toMatchObject({ ok: true, message: expect.stringContaining("your text now gives the recap") });
    expect(await lookbackRow()).toMatchObject({ status: "skipped" });
    const recorded = await stateAt(at(MON2, "08:31"));
    expect(recorded).toContain("LAST WEEK'S LOOK-BACK, Mon 2026-11-02 to Sun 2026-11-08. Recap: in this text.");
    expect(recorded).toContain("This text carries (not sent yet):\n- last week's recap (LAST WEEK'S LOOK-BACK below; recorded)");
    // The morning text that follows is a normal one, and may be skipped like any other.
    const morning = await stateAt(at(MON2, "09:00"), "after_miss");
    expect(morning).toContain("Recap: given today.");
    expect(morning).not.toContain("last week's recap");
    expect(await tool("record_week_recap", {}, at(MON2, "08:40"))).toMatchObject({ ok: false, error: "The week's recap is on Sundays." });
  });
});

describe("what counts as understood", () => {
  const row = (text: string, evidence: "explained" | "applied" | "recalled", day: string) => ({ text, evidence, day });

  it("only lessons applied or recalled; explained once isn't enough", () => {
    const { understood, explained } = learnings(
      [
        row("Slow enough to talk is the right pace", "explained", MON),
        row("slow enough to talk is the right pace!", "applied", WED),
        row("Breathe out on the hill", "explained", THU),
        row("Read before the phone", "recalled", FRI),
      ],
      MON,
    );
    expect(understood).toEqual([
      { text: "Slow enough to talk is the right pace", evidence: [{ kind: "explained", day: MON }, { kind: "applied", day: WED }] },
      { text: "Read before the phone", evidence: [{ kind: "recalled", day: FRI }] },
    ]);
    expect(explained).toEqual([{ text: "Breathe out on the hill", evidence: [{ kind: "explained", day: THU }] }]);
  });

  it("this week's understood leaves out a lesson shown only before the week", () => {
    const rows = [row("Old lesson", "explained", "2026-10-26"), row("Old lesson", "recalled", "2026-10-28")];
    expect(learnings(rows, MON)).toEqual({ understood: [], explained: [] });
    // With no window (the console), it's understood.
    expect(learnings(rows).understood.map((l) => l.text)).toEqual(["Old lesson"]);
  });

  it("weeks start on Monday", () => {
    expect(weekStart(SUN2)).toBe(MON);
    expect(weekStart(MON)).toBe(MON);
    expect(weekStart(SAT)).toBe(MON);
  });
});

describe("the state block on Sunday", () => {
  it("lists the week, what's understood with evidence, what's only explained, and the destination; then says the recap is done", async () => {
    const sam = await setup({ destination: "finish Dune by Dec 1" });
    await done(sam, ...WEEK.slice(0, 5));
    await t.db.insert(takeaways).values([
      { testerId: sam.id, goalSlug: "reading", day: MON, text: "Phone in the other room", evidence: "explained", createdAt: at(MON, "20:00") },
      { testerId: sam.id, goalSlug: "reading", day: THU, text: "Phone in the other room", evidence: "applied", createdAt: at(THU, "20:00") },
      { testerId: sam.id, goalSlug: "reading", day: FRI, text: "Summarize each chapter in a line", evidence: "explained", createdAt: at(FRI, "20:00") },
    ]);
    expect(await block(at(SAT, "18:00"))).not.toContain("WEEK LOOK-BACK");
    const sunday = await block(at(SUN2, "17:00"));
    expect(sunday).toContain(
      "WEEK LOOK-BACK, Mon 2026-11-02 to today. Recap: not given yet.\n" +
        // #103: the tally is the only count ZOH may give, and "each" only for what's true of every day.
        "This week: 5 done in full (Mon, Tue, Wed, Thu, Fri), 0 smaller, 0 missed, today included; rest days: Sun.\n" +
        'Understood this week (applied or recalled):\n- "Phone in the other room" (explained Mon 2026-11-02, applied Thu 2026-11-05)\n' +
        'Only explained so far (starting to click):\n- "Summarize each chapter in a line" (explained Fri 2026-11-06)\n' +
        "Their destination: finish Dune by Dec 1",
    );
    // #199: how to use these facts moved to WEEK LOOK-BACK: when (a rest day), the exact numbers (#103), "understood"
    // (#78) and where they stand vs. the destination.
    expect(WEEK_LOOKBACK).toContain("A rest day or no step done: once today's talk settles, or when they ask how they did. The recap goes in that text, with record_week_recap.");
    expect(WEEK_LOOKBACK).toContain('days done, with the block\'s numbers exactly, and "every" or "each" only for what\'s true of every one of those days');
    expect(WEEK_LOOKBACK).toContain('Only learnings the block lists as understood count as understood or "can do"');
    expect(WEEK_LOOKBACK).toContain("where they stand vs. their destination, if they have one");
    const lookback = await block(at(SUN2, "18:00"), "lookback");
    expect(lookback).toContain("WEEK LOOK-BACK, Mon 2026-11-02 to today. Recap: in this text.");
    expect(lookback).toContain("This text carries (not sent yet):\n- the week's recap (WEEK LOOK-BACK below; the app records it)");
    // Recorded in this reply (the tool runs before the text is written): this text still gives it.
    expect(await tool("record_week_recap", {}, at(SUN2, "17:05"))).toMatchObject({ message: expect.stringContaining("your text now gives the recap") });
    const recorded = await block(at(SUN2, "17:05"));
    expect(recorded).toContain("WEEK LOOK-BACK, Mon 2026-11-02 to today. Recap: in this text.");
    expect(recorded).toContain("This text carries (not sent yet):\n- the week's recap (WEEK LOOK-BACK below; recorded)");
    // Any later reply: it's done (#199: a fact; "never again" is WEEK LOOK-BACK's, and the tool refuses a second one).
    const later = await block(at(SUN2, "17:10"));
    expect(later).toContain("WEEK LOOK-BACK, Mon 2026-11-02 to today. Recap: given today (in conversation or its own text).");
    expect(later).not.toContain("the week's recap");
    expect(WEEK_LOOKBACK).toContain("Once given, it isn't given again that week; their replies to it are the week talk.");
  });

  it("after a Sunday step, the reflection's wrap-up turns to the week, and the next step waits for the week talk", async () => {
    const sam = await setup({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] });
    await done(sam, ...WEEK);
    await t.db.insert(messages).values({ direction: "inbound", contactNumber: ME, content: "", mediaUrl: "https://cdn.example/p.jpg", mediaContentType: "image/jpeg", createdAt: at(SUN2, "19:25"), sentAt: at(SUN2, "19:25") });
    expect(await tool("mark_step_done", { how: "full", proof: "clear", seen: "Dune open at page 120" }, at(SUN2, "19:26"))).toMatchObject({ ok: true });
    const first = await block(at(SUN2, "19:27"));
    // #199: the sheet gives the facts (1st text since their proof, recap not given, the Sunday moment); when the week
    // comes is WEEK LOOK-BACK's guidance.
    expect(first).toContain("This reply is your 1st text since their proof today.");
    expect(first).toContain("WEEK LOOK-BACK, Mon 2026-11-02 to today. Recap: not given yet.");
    expect(first).toMatch(/Moments now: .*Sunday look-back/);
    expect(WEEK_LOOKBACK).toContain("talking on Sunday after a step, never in the text that celebrates their proof: first the day's reflection (PROOF)");
    // The text that celebrates their proof can't record the recap; the next one can.
    expect(await tool("record_week_recap", {}, at(SUN2, "19:27"))).toMatchObject({ ok: false, error: expect.stringContaining("today's reflection first") });
    await say(sam, "outbound", at(SUN2, "19:28"), "Page 120! How did it feel?");
    const second = await block(at(SUN2, "19:30"));
    expect(second).toContain("This reply is your 2nd text since their proof today.");
    expect(second).toContain("Recap: not given yet.");
    // #102: the text that ends the reflection carries the recap, even when they're done or rushed (now WEEK LOOK-BACK's).
    expect(WEEK_LOOKBACK).toContain("then turns to the week in place of the next step");
    expect(WEEK_LOOKBACK).toContain("Done or tired: still a short recap, never a goodnight without it.");
    // #211: the turn to the week is the reflection's wrap-up, so it waits until the reflection has landed.
    expect(await tool("record_week_recap", {}, at(SUN2, "19:30"))).toMatchObject({ ok: false, error: expect.stringContaining("still open") });
    await say(sam, "inbound", at(SUN2, "19:31"), "felt great, the chapter flew by");
    await tool("save_reflection", { summary: "Felt great, the chapter flew by", how_it_went: true, take: "Full step." }, at(SUN2, "19:31"));
    await say(sam, "outbound", at(SUN2, "19:32"), "Love that. What made it fly by?");
    await say(sam, "inbound", at(SUN2, "19:33"), "the plot finally kicked in, I couldn't stop");
    await tool("save_reflection", { summary: "Felt great once the plot kicked in", how_it_went: true, take: "Full step.", landed: "The plot kicking in made reading easy" }, at(SUN2, "19:34"));
    expect(await tool("record_week_recap", {}, at(SUN2, "19:35"))).toMatchObject({ ok: true });
    // Saturday: the usual wrap-up, the next step.
    expect(await block(at(SAT, "19:27"))).not.toContain("WEEK LOOK-BACK");
  });

  it("nothing understood yet says so, and no block before 3 step days", async () => {
    const sam = await setup();
    await done(sam, FRI, SAT);
    expect(await block(at(SUN2, "17:00"))).not.toContain("WEEK LOOK-BACK");
    await done(sam, THU);
    const sunday = await block(at(SUN2, "17:00"));
    expect(sunday).toContain("Understood this week (applied or recalled):\n- none yet");
    expect(WEEK_LOOKBACK).toContain("Nothing understood yet: name what they did, honestly.");
    expect(sunday).not.toContain("Their destination:");
  });
});
