/**
 * #445: the texts a person's rules call for, end to end: the dispatcher finds a need with nothing planned, the real
 * planning pass is shown the rules resolved against the steps' expected times and plans each text from its rule, and
 * the dispatcher sends them. Texts are counted as sent, not as calls.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { consoleMessages, messages, plans, scheduleEntries, testerGoals, testers, goals, type Tester } from "../src/db/schema.js";
import { entryRef, ensureRequiredPages, createPage } from "../src/memory/store.js";
import { migrateTester } from "../src/migration/migrate.js";
import { runPlanningPass } from "../src/planning/pass.js";
import { ruleNeeds } from "../src/planning/rule-needs.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, echoWakeUp, makeDb, noopDayKeeper, seedCommitment, seedStep, seedWeekStep, type Committed } from "./helpers.js";

const TZ = "America/New_York";
/** A Tuesday. */
const DAY = "2026-12-15";
const at = (hhmm: string, date = DAY) => zonedTime(date, hhmm, TZ);
/** Planning runs the required-rule check started (the silence check starts its own, for a commitment with no text ahead). */
let ruleRuns = 0;
const log = { info(_ctx: unknown, msg?: string) { if (msg === "Required rule has no text planned; running planner") ruleRuns++; }, warn() {}, error() {}, debug() {} } as unknown as Logger;

let db: Db;
let tester: Tester;
let committed: Committed;

async function newTester(phone: string): Promise<Tester> {
  const [row] = await db.insert(testers).values({
    phone, name: "Dana", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed",
    consentAt: at("12:00", "2026-12-01"), contextStartedAt: at("12:00", "2026-12-01"),
  }).returning();
  return row!;
}

beforeEach(async () => {
  ruleRuns = 0;
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await newTester("+19085550100");
  await copyRulesForTester(db, tester.id);
  committed = await seedCommitment(db, tester, at("12:00", "2026-12-14"));
});

const fresh = async (t = tester) => (await db.select().from(testers).where(eq(testers.id, t.id)))[0]!;

/** A day of dispatcher ticks, with the real planning pass behind it, written by `model`. Returns the texts sent. */
async function day(times: string[], model: FakeClaudeModel, o: { theyReplyAt?: string } = {}): Promise<{ sent: string[]; passes: number }> {
  const sent: string[] = [];
  let passes = 0;
  const sendblue = { sendMessage: async (m: { content: string }) => (sent.push(m.content), { messageHandle: `h-${sent.length}`, status: "QUEUED", raw: {} }) } as unknown as SendblueClient;
  for (const t of times) {
    if (o.theyReplyAt && t > o.theyReplyAt && !(await db.select().from(messages).where(and(eq(messages.content, "on it"), eq(messages.contactNumber, tester.phone)))).length) {
      await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "on it", createdAt: at(o.theyReplyAt), sentAt: at(o.theyReplyAt) });
    }
    const d = createDispatcher({
      db, log, sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => at(t), wakeUp: echoWakeUp,
      runPlanner: async (who, now, trigger = "review") => {
        passes++;
        return (await runPlanningPass({ db, model, checker: new FakeClaudeModel("SAFE"), log, trigger }, who, now)).outcome;
      },
    });
    await d.tickTester(await fresh(), at(t));
    await d.waitForPlanner();
  }
  return { sent, passes };
}

const wakeup = (rule: string, hhmm: string, step?: string) => ({
  name: "add_wakeup",
  input: { due_at: `${DAY}T${hhmm}`, purpose: rule, why: "their rule", rule_id: rule, need_date: DAY, reason: "their rule calls for it", ...(step ? { step_id: step } : {}) },
});

describe("two steps on one day", () => {
  it("bring one kickoff, anchored to the earlier step, and a check-in and a follow-up for each", async () => {
    const noon = await seedStep(db, tester, committed, DAY, ["12:00"], "Read chapter 1");
    const evening = await seedStep(db, tester, committed, DAY, ["18:00"], "Read chapter 2");

    // What their rules call for, resolved against the two steps' times.
    const needs = (await ruleNeeds(db, tester, [DAY], at("09:05"))).map((n) => [n.ruleTitle, n.aroundStep, n.status]);
    expect(needs).toEqual([
      ["kickoff", "12:00", "open"],
      ["checkin", "12:00", "open"], ["checkin", "18:00", "open"],
      ["followup", "12:00", "open"], ["followup", "18:00", "open"],
    ]);

    const model = new FakeClaudeModel().script(
      { tools: [
        wakeup("kickoff", "09:30"),
        wakeup("checkin", "11:50", entryRef(noon.id)), wakeup("followup", "13:10", entryRef(noon.id)),
        wakeup("checkin", "17:50", entryRef(evening.id)), wakeup("followup", "19:10", entryRef(evening.id)),
        { name: "write_brief", input: { brief: "Two reading steps today.", refs: {} } },
      ] },
      "Planned.",
    );
    // 9:05: the kickoff is required and nothing is planned, so the dispatcher runs the planning pass once.
    const { sent } = await day(["09:05", "09:35", "11:55", "13:15", "17:55", "19:15"], model, { theyReplyAt: "14:00" });
    expect(ruleRuns).toBe(1);
    // The pass was shown each text with its window, before it planned anything.
    const portrait = model.requests[0]!.system.map((b) => b.text).join("\n");
    expect(portrait).toContain("## Texts their rules call for (not planned yet)");
    expect(portrait).toMatch(/- kickoff \[rule_id [0-9a-f-]{36}, need_date 2026-12-15\] Tue 2026-12-15, required: due 09:00–11:00, around the 12:00 step\./);
    expect(portrait).toMatch(/- checkin \[[^\]]*\] Tue 2026-12-15, optional: due 17:50–18:00, around the 18:00 step\./);

    expect(sent).toEqual(["Yo, kickoff", "Yo, checkin", "Yo, followup", "Yo, checkin", "Yo, followup"]);
    expect((await ruleNeeds(db, tester, [DAY], at("21:00"))).every((n) => n.status === "met")).toBe(true);
    expect((await db.select().from(consoleMessages).where(eq(consoleMessages.topic, "need_unmet"))).filter((a) => a.body?.includes("text for"))).toEqual([]);
  });

  it("a text planned outside its rule's time, or from a rule they turned off, is refused back to the pass", async () => {
    await seedStep(db, tester, committed, DAY, ["18:00"]);
    const model = new FakeClaudeModel().script(
      { tools: [wakeup("kickoff", "17:30"), wakeup("rest_day", "09:30")] },
      { tools: [wakeup("kickoff", "09:30")] },
      "Planned.",
    );
    const { sent } = await day(["09:05", "09:35"], model);
    const results = JSON.stringify(model.requests[1]!.messages.at(-1));
    expect(results).toContain("is outside that rule's time on 2026-12-15");
    expect(results).toContain('their rules call for no \\"rest_day\\" text on 2026-12-15');
    expect(sent).toEqual(["Yo, kickoff"]);
  });
});

describe("a week-period step", () => {
  it("makes every day of its period a step day — no rest-day text; kickoff is optional inside a weekly period (DEC-35)", async () => {
    // Week step starting Monday Dec 14 covers Mon–Sun. Tuesday (DAY = Dec 15) is inside it.
    await seedWeekStep(db, tester, committed, "2026-12-14", [], "Run 3 times this week");

    // Tuesday is inside the weekly period — no rest-day text. Kickoff fires but is optional.
    const needs = await ruleNeeds(db, tester, [DAY], at("09:05"));
    const titles = needs.map((n) => n.ruleTitle);
    expect(titles).toContain("kickoff");
    expect(titles).not.toContain("rest_day");

    // #465 F16 (DEC-35): inside a weekly period, the kickoff is optional, not required.
    const kickoff = needs.find((n) => n.ruleTitle === "kickoff")!;
    expect(kickoff.required).toBe(false);
    expect(kickoff.aroundStep).toBeUndefined();

    // Sunday Dec 20 is also inside the week: still not a rest day, kickoff optional.
    const sunday = await ruleNeeds(db, tester, ["2026-12-20"], at("09:05"));
    expect(sunday.map((n) => n.ruleTitle)).toContain("kickoff");
    expect(sunday.map((n) => n.ruleTitle)).not.toContain("rest_day");
  });
});

describe("a step with no expected time (a rhythm that names no clock time)", () => {
  it("still brings the kickoff, never a rest-day text, and the required check runs the pass for it", async () => {
    await seedStep(db, tester, committed, DAY, [], "Read 10 pages");
    expect((await ruleNeeds(db, tester, [DAY], at("09:05"))).map((n) => [n.ruleTitle, n.required, n.aroundStep, n.status])).toEqual([["kickoff", true, undefined, "open"]]);

    const model = new FakeClaudeModel().script(
      { tools: [wakeup("rest_day", "09:40"), wakeup("kickoff", "09:30")] },
      "Planned.",
    );
    const { sent } = await day(["09:05", "09:35", "12:00"], model);
    expect(ruleRuns).toBe(1);
    expect(model.requests[0]!.system.map((b) => b.text).join("\n")).toMatch(/- kickoff \[[^\]]*\] Tue 2026-12-15, required: due 09:00–[^,.]*\. /);
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).toContain('their rules call for no \\"rest_day\\" text on 2026-12-15');
    expect(sent).toEqual(["Yo, kickoff"]);
    expect((await db.select().from(consoleMessages).where(eq(consoleMessages.topic, "need_unmet"))).filter((a) => a.body?.includes("text for"))).toEqual([]);
  });
});

describe("a day without a step", () => {
  it("brings the rest-day text, planned from its rule", async () => {
    const [need] = await ruleNeeds(db, tester, [DAY], at("09:05"));
    expect(need).toMatchObject({ ruleTitle: "rest_day", required: false, status: "open", untilAStep: true });
    // Nothing is required today, so nothing runs by itself; a queued review (their plan changed) plans the day.
    await db.update(testers).set({ reviewQueuedAt: at("08:50") }).where(eq(testers.id, tester.id));
    const model = new FakeClaudeModel().script({ tools: [wakeup("rest_day", "09:40")] }, "Planned.");
    const { sent, passes } = await day(["09:05", "09:45"], model);
    // The queued review ran the pass; the required-rule check had nothing to ask for.
    expect(passes).toBeGreaterThanOrEqual(1);
    expect(ruleRuns).toBe(0);
    expect(model.requests[0]!.system.map((b) => b.text).join("\n")).toMatch(/- rest_day \[[^\]]*\] Tue 2026-12-15, optional: due 09:00–12:00; only while that day has no step\./);
    expect(sent).toEqual(["Yo, rest_day"]);
  });

  it("an optional text the pass passes on stays declined, and isn't asked for again", async () => {
    await db.update(testers).set({ reviewQueuedAt: at("08:50") }).where(eq(testers.id, tester.id));
    const model = new FakeClaudeModel().script({ tools: [{ name: "decline_rule_need", input: { rule_id: "rest_day", need_date: DAY, reason: "they said they're away today" } }] }, "Planned.");
    const { sent } = await day(["09:05", "09:45"], model);
    expect(sent).toEqual([]);
    expect((await ruleNeeds(db, tester, [DAY], at("10:00"))).map((n) => [n.ruleTitle, n.status])).toEqual([["rest_day", "declined"]]);
  });
});

describe("a required text with nothing planned", () => {
  it("gets one planning run that day, then one alert for the founders", async () => {
    await seedStep(db, tester, committed, DAY, ["18:00"]);
    // A pass that plans nothing.
    const model = new FakeClaudeModel("Nothing to plan.");
    const before = await day(["08:55"], model);
    // Not before its window opens (9:00), then once.
    expect([before.passes, ruleRuns]).toEqual([0, 0]);
    const { sent } = await day(["09:05", "09:06", "09:07", "10:30"], model);
    expect(ruleRuns).toBe(1);
    expect(sent).toEqual([]);
    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.topic, "need_unmet"));
    expect(alerts.map((a) => a.body).filter((b) => b?.includes("kickoff"))).toEqual([`Their "kickoff" text for ${DAY} has nothing planned after a planning run`]);
  });

  it("a required rule they turned off needs nothing, and a decline can't pass on a required one", async () => {
    await seedStep(db, tester, committed, DAY, ["18:00"]);
    const model = new FakeClaudeModel().script({ tools: [{ name: "decline_rule_need", input: { rule_id: "kickoff", need_date: DAY, reason: "skip it" } }] }, "Done.");
    await day(["09:05"], model);
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).toContain("is required on 2026-12-15");
    expect((await ruleNeeds(db, tester, [DAY], at("09:10"))).find((n) => n.ruleTitle === "kickoff")!.status).toBe("open");
  });
});

describe("a missed or failed text does not meet the rule", () => {
  it("after a kickoff misses its window, the need is open again so the next planning run sees it", async () => {
    await seedStep(db, tester, committed, DAY, ["18:00"]);
    // The first pass plans the kickoff; it sends.
    const model = new FakeClaudeModel().script(
      { tools: [wakeup("kickoff", "09:30")] },
      "Planned.",
    );
    const { sent } = await day(["09:05", "09:35"], model);
    expect(sent).toEqual(["Yo, kickoff"]);
    expect((await ruleNeeds(db, tester, [DAY], at("10:00"))).find((n) => n.ruleTitle === "kickoff")!.status).toBe("met");

    // Had Sendblue refused it instead: the entry failed, and its text saved as never received (#494).
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.status, "sent"));
    await db.update(messages).set({ status: "SEND_FAILED" }).where(eq(messages.id, entry!.messageId!));
    await db.update(scheduleEntries).set({ status: "failed", outcome: "send failed" }).where(eq(scheduleEntries.id, entry!.id));

    // The need is "open" now — a failed text doesn't meet it.
    expect((await ruleNeeds(db, tester, [DAY], at("11:00"))).find((n) => n.ruleTitle === "kickoff")!.status).toBe("open");

    // Same for missed and skipped.
    await db.update(scheduleEntries).set({ status: "missed", outcome: "window expired" }).where(eq(scheduleEntries.id, entry!.id));
    expect((await ruleNeeds(db, tester, [DAY], at("11:00"))).find((n) => n.ruleTitle === "kickoff")!.status).toBe("open");

    await db.update(scheduleEntries).set({ status: "skipped", outcome: "ZOH chose quiet" }).where(eq(scheduleEntries.id, entry!.id));
    expect((await ruleNeeds(db, tester, [DAY], at("11:00"))).find((n) => n.ruleTitle === "kickoff")!.status).toBe("open");
  });
});

describe("a migrated tester and a new one", () => {
  it("are called on for the same texts at the same times, and each gets its one planning run", async () => {
    // The migrated one: an old locked plan (6 pm, every day), rules in the old shape, then the migration.
    const old = await newTester("+19085550111");
    await db.insert(goals).values({ slug: "reading_old", title: "Read more", description: "Read", sortOrder: 99, planQuestions: [] }).onConflictDoNothing();
    await db.insert(testerGoals).values({ testerId: old.id, goalSlug: "reading_old", role: "focus" });
    await copyRulesForTester(db, old.id);
    const { rules } = await import("../src/db/schema.js");
    await db.update(rules).set({ windowType: "clock", daySemantics: null }).where(eq(rules.testerId, old.id));
    await db.insert(messages).values({ direction: "inbound", contactNumber: old.phone, content: "I'm in", createdAt: at("17:55", "2026-12-02") });
    await db.insert(plans).values({
      testerId: old.id, goalSlug: "reading_old", status: "locked", version: 1, step: "Read 10 pages", stepTime: "18:00",
      days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "agreed", startDate: "2026-12-03", commitment: "I'm in", lockedAt: at("18:00", "2026-12-02"),
    });
    const { root } = await ensureRequiredPages(db, old, at("12:00", "2026-12-02"));
    const area = await createPage(db, old.id, { kind: "area", title: "Reading", parentId: root.id }, at("12:00", "2026-12-02"));
    if (!area.ok) throw new Error(area.error);
    const page = await createPage(db, old.id, { kind: "goal", title: "Read more", parentId: area.value.id }, at("12:00", "2026-12-02"));
    if (!page.ok) throw new Error(page.error);
    const result = await migrateTester(db, old, { dryRun: false, goalPageOverrides: new Map([[`${old.id}:reading_old`, `p:${page.value.id.slice(0, 8)}`]]) });
    expect(result.skipped).toBe(false);
    // Each has today's step, expected at 6 pm, as the planning pass would design it.
    const { memoryEntries } = await import("../src/db/schema.js");
    const [c] = await db.select().from(memoryEntries).where(and(eq(memoryEntries.testerId, old.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    const [r] = await db.select().from(memoryEntries).where(and(eq(memoryEntries.testerId, old.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open")));
    const [yes] = await db.select().from(messages).where(eq(messages.contactNumber, old.phone));
    await seedStep(db, old, { goal: page.value, commitment: c!, rhythm: r!, yes: yes! }, DAY, ["18:00"]);
    await seedStep(db, tester, committed, DAY, ["18:00"]);

    const shape = async (t: Tester) => (await ruleNeeds(db, await fresh(t), [DAY], at("09:05"))).map((n) => [n.ruleTitle, n.required, n.windowFrom, n.windowTo, n.aroundStep, n.status]);
    expect(await shape(old)).toEqual(await shape(tester));
    expect((await shape(tester)).map((n) => n[0])).toEqual(["kickoff", "checkin", "followup"]);

    // And the dispatcher treats them alike: the unplanned kickoff gets each of them one run.
    const runs: string[] = [];
    const d = createDispatcher({ db, log, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => at("09:05"), wakeUp: echoWakeUp, runPlanner: async (who) => { runs.push(who.id); return "ran"; } });
    for (const t of [old, tester]) for (let i = 0; i < 2; i++) { await d.tickTester(await fresh(t), at("09:05")); await d.waitForPlanner(); }
    expect(ruleRuns).toBe(2);
    expect(new Set(runs)).toEqual(new Set([old.id, tester.id]));
    // Nothing left to send for either: no entries were planned by the stand-in.
    expect(await db.select().from(scheduleEntries).where(eq(scheduleEntries.status, "sent"))).toEqual([]);
  });
});

describe("judge failure", () => {
  it("raises a deduped founder alert, once per tester per day", async () => {
    // A step whose period ended yesterday → the nightly judge runs.
    const yesterday = "2026-12-14";
    await seedStep(db, tester, committed, yesterday, ["18:00"], "Read chapter 1");

    // A model that throws when the judge calls it, then designs a step (the designer gets the second call).
    const { entryRef } = await import("../src/memory/store.js");
    const eref = (id: string) => `e:${id.slice(0, 8)}`;
    const pref = (id: string) => `p:${id.slice(0, 8)}`;
    const broken = new FakeClaudeModel();
    broken.script(
      new Error("model overloaded"),
      // #465 F20: the designer must design a step for today, otherwise the coverage check fails.
      { tools: [
        { name: "design_step", input: { commitment_id: eref(committed.commitment.id), goal_page_id: pref(committed.goal.id), text: "Study today", period: "day", period_date: DAY, rhythm_version_id: eref(committed.rhythm.id) } },
        { name: "write_brief", input: { brief: "Catching up.", refs: {} } },
      ]},
      "Done.",
    );
    // The nightly pass runs the judge, which throws → alert raised, designer still runs.
    const { runPlanningPass: rpp } = await import("../src/planning/pass.js");
    const result = await rpp({ db, model: broken, checker: new FakeClaudeModel("SAFE"), log, trigger: "nightly" }, await fresh(), at("03:00"));
    // #465 F20: a judge that throws makes the run "failed", even though the designer still runs.
    expect(result.outcome).toBe("failed");

    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.topic, "planning_error"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.body).toContain("judge failed");

    // A second run on the same day → same key → no duplicate.
    broken.script(new Error("model overloaded again"));
    await rpp({ db, model: broken, checker: new FakeClaudeModel("SAFE"), log, trigger: "nightly" }, await fresh(), at("03:30"));
    const alerts2 = await db.select().from(consoleMessages).where(eq(consoleMessages.topic, "planning_error"));
    expect(alerts2).toHaveLength(1);
  });
});
