/**
 * #445: the founders' alerts that used to come from step days, now from judgments, raised where a verdict is written
 * (here the coach's judge_step, through runTool): a second step missed in a row on a commitment, and a streak that
 * reaches a milestone. And a first commitment toward a new goal makes the goal page with it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { loadCoachState } from "../src/coach/state.js";
import { runTool } from "../src/coach/tools.js";
import type { Db } from "../src/db/client.js";
import { consoleMessages, goals, memoryEntries, memoryPages, messages, testers, type Tester } from "../src/db/schema.js";
import { runMemoryTool } from "../src/memory/coach-tools.js";
import { memoryBlock } from "../src/memory/context.js";
import { entryRef, messageRef, pageRef } from "../src/memory/store.js";
import { addDays, zonedTime } from "../src/time.js";
import { FakeClaudeModel, makeDb, seedCommitment, seedJudgedStep, seedStep, type Committed } from "./helpers.js";

const TZ = "America/New_York";
const DAY1 = "2026-12-01";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);

let db: Db;
let tester: Tester;

beforeEach(async () => {
  ({ db } = await makeDb());
  [tester] = (await db.insert(testers).values({ phone: "+19085550100", name: "Dana", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at("2026-11-20", "12:00"), contextStartedAt: at("2026-11-20", "12:00") }).returning()) as [Tester];
});

const fresh = async () => (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
const tool = async (name: string, input: Record<string, unknown>, now: Date) => runTool(db, await loadCoachState(db, await fresh(), { now, isFirstText: false }), name, input, now, { checker: new FakeClaudeModel("SAFE") });
const alerts = async (topic: string) => (await db.select().from(consoleMessages).where(and(eq(consoleMessages.kind, "alert"), eq(consoleMessages.topic, topic)))).map((a) => a.body);

describe("founder alerts from judgments", () => {
  let c: Committed;
  beforeEach(async () => {
    c = await seedCommitment(db, tester, at("2026-11-30", "12:00"), { goal: "Read more", commitment: "Read 10 pages a day" });
  });
  const missed = async (date: string) => {
    const step = await seedStep(db, tester, c, date);
    expect(await tool("judge_step", { step: entryRef(step.id), verdict: "missed", reason: "No word from them that day", missed_basis: "no_word" }, at(addDays(date, 1), "09:00"))).toMatchObject({ ok: true });
  };

  it("a second step missed in a row on a commitment raises one alert; the first and the third raise none", async () => {
    await missed(DAY1);
    expect(await alerts("second_miss")).toEqual([]);
    await missed(addDays(DAY1, 1));
    expect(await alerts("second_miss")).toEqual([`Second missed step in a row (${addDays(DAY1, 1)}) on "Read 10 pages a day"`]);
    await missed(addDays(DAY1, 2));
    expect(await alerts("second_miss")).toHaveLength(1);
  });

  it("a kept step between two misses means no alert", async () => {
    await missed(DAY1);
    await seedJudgedStep(db, tester, c, addDays(DAY1, 1), "kept");
    await missed(addDays(DAY1, 2));
    expect(await alerts("second_miss")).toEqual([]);
  });

  it("a streak reaching 7 raises one milestone alert, on the verdict that gets it there", async () => {
    for (let i = 0; i < 6; i++) await seedJudgedStep(db, tester, c, addDays(DAY1, i), "kept");
    expect(await alerts("milestone")).toEqual([]);
    const day7 = addDays(DAY1, 6);
    const step = await seedStep(db, tester, c, day7, ["19:00"]);
    const [proof] = await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "done, 10 pages", createdAt: at(day7, "19:30"), sentAt: at(day7, "19:30") }).returning();
    expect(await tool("add_log", { source_message: messageRef(proof!.id), step: entryRef(step.id) }, at(day7, "19:31"))).toMatchObject({ ok: true });
    const [log] = await db.select().from(memoryEntries).where(and(eq(memoryEntries.type, "log"), eq(memoryEntries.sourceMessageId, proof!.id)));
    expect(await tool("judge_step", { step: entryRef(step.id), verdict: "kept", reason: "They read the 10 pages", log_ids: [entryRef(log!.id)] }, at(day7, "19:32"))).toMatchObject({ ok: true });
    expect(await alerts("milestone")).toEqual(["7 in a row on Read more"]);
  });
});

describe("a first commitment toward a new goal", () => {
  const yes = async (content: string, when: Date) => (await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content, createdAt: when, sentAt: when }).returning())[0]!;

  it("makes the goal page under its area with the commitment, moves them out of onboarding, and reuses the page after", async () => {
    await db.update(testers).set({ phase: "onboarding" }).where(eq(testers.id, tester.id));
    const now = at(DAY1, "12:00");
    const said = await yes("yes, 10 pages every night works for me", at(DAY1, "11:59"));
    // Neither a page nor a new goal named: refused, and nothing made.
    expect(await tool("make_commitment", { text: "Read 10 pages a night", quoted_yes: "10 pages every night works for me", source_message: messageRef(said.id) }, now)).toMatchObject({ ok: false, error: expect.stringContaining("goal_title") });
    expect(await db.select().from(memoryPages).where(eq(memoryPages.kind, "goal"))).toEqual([]);

    const made = await tool("make_commitment", { goal_title: "Read more than I scroll", goal_area: "Reading", text: "Read 10 pages a night", quoted_yes: "10 pages every night works for me", source_message: messageRef(said.id) }, now);
    expect(made).toMatchObject({ ok: true });
    const pages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    const goal = pages.find((p) => p.kind === "goal")!;
    const area = pages.find((p) => p.kind === "area" && p.title === "Reading")!;
    expect(goal).toMatchObject({ title: "Read more than I scroll", parentId: area.id });
    expect(area.parentId).toBe(pages.find((p) => p.kind === "root")!.id);
    expect(made.ok && made.message).toContain(`on goal page ${pageRef(goal.id)}`);
    // The reply goes on with them as they are now: active.
    expect(made.ok && made.tester.phase).toBe("active");
    expect((await fresh()).phase).toBe("active");

    // The rhythm goes on that page, and a second commitment naming the same goal reuses it.
    expect(await tool("make_rhythm", { goal_page_id: pageRef(goal.id), text: "Every night before bed", serves_commitments: [entryRef((await db.select().from(memoryEntries).where(eq(memoryEntries.type, "commitment")))[0]!.id)], quoted_yes: "10 pages every night works for me", source_message: messageRef(said.id) }, now)).toMatchObject({ ok: true });
    // #465: a second commitment under the same goal needs its own yes (same-quote-same-goal duplicate check).
    const said2 = await yes("yes, a book a month too", at(DAY1, "12:00"));
    expect(await tool("make_commitment", { goal_title: "read more than i scroll", goal_area: "Reading", text: "A book a month", quoted_yes: "a book a month too", source_message: messageRef(said2.id) }, now)).toMatchObject({ ok: true });
    expect((await db.select().from(memoryPages).where(eq(memoryPages.kind, "goal")))).toHaveLength(1);
  });

  it("the page it makes (no goal slug) is the one the memory block shows and results reads", async () => {
    // As after a founder's call: the goal picked there is on the tester, and no memory page carries its slug.
    await db.insert(goals).values({ slug: "reading", title: "Reading", description: "Read more", sortOrder: 1, planQuestions: [] }).onConflictDoNothing();
    await db.update(testers).set({ phase: "onboarding", goalSlug: "reading" }).where(eq(testers.id, tester.id));
    const now = at(DAY1, "12:00");
    const said = await yes("yes, 10 pages every night works for me", at(DAY1, "11:59"));
    expect(await tool("make_commitment", { goal_title: "Read more than I scroll", goal_area: "Reading", text: "Read 10 pages a night", quoted_yes: "10 pages every night works for me", source_message: messageRef(said.id) }, now)).toMatchObject({ ok: true });
    const [goal] = await db.select().from(memoryPages).where(eq(memoryPages.kind, "goal"));
    expect(goal!.goalSlug).toBeNull();

    const did = await yes("read 12 pages tonight", at(DAY1, "21:00"));
    expect(await tool("add_log", { source_message: messageRef(did.id), amount_value: "12", amount_label: "pages" }, at(DAY1, "21:01"))).toMatchObject({ ok: true });

    expect(await memoryBlock(db, await fresh(), at(DAY1, "21:02"))).toContain(`${pageRef(goal!.id)} Read more than I scroll [goal, focus]`);
    const results = await runMemoryTool(db, await fresh(), "results", { goal: pageRef(goal!.id) }, { at: at(DAY1, "21:02"), budget: { lookups: 0, searches: 0 }, checker: new FakeClaudeModel("SAFE") });
    expect(results).toMatchObject({ ok: true, message: expect.stringMatching(/\[log\] .*\(12 pages\)/) });
  });
});
