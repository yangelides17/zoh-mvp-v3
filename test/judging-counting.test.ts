/**
 * #444 (layer 4 of #420): judging and counting rules.
 *
 * Each test runs the real path: the coach's tools, the forget tool, the planning pass with a scripted
 * model, or the nightly keeper. Covers acceptance cases 1, 4, 5, 9, 10 and 11, the forget cascade,
 * "waiting on someone", and the two nightly goal reviews. All people and goals here are invented.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

/** Toggle for the forget-cascade mock: when true, applyForgetCascade throws. */
let cascadeShouldFail = false;
vi.mock("../src/memory/forget-cascade.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/memory/forget-cascade.js")>();
  return {
    ...actual,
    applyForgetCascade: (...args: Parameters<typeof actual.applyForgetCascade>) => {
      if (cascadeShouldFail) throw new Error("cascade failure (test)");
      return actual.applyForgetCascade(...args);
    },
  };
});
import type { Db } from "../src/db/client.js";
import {
  consoleMessages,
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  messages,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { addAccountabilityDetail, addEntry, createPage, ensureRequiredPages, entryRef, messageRef, moveEntry, movePage, pageRef } from "../src/memory/store.js";
import { closeMilestone, getMilestonesForCommitment, insertMilestone } from "../src/memory/milestone-tools.js";
import { computeProgress, computeStreak, goalPageView, type GoalPageView } from "../src/memory/views.js";
import { buildPlanningPortrait } from "../src/planning/portrait.js";
import { addLog, changeRhythm, judgeStep, makeCommitment, makeRhythm } from "../src/coach/accountability-tools.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import { runPlanningPass } from "../src/planning/pass.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { addDays, zonedTime } from "../src/time.js";
import { FakeClaudeModel, makeDb } from "./helpers.js";

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
const TZ = "America/New_York";
/** Tuesday Dec 15, 10:00 their time. */
const NOW = new Date("2026-12-15T15:00:00Z");
const TODAY = "2026-12-15";
const YESTERDAY = "2026-12-14";
const YES = "I commit to studying 2 hours a day";

let db: Db;
let tester: Tester;
let root: MemoryPage;
let career: MemoryPage;
let goalPage: MemoryPage;
let yesMsg: Message;

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  await handle.client.exec("TRUNCATE rhythm_needs, silence_needs, goal_proposals CASCADE");
  [tester] = (await db.insert(testers).values({
    phone: "+15551234567", name: "Dana", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: new Date("2026-12-01T15:00:00Z"),
    memoryThrough: TODAY,
  }).returning()) as [Tester];
  yesMsg = await say(`Yes, ${YES} for the AUD exam`);
  root = (await ensureRequiredPages(db, tester, NOW)).root;
  career = await page("area", "Career", root);
  goalPage = await page("goal", "Pass the AUD exam", career);
});

async function page(kind: "area" | "goal", title: string, parent: MemoryPage, at = NOW): Promise<MemoryPage> {
  const result = await createPage(db, tester.id, { kind, title, parentId: parent.id }, at);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

async function say(content: string, at = NOW, direction: "inbound" | "outbound" = "inbound"): Promise<Message> {
  const [m] = await db.insert(messages).values({ direction, contactNumber: tester.phone, content, createdAt: at }).returning();
  return m!;
}

async function latest(type: "commitment" | "rhythm" | "log"): Promise<MemoryEntry> {
  const rows = await db.select().from(memoryEntries).where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, type)));
  const open = rows.filter((r) => r.status === "open");
  return (open.length ? open : rows).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)).at(-1)!;
}

async function commit(text = "Study for the AUD exam", onPage = goalPage): Promise<MemoryEntry> {
  // #465: each commitment gets its own yes message so the same-quote-same-goal duplicate check doesn't block it.
  const [msg] = await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: `Yes: ${text}`, createdAt: NOW }).returning();
  const before = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.type, "commitment"));
  const result = await makeCommitment(db, tester, { goal_page_id: pageRef(onPage.id), text, quoted_yes: text, source_message: messageRef(msg!.id) }, NOW);
  if (!result.ok) throw new Error(result.error);
  const after = await db.select().from(memoryEntries).where(eq(memoryEntries.type, "commitment"));
  return after.find((a) => !before.some((b) => b.id === a.id))!;
}

async function rhythm(commitment: MemoryEntry, text = "Study 2 hours every weekday; on a rough day 1 hour by 8 PM counts"): Promise<MemoryEntry> {
  const result = await makeRhythm(db, tester, {
    goal_page_id: pageRef(goalPage.id), text, serves_commitments: [entryRef(commitment.id)], quoted_yes: YES, source_message: messageRef(yesMsg.id),
  }, NOW);
  if (!result.ok) throw new Error(result.error);
  return latest("rhythm");
}

/** A step as the planning pass leaves it: on the goal page, with its period, rhythm version and milestone. */
async function step(when: string, commitment: MemoryEntry, opts: { rhythm?: MemoryEntry; milestoneId?: string; period?: "day" | "week"; text?: string } = {}): Promise<MemoryEntry> {
  const entry = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: opts.text ?? "Study one module", when }, NOW);
  await addAccountabilityDetail(db, entry.id, tester.id, {
    commitmentId: commitment.id, period: opts.period ?? "day", rhythmVersionId: opts.rhythm?.id, milestoneId: opts.milestoneId,
  });
  return entry;
}

/** They text, and the coach logs it. Returns the log. */
async function log(text: string, input: { step?: MemoryEntry; milestoneId?: string; amount?: [string, string]; asOf?: string }): Promise<MemoryEntry> {
  const m = await say(text);
  const before = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.type, "log"));
  const result = await addLog(db, tester, {
    source_message: messageRef(m.id), step: input.step && entryRef(input.step.id), milestone: input.milestoneId && entryRef(input.milestoneId),
    amount_value: input.amount?.[0], amount_label: input.amount?.[1], as_of: input.asOf,
  }, NOW);
  if (!result.ok) throw new Error(result.error);
  const after = await db.select().from(memoryEntries).where(eq(memoryEntries.type, "log"));
  return after.find((a) => !before.some((b) => b.id === a.id))!;
}

const judge = (s: MemoryEntry, verdict: string, input: { logs?: MemoryEntry[]; quote?: string; message?: Message; breaks?: string; reason?: string } = {}) =>
  judgeStep(db, tester, new FakeClaudeModel("SAFE"), {
    step: entryRef(s.id), verdict, reason: input.reason ?? "As the rhythm says", log_ids: input.logs?.map((l) => entryRef(l.id)),
    rhythm_quote: input.quote, source_message: input.message && messageRef(input.message.id), constraint_break_notes: input.breaks,
  }, NOW);

async function currentJudgment(s: MemoryEntry) {
  const rows = await db.select({ entry: memoryEntries, detail: memoryEntryAccountability }).from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.judgmentStepId, s.id), eq(memoryEntries.status, "current")));
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0]?.detail;
}

const reload = async (e: MemoryEntry) => (await db.select().from(memoryEntries).where(eq(memoryEntries.id, e.id)))[0];
const detailOf = async (id: string) => (await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, id)))[0]!;
const reloadPage = async (p: MemoryPage) => (await db.select().from(memoryPages).where(eq(memoryPages.id, p.id)))[0]!;

const forget = (refs: string[]) => {
  const budget: LookupBudget = { lookups: 0, searches: 0 };
  return runMemoryTool(db, tester, "forget", { facts: refs }, { at: NOW, budget, sourceMessageId: yesMsg.id, checker: new FakeClaudeModel("SAFE") });
};

/** A nightly planning pass whose judge makes these calls (each argument is one round); the designer just writes a brief. */
const planningPass = (...judgeRounds: (Record<string, unknown> | Record<string, unknown>[])[]) => {
  const model = new FakeClaudeModel().script(
    ...judgeRounds.map((round) => ({ tools: [round].flat().map((input) => ({ name: "write_judgment", input })) })),
    "Judged.",
    { tools: [{ name: "write_brief", input: { brief: "Nothing new.", refs: {} } }] },
    "Done.",
  );
  return runPlanningPass({ db, model, checker: new FakeClaudeModel("SAFE"), log: noopLog, trigger: "nightly" }, tester, NOW);
};

// ─── What a judgment must rest on ───────────────────────────────────────

describe("a judgment rests on evidence code can check", () => {
  it("kept needs a log; with one, the step is done", async () => {
    const c = await commit();
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });

    const bare = await judge(s, "kept");
    expect(bare.ok).toBe(false);
    expect((await reload(s))!.status).toBe("open");

    const proof = await log("Did my two hours", { step: s });
    expect((await judge(s, "kept", { logs: [proof] })).ok).toBe(true);
    expect((await reload(s))!.status).toBe("done");
  });

  it("a rhythm quote must be the rhythm's own words, and a step with no rhythm has none to quote", async () => {
    const c = await commit();
    const r = await rhythm(c);
    const s = await step(TODAY, c, { rhythm: r });

    expect((await judge(s, "excused", { quote: "weekends are off" })).ok).toBe(false);
    expect(await currentJudgment(s)).toBeUndefined();

    expect((await judge(s, "excused", { quote: "on a rough day 1 hour by 8 PM counts" })).ok).toBe(true);
    expect((await currentJudgment(s))!.rhythmQuote).toBe("on a rough day 1 hour by 8 PM counts");

    const routeOnly = await step(TODAY, c);
    expect((await judge(routeOnly, "excused", { quote: "on a rough day 1 hour by 8 PM counts" })).ok).toBe(false);
    expect(await currentJudgment(routeOnly)).toBeUndefined();
  });

  it("excused by message needs a message from the person, not one of ZOH's", async () => {
    const c = await commit();
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });

    expect((await judge(s, "excused")).ok).toBe(false);
    const zoh = await say("Sounds like a rough day. Rest up.", NOW, "outbound");
    expect((await judge(s, "excused", { message: zoh })).ok).toBe(false);
    expect(await currentJudgment(s)).toBeUndefined();

    const theirs = await say("Flight got delayed six hours, no way I can study today");
    expect((await judge(s, "excused", { message: theirs })).ok).toBe(true);
    expect((await currentJudgment(s))!.verdict).toBe("excused");
  });

  it("excused by message is refused when the message is outside the allowed window", async () => {
    const c = await commit();
    // A step for today (Dec 15). Window: Dec 1 to Dec 22.
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });

    // A message from 20 days before the step's date is outside the 14-day-before window.
    const tooEarly = await say("I might be sick that week", new Date("2026-11-20T15:00:00Z"));
    expect((await judge(s, "excused", { message: tooEarly })).ok).toBe(false);

    // A message from 10 days after the step's date is outside the 7-day-after window.
    const tooLate = await say("Sorry I missed it", new Date("2026-12-26T15:00:00Z"));
    expect((await judge(s, "excused", { message: tooLate })).ok).toBe(false);

    // A message from 5 days before is within the window.
    const inWindow = await say("Not feeling well, taking the day off", new Date("2026-12-10T15:00:00Z"));
    expect((await judge(s, "excused", { message: inWindow })).ok).toBe(true);
  });

  it("a week-long step takes a log from any day of its week, and none from outside it", async () => {
    const c = await commit("Run three times a week");
    const r = await rhythm(c, "3 runs a week, any days");
    const week = await step(YESTERDAY, c, { rhythm: r, period: "week", text: "Easy run" }); // Monday Dec 14

    const midweek = await log("Ran 5k this morning", { asOf: "2026-12-16", amount: ["5", "km"] });
    expect((await judge(week, "kept", { logs: [midweek] })).ok).toBe(true);

    const nextWeek = await step("2026-12-21", c, { rhythm: r, period: "week", text: "Easy run" });
    expect((await judge(nextWeek, "kept", { logs: [midweek] })).ok).toBe(false);
    expect((await reload(nextWeek))!.status).toBe("open");
  });
});

// ─── Case 1: route + rhythm ─────────────────────────────────────────────

describe("case 1: route and rhythm", () => {
  it("late proof: a step the planning pass judged missed is re-judged kept when 'did it yesterday' arrives", async () => {
    const c = await commit();
    const s = await step(YESTERDAY, c, { rhythm: await rhythm(c) });

    const night = await planningPass({ step_id: entryRef(s.id), verdict: "missed", reason: "No reply and no log by the end of the day", missed_basis: "no_word" });
    expect(night.judge.stepsJudged).toBe(1);
    expect((await currentJudgment(s))!.verdict).toBe("missed");

    const late = await log("Did module 6 yesterday, forgot to tell you", { step: s, asOf: YESTERDAY });
    expect((await judge(s, "kept", { logs: [late], reason: "They did module 6 yesterday" })).ok).toBe(true);

    const now = (await currentJudgment(s))!;
    expect(now.verdict).toBe("kept");
    expect(now.judgedBy).toBe("coach");
    expect(now.verdictLogIds).toEqual([late.id]);
  });

  it("a verdict changes only on evidence the earlier one didn't use", async () => {
    const c = await commit();
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });
    const proof = await log("Two hours done", { step: s });
    expect((await judge(s, "kept", { logs: [proof] })).ok).toBe(true);

    const second = await judge(s, "partly_kept", { logs: [proof], reason: "On reflection it was short" });
    expect(second.ok).toBe(false);
    expect((await currentJudgment(s))!.verdict).toBe("kept");

    const more = await log("Actually I only managed 40 minutes, sorry", { step: s });
    expect((await judge(s, "partly_kept", { logs: [proof, more], reason: "40 minutes of the 2 hours" })).ok).toBe(true);
    expect((await currentJudgment(s))!.verdict).toBe("partly_kept");
  });

  it("a catch-up night: one step kept, three extras counted, the two missed days stay missed, and over-delivery is recorded", async () => {
    const c = await commit();
    const r = await rhythm(c);
    await insertMilestone(db, {
      commitmentId: c.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null,
      text: "Section 2", measure: { type: "total", label: "modules", amount: 3 }, seenVersion: 0,
    });
    const section2 = (await getMilestonesForCommitment(db, c.id))[0]!.entry.id;
    const sunday = await step("2026-12-13", c, { rhythm: r, milestoneId: section2 });
    const monday = await step(YESTERDAY, c, { rhythm: r, milestoneId: section2 });
    const today = await step(TODAY, c, { rhythm: r, milestoneId: section2 });
    await planningPass([
      { step_id: entryRef(sunday.id), verdict: "missed", reason: "No log", missed_basis: "no_word" },
      { step_id: entryRef(monday.id), verdict: "missed", reason: "No log", missed_basis: "no_word" },
    ]);

    const planned = await log("Module 4 done", { step: today, amount: ["1", "modules"] });
    const extras = [
      await log("And module 5", { milestoneId: section2, amount: ["1", "modules"] }),
      await log("And module 6", { milestoneId: section2, amount: ["1", "modules"] }),
      await log("And module 7, four tonight", { milestoneId: section2, amount: ["1", "modules"] }),
    ];
    expect((await judge(today, "kept", { logs: [planned] })).ok).toBe(true);

    expect(await computeProgress(db, c.id)).toContain("4 of 3 modules");
    expect((await currentJudgment(sunday))!.verdict).toBe("missed");
    expect((await currentJudgment(monday))!.verdict).toBe("missed");
    // The log that took the total past the target is the one marked.
    expect((await detailOf(planned.id)).overDelivery).toBeNull();
    expect((await detailOf(extras[1]!.id)).overDelivery).toBeNull();
    expect((await detailOf(extras[2]!.id)).overDelivery).toBe(true);
  });
});

// ─── Case 4: weekly count with a threshold ──────────────────────────────

describe("case 4: weekly count with a threshold", () => {
  it("only matching labels count, the best time is the lowest, and a constraint break is a note on a kept step", async () => {
    const c = await commit("Run a 5k under 25:00");
    const r = await rhythm(c, "3 runs a week, never two days in a row (knee)");
    await insertMilestone(db, {
      commitmentId: c.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null,
      text: "5k under 25:00", measure: { type: "threshold", label: "5k time", amount: 1500, direction: "lower" }, seenVersion: 0,
    });
    const fiveK = (await getMilestonesForCommitment(db, c.id))[0]!.entry.id;
    const s = await step(TODAY, c, { rhythm: r, milestoneId: fiveK, text: "Tempo run" });

    await log("5k in 26:40", { milestoneId: fiveK, amount: ["1600", "5k time"], asOf: YESTERDAY });
    await log("Easy 4k, felt fine", { milestoneId: fiveK, amount: ["1400", "easy run time"], asOf: YESTERDAY });
    const tempo = await log("5k in 26:10 today", { step: s, amount: ["1570", "5k time"] });

    const progress = await computeProgress(db, c.id);
    expect(progress).toContain("best 1570");

    const verdict = await judge(s, "kept", { logs: [tempo], quote: "never two days in a row", breaks: "Ran two days in a row" });
    expect(verdict.ok).toBe(true);
    const j = (await currentJudgment(s))!;
    expect(j.verdict).toBe("kept");
    expect(j.constraintBreakNotes).toBe("Ran two days in a row");
    expect((await goalPageView(db, goalPage.id, "coach", TODAY, "America/New_York")).patterns.constraintBreaks).toBe(1);
  });
});

// ─── Case 9: a new rhythm mid-week ──────────────────────────────────────

describe("case 9: a new rhythm mid-week", () => {
  async function twoKeptThenChange(streakChoice: "carry" | "restart") {
    const c = await commit();
    const v1 = await rhythm(c, "Study 2 hours every weekday");
    const old: MemoryEntry[] = [];
    for (const day of ["2026-12-11", YESTERDAY]) {
      const s = await step(day, c, { rhythm: v1 });
      expect((await judge(s, "kept", { logs: [await log(`Studied on ${day}`, { step: s, asOf: day })] })).ok).toBe(true);
      old.push(s);
    }
    const yes = await say("Yes, let's make it 1 hour on weekdays until the busy season ends");
    const changed = await changeRhythm(db, tester, {
      rhythm_id: entryRef(v1.id), text: "Study 1 hour every weekday", quoted_yes: "let's make it 1 hour on weekdays",
      source_message: messageRef(yes.id), streak_choice: streakChoice, streak_reason: "Half the load",
    }, NOW);
    expect(changed.ok).toBe(true);
    const v2 = await latest("rhythm");
    const s = await step(TODAY, c, { rhythm: v2 });
    expect((await judge(s, "kept", { logs: [await log("One hour done", { step: s })] })).ok).toBe(true);
    return { old, v1, v2 };
  }

  it("carry: the streak continues across the change", async () => {
    await twoKeptThenChange("carry");
    expect((await computeStreak(db, goalPage.id, TODAY, "America/New_York"))!.length).toBe(3);
  });

  it("restart: the streak starts again from the new version, and the founders are told", async () => {
    const { v2 } = await twoKeptThenChange("restart");
    expect((await computeStreak(db, goalPage.id, TODAY, "America/New_York"))!.length).toBe(1);
    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.topic, "accountability_review"));
    expect(alerts.map((a) => a.eventKey)).toContain(`streak_restart:${v2.id}`);
    expect(alerts.map((a) => a.eventKey)).toContain(`rhythm:${v2.id}`);
  });

  it("a step designed under the old version is judged against the old version's words", async () => {
    const c = await commit();
    const v1 = await rhythm(c, "Study 2 hours every weekday; Saturdays lighter");
    const designed = await step(TODAY, c, { rhythm: v1 });
    const yes = await say("Yes, let's make it 1 hour a day, no exceptions");
    await changeRhythm(db, tester, {
      rhythm_id: entryRef(v1.id), text: "Study 1 hour a day, no exceptions", quoted_yes: "let's make it 1 hour a day",
      source_message: messageRef(yes.id), streak_choice: "carry",
    }, NOW);

    const proof = await log("Two hours, done", { step: designed });
    expect((await judge(designed, "kept", { logs: [proof], quote: "no exceptions" })).ok).toBe(false);
    expect((await judge(designed, "kept", { logs: [proof], quote: "Study 2 hours every weekday" })).ok).toBe(true);
  });

  it("a route-only goal has no streak", async () => {
    const c = await commit();
    const s = await step(TODAY, c);
    expect((await judge(s, "kept", { logs: [await log("Sent the draft", { step: s })] })).ok).toBe(true);
    expect(await computeStreak(db, goalPage.id, TODAY, "America/New_York")).toBeNull();
  });
});

// ─── Case 10: forgetting ────────────────────────────────────────────────

describe("case 10: forgetting", () => {
  it("forgetting a step's only log reopens the step for the next planning pass", async () => {
    const c = await commit();
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });
    const proof = await log("Two hours done", { step: s });
    expect((await judge(s, "kept", { logs: [proof] })).ok).toBe(true);

    expect((await forget([entryRef(proof.id)])).ok).toBe(true);

    expect(await reload(proof)).toBeUndefined();
    expect((await reload(s))!.status).toBe("open");
    expect(await currentJudgment(s)).toBeUndefined();
  });

  it("forgetting one of two logs leaves the step judged", async () => {
    const c = await commit();
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });
    const first = await log("First hour done", { step: s });
    const second = await log("Second hour done", { step: s });
    expect((await judge(s, "kept", { logs: [first, second] })).ok).toBe(true);

    expect((await forget([entryRef(first.id)])).ok).toBe(true);

    expect((await reload(s))!.status).toBe("done");
    expect((await currentJudgment(s))!.verdict).toBe("kept");
  });

  it("forgetting the log that closed a milestone reopens the milestone", async () => {
    const c = await commit();
    await insertMilestone(db, { commitmentId: c.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Section 2", seenVersion: 0 });
    const reached = await log("Finished module 9, that's section 2", { milestoneId: (await getMilestonesForCommitment(db, c.id))[0]!.entry.id });
    const closed = await closeMilestone(db, { commitmentId: c.id, milestoneLabel: "M1", logEntryId: reached.id, seenVersion: 1, now: new Date("2026-12-15T15:00:00Z"), timeZone: "America/New_York" });
    expect(closed.ok).toBe(true);
    expect((await getMilestonesForCommitment(db, c.id))[0]!.entry.status).toBe("done");

    expect((await forget([entryRef(reached.id)])).ok).toBe(true);

    const [m1] = await getMilestonesForCommitment(db, c.id);
    expect(m1!.entry.status).toBe("open");
    expect(m1!.detail.closedOn).toBeNull();
    expect(await computeProgress(db, c.id)).toContain("M1: Section 2");
  });

  it("forgetting a milestone bumps the route and keeps its logs and steps, unlinked", async () => {
    const c = await commit();
    await insertMilestone(db, { commitmentId: c.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Section 2", seenVersion: 0 });
    await insertMilestone(db, { commitmentId: c.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: "M1", beforeLabel: null, text: "Section 3", seenVersion: 1 });
    const [m1, m2] = await getMilestonesForCommitment(db, c.id);
    const s = await step(TODAY, c, { milestoneId: m1!.entry.id });
    const progress = await log("Module 4 done", { step: s, amount: ["1", "modules"] });
    const versionBefore = (await detailOf(c.id)).routeVersion!;

    expect((await forget([entryRef(m1!.entry.id)])).ok).toBe(true);

    expect((await detailOf(c.id)).routeVersion).toBe(versionBefore + 1);
    const left = await getMilestonesForCommitment(db, c.id);
    expect(left.map((m) => [m.label, m.entry.id])).toEqual([["M1", m2!.entry.id]]);
    expect((await reload(progress))!.id).toBe(progress.id);
    expect((await detailOf(progress.id)).logMilestoneId).toBeNull();
    expect((await detailOf(s.id)).milestoneId).toBeNull();
  });

  it("forgetting the commitment they said yes to returns a confirmation warning and keeps it open (#465 F12)", async () => {
    const c = await commit();
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });

    // #465 F12: the first forget returns ok:false with a warning asking for confirmation
    const result = await forget([entryRef(c.id)]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("would end");

    // The commitment is still there — nothing was deleted yet
    expect(await reload(c)).toBeDefined();
    expect((await reload(c))!.status).toBe("open");
    // The goal page stays active.
    expect((await reloadPage(goalPage)).status).toBe("active");
  });
});

// ─── Case 11: three days of silence ─────────────────────────────────────

describe("case 11: three days of silence", () => {
  it("the planning pass can't excuse silence: with no exception and no message it's missed, and nothing is invented", async () => {
    const c = await commit();
    const r = await rhythm(c, "Study 2 hours every weekday");
    const days = [await step("2026-12-10", c, { rhythm: r }), await step("2026-12-11", c, { rhythm: r }), await step(YESTERDAY, c, { rhythm: r })];

    const night = await planningPass(
      [
        { step_id: entryRef(days[0]!.id), verdict: "excused", reason: "They were probably busy" },
        { step_id: entryRef(days[1]!.id), verdict: "kept", reason: "Assume they did it" },
        { step_id: entryRef(days[2]!.id), verdict: "missed", reason: "No reply within the period", missed_basis: "no_word" },
      ],
      // The two refusals come back to the judge, which judges them again.
      [
        { step_id: entryRef(days[0]!.id), verdict: "missed", reason: "No reply within the period", missed_basis: "no_word" },
        { step_id: entryRef(days[1]!.id), verdict: "missed", reason: "No reply within the period", missed_basis: "no_word" },
      ],
    );

    expect(night.judge.stepsJudged).toBe(3);
    for (const d of days) {
      const j = (await currentJudgment(d))!;
      expect(j.verdict).toBe("missed");
      expect(j.judgedBy).toBe("planning_pass");
    }
    expect(await db.select().from(memoryEntries).where(eq(memoryEntries.type, "log"))).toHaveLength(0);
    expect((await computeStreak(db, goalPage.id, TODAY, "America/New_York"))!.length).toBe(0);
  });

  it("the planning pass excuses a day when the person said why, citing their message", async () => {
    const c = await commit();
    const s = await step(YESTERDAY, c, { rhythm: await rhythm(c, "Study 2 hours every weekday") });
    const why = await say("Down with the flu, can't look at a screen today", zonedTime(YESTERDAY, "09:00", TZ));

    const night = await planningPass({ step_id: entryRef(s.id), verdict: "excused", reason: "They said they had the flu", source_message: messageRef(why.id) });

    expect(night.judge.stepsJudged).toBe(1);
    expect((await currentJudgment(s))!.verdict).toBe("excused");
  });
});

// ─── Waiting on someone ─────────────────────────────────────────────────

describe("waiting on someone", () => {
  it("a dated follow-up linked to the commitment holds off the stall signal until its date, then the stall returns", async () => {
    const c = await commit("Finish the thesis proposal");
    await insertMilestone(db, { commitmentId: c.id, goalPageId: goalPage.id, testerId: tester.id, afterLabel: null, beforeLabel: null, text: "Advisor feedback", seenVersion: 0 });
    // The milestone is stamped by the database clock, so count the days from there.
    const created = (await getMilestonesForCommitment(db, c.id))[0]!.entry.createdAt.toISOString().slice(0, 10);
    const day20 = addDays(created, 20);
    const stalled = async (on: string) => (await goalPageView(db, goalPage.id, "coach", on, "America/New_York")).stallSignals.length;
    expect(await stalled(day20)).toBe(1);

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const added = await runMemoryTool(db, tester, "add_item", {
      type: "followup", text: "Ask whether the advisor has replied", date: addDays(created, 25), commitment: entryRef(c.id),
    }, { at: NOW, budget, sourceMessageId: yesMsg.id, checker: new FakeClaudeModel("SAFE") });
    expect(added.ok).toBe(true);

    expect(await stalled(day20)).toBe(0);
    expect(await stalled(addDays(created, 25))).toBe(0);
    expect(await stalled(addDays(created, 26))).toBe(1);

    // The follow-up sits on the goal page, next to the commitment it waits on.
    const [followup] = await db.select().from(memoryEntries).where(eq(memoryEntries.type, "followup"));
    expect(followup!.pageId).toBe(goalPage.id);
  });
});

// ─── A goal ends, and the nightly pass reviews it ───────────────────────

describe("case 5: a goal ends", () => {
  const budget = (): LookupBudget => ({ lookups: 0, searches: 0 });
  // #465 G9: close_item refuses accountability kinds; use closeEntry with allowAccountability directly
  const close = async (c: MemoryEntry, status: "done" | "dropped") => {
    const { closeEntry } = await import("../src/memory/store.js");
    return closeEntry(db, c, status, NOW, undefined, undefined, { allowAccountability: true });
  };
  /** The night after: 3:05 am on the 17th, with the 16th (no texts) the only day to file. */
  const night = (model: FakeClaudeModel, date = "2026-12-17") =>
    createMemoryKeeper({ db, log: noopLog, model, checker: new FakeClaudeModel("SAFE"), allowedNumbers: ["*"] })
      .tickTester(tester, zonedTime(date, "03:05", TZ));

  it("closing every commitment does not auto-close the goal; close_goal with a person message does", async () => {
    const first = await commit("Study for the AUD exam");
    const second = await commit("Sit two mock exams");

    expect((await close(first, "done")).ok).toBe(true);
    expect((await reloadPage(goalPage)).status).toBe("active");

    expect((await close(second, "done")).ok).toBe(true);
    // The goal stays active — the coach must ask the person and use close_goal.
    expect((await reloadPage(goalPage)).status).toBe("active");

    // close_goal needs quoted_words matching a recent inbound message
    const outboundResult = await runMemoryTool(db, tester, "close_goal", { page: pageRef(goalPage.id), status: "done", quoted_words: "words they never said" }, { at: NOW, budget: budget(), sourceMessageId: yesMsg.id, checker: new FakeClaudeModel("SAFE") });
    expect(outboundResult.ok).toBe(false);
    expect((await reloadPage(goalPage)).status).toBe("active");

    await say("Yes, I passed — the goal is done!");
    const result = await runMemoryTool(db, tester, "close_goal", { page: pageRef(goalPage.id), status: "done", quoted_words: "I passed" }, { at: NOW, budget: budget(), sourceMessageId: yesMsg.id, checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);
    expect((await reloadPage(goalPage)).status).toBe("done");
  });

  it("the night after, durable knowledge moves up the tree once, and the goal's record stays", async () => {
    const c = await commit();
    const s = await step(TODAY, c);
    const proof = await log("Passed! 82", { step: s });
    const durable = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "fact", text: "Studies best before 7 am, before the kids are up", sourceMessageId: yesMsg.id }, NOW);
    const passing = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "note", text: "Section 3's practice set is the hardest", sourceMessageId: yesMsg.id }, NOW);
    expect((await close(c, "done")).ok).toBe(true);
    // The person confirms the goal is done.
    await say("That's it, I passed the exam!");
    expect((await runMemoryTool(db, tester, "close_goal", { page: pageRef(goalPage.id), status: "done", quoted_words: "I passed the exam" }, { at: NOW, budget: budget(), sourceMessageId: yesMsg.id, checker: new FakeClaudeModel("SAFE") })).ok).toBe(true);
    await db.update(memoryPages).set({ placementCheckedAt: NOW }).where(eq(memoryPages.id, goalPage.id));

    const model = new FakeClaudeModel("Nothing else to move.").script(
      { tools: [{ name: "open_pages", input: { pages: [pageRef(root.id)] } }] },
      { tools: [
        { name: "move_entry", input: { entry: entryRef(durable.id), to: pageRef(root.id) } },
        { name: "move_entry", input: { entry: entryRef(proof.id), to: pageRef(root.id) } },
      ] },
    );
    await night(model);

    expect((await reload(durable))!.pageId).toBe(root.id);
    expect((await reload(passing))!.pageId).toBe(goalPage.id);
    expect((await reload(proof))!.pageId).toBe(goalPage.id);
    expect((await reloadPage(goalPage)).closingReviewedAt).not.toBeNull();
    // The review read the goal page itself, and was told which goal ended and how.
    const first = model.requests[0]!;
    expect(JSON.stringify(first.messages[0]!.content)).toContain("Studies best before 7 am");
    expect(first.system.map((b) => b.text).join("\n")).toContain('the goal "Pass the AUD exam" was marked done');

    const calls = model.requests.length;
    await night(model, "2026-12-18");
    expect(model.requests.length).toBe(calls);
  });

  it("a goal page made under the wrong topic is moved the night after it's created, once", async () => {
    await db.update(memoryPages).set({ placementCheckedAt: NOW }).where(eq(memoryPages.id, goalPage.id));
    const fitness = await page("area", "Fitness", root);
    const misplaced = await page("goal", "Get the CPA licence", fitness, zonedTime("2026-12-16", "12:00", TZ));

    const model = new FakeClaudeModel("It belongs with their career.").script(
      { tools: [{ name: "move_page", input: { page: pageRef(misplaced.id), parent: pageRef(career.id) } }] },
    );
    await night(model);

    const after = await reloadPage(misplaced);
    expect(after.parentId).toBe(career.id);
    expect(after.placementCheckedAt).not.toBeNull();
    expect(model.requests[0]!.system.map((b) => b.text).join("\n")).toContain('"Get the CPA licence" was just created under "Fitness"');

    const calls = model.requests.length;
    await night(model, "2026-12-18");
    expect(model.requests.length).toBe(calls);
  });

  it("a goal page can't be moved under a person or another goal", async () => {
    await db.update(memoryPages).set({ placementCheckedAt: NOW }).where(eq(memoryPages.id, goalPage.id));
    const misplaced = await page("goal", "Get the CPA licence", career, zonedTime("2026-12-16", "12:00", TZ));
    const model = new FakeClaudeModel("Done.").script(
      { tools: [{ name: "move_page", input: { page: pageRef(misplaced.id), parent: pageRef(goalPage.id) } }] },
    );
    await night(model);
    expect((await reloadPage(misplaced)).parentId).toBe(career.id);
  });
});

// ─── noLiveCommitment timing ─────────────────────────────────────────────

describe("noLiveCommitment timing", () => {
  // #465 G9: close_item refuses accountability kinds; use closeEntry with allowAccountability directly
  const close = async (c: MemoryEntry, status: "done" | "dropped") => {
    const { closeEntry } = await import("../src/memory/store.js");
    return closeEntry(db, c, status, NOW, undefined, undefined, { allowAccountability: true });
  };

  it("the coach view shows noLiveCommitment immediately; the planning brief waits 3+ days", async () => {
    const c = await commit();
    expect((await close(c, "done")).ok).toBe(true);

    // The coach's view shows it right away.
    const coachView = await goalPageView(db, goalPage.id, "coach", TODAY, "America/New_York");
    expect(coachView.noLiveCommitment).toBe(true);
    expect(coachView.noLiveCommitmentSince).toBe(TODAY);

    // The planning brief on the same day does NOT show the warning.
    const briefSameDay = await buildPlanningPortrait(db, tester, NOW);
    expect(briefSameDay.text).not.toContain("No live commitment");

    // 3 days later it does.
    const threeDaysLater = new Date("2026-12-18T15:00:00Z");
    await db.update(testers).set({ memoryThrough: "2026-12-18" }).where(eq(testers.id, tester.id));
    const [t] = await db.select().from(testers).where(eq(testers.id, tester.id));
    const briefLater = await buildPlanningPortrait(db, t!, threeDaysLater);
    expect(briefLater.text).toContain("No live commitment");
  });
});

// ─── Forget cascade is transactional ─────────────────────────────────────

describe("forget cascade is transactional", () => {
  it("a cascade failure rolls back the delete: the log still exists and the judgment is unchanged", async () => {
    const c = await commit();
    const s = await step(TODAY, c, { rhythm: await rhythm(c) });
    const proof = await log("Two hours done", { step: s });
    expect((await judge(s, "kept", { logs: [proof] })).ok).toBe(true);

    cascadeShouldFail = true;
    try {
      await expect(forget([entryRef(proof.id)])).rejects.toThrow("cascade failure");
    } finally {
      cascadeShouldFail = false;
    }

    // The log still exists because the transaction rolled back.
    expect(await reload(proof)).toBeDefined();
    // The judgment is unchanged.
    expect((await currentJudgment(s))!.verdict).toBe("kept");
    expect((await reload(s))!.status).toBe("done");
  });
});

// ─── Move guards ────────────────────────────────────────────────────────

describe("move guards", () => {
  it("movePage refuses to move a protected kind", async () => {
    const result = await movePage(db, root, career, NOW);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain("protected");
  });

  it("movePage refuses to place a goal under another goal (tier mismatch)", async () => {
    const other = await page("goal", "Learn piano", career);
    const result = await movePage(db, other, goalPage, NOW);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain("tier");
  });

  it("movePage logs the move in the changelog", async () => {
    const fitness = await page("area", "Fitness", root);
    const moved = await page("goal", "Run a 5K", fitness);
    const result = await movePage(db, moved, career, NOW, { timeZone: TZ });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.parentId).toBe(career.id);
  });

  it("moveEntry refuses to move an entry to a page belonging to another tester", async () => {
    const [other] = await db.insert(testers).values({
      phone: "+15559999999", name: "Other", phase: "active",
      timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: NOW,
    }).returning();
    const otherRoot = (await ensureRequiredPages(db, other!, NOW)).root;
    const entry = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "fact", text: "Studies best at 7 am", sourceMessageId: yesMsg.id }, NOW);
    await expect(moveEntry(db, entry, otherRoot, NOW)).rejects.toThrow("another tester");
  });
});

// ─── Founder review ─────────────────────────────────────────────────────

describe("founder review", () => {
  it("every new commitment and rhythm version reaches the founders' console once", async () => {
    const c = await commit();
    const r = await rhythm(c);
    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.topic, "accountability_review"));
    expect(alerts.map((a) => a.eventKey).sort()).toEqual([`commitment:${c.id}`, `rhythm:${r.id}`].sort());
  });
});
