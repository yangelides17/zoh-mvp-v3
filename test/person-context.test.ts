import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Replier } from "../src/claude/replier.js";
import { createCoach } from "../src/coach/coach.js";
import { buildStateBlock, instructionsFor, PLANNED_HEADER, TEXTS_HEADER } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import type { Db } from "../src/db/client.js";
import {
  memoryDaily,
  memoryForgotten,
  onboardingCalls,
  memoryPages,
  messages as messageRows,
  plannerBriefs,
  plans,
  scheduleEntries,
  stepDays,
  testers,
  type Tester,
} from "../src/db/schema.js";
import { MAX_LOOKUPS, MAX_SEARCHES, runMemoryTool } from "../src/memory/coach-tools.js";
import { BRIEF_LABEL, memoryBlock } from "../src/memory/context.js";
import { messageRef } from "../src/memory/helpers.js";
import { createPage, ensureRequiredPages } from "../src/memory/store.js";
import { writeBrief } from "../src/schedule/brief.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import { activeRules, changeEntry } from "../src/schedule/store.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, postWebhook, seedCommitment, seedMissedStep, seedStep, type TestApp } from "./helpers.js";

/** #311: the person context (cached, overnight) and the status sheet (live), split by how often each part changes. */

const TZ = "America/New_York";
const MON = "2026-11-30";
const TUE = "2026-12-01";
const WED = "2026-12-02";
const THU = "2026-12-03";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const NOW = at(THU, "10:00");

let db: Db;
let tester: Tester;

async function activeTester(d: Db, o: Partial<typeof testers.$inferInsert> = {}): Promise<Tester> {
  const [row] = await d
    .insert(testers)
    .values({ phone: ME, name: "Sam", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at("2026-11-20", "08:00"), contextStartedAt: at("2026-11-20", "08:00"), ...o })
    .returning();
  await d.insert(plans).values({
    testerId: row!.id,
    goalSlug: "reading",
    status: "locked",
    version: 1,
    step: "10 pages of Dune",
    stepTime: "19:00",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    proof: "photo",
    reason: "Ten pages a night builds the habit.",
    destination: "Finish Dune by New Year's",
    minutes: 20,
    startDate: "2026-11-20",
    commitment: "I'm all in on this",
    lockedAt: at("2026-11-20", "08:30"),
  });
  return row!;
}

const sheet = async (o: { full?: boolean; now?: Date } = {}) =>
  buildStateBlock(await loadCoachState(db, tester, { now: o.now ?? NOW, isFirstText: false }), { full: o.full });

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await activeTester(db);
});

describe("the status sheet after lock (#311)", () => {
  it("keeps the live facts and drops the reference lines; the console's fuller sheet keeps them", async () => {
    await seedStep(db, tester, await seedCommitment(db, tester, at("2026-11-30", "08:00")), THU, ["19:00"], "12 pages of Dune");
    tester = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
    const s = await sheet();
    // #445: today and its step; nothing of the old plan (what they've agreed to is the accountability state).
    expect(s).toContain(`Today: Thu ${THU}.`);
    expect(s).toMatch(/Today's step \[e:\w{8}\]: "12 pages of Dune"\. Verdict: not judged yet\. Logs: none yet\./);
    for (const gone of ["Locked plan", "Streak:", "Yesterday:", "Goal list:", "Goal slugs for choose_goal", "Saved plan answers", "Still open, required", "Time zone:", "Quiet hours:", "Their words when they committed"]) {
      expect(s, gone).not.toContain(gone);
    }
    const full = await sheet({ full: true });
    for (const kept of ["Time zone:", "Quiet hours: 22:00 to 09:00 (default)"]) expect(full, kept).toContain(kept);
  });

  it("an unsettled time zone and quiet hours they chose stay on the sheet", async () => {
    await db.update(testers).set({ timeZoneStatus: "needs_city", quietHoursChosen: true, quietHoursStart: "23:00", quietHoursEnd: "08:00" }).where(eq(testers.id, tester.id));
    tester = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
    const s = await sheet();
    expect(s).toContain("Time zone: possibly outside Eastern");
    expect(s).toContain("Quiet hours: 23:00 to 08:00 (they chose these)");
  });

  // #443: switch_goal retired — goals are shown in the accountability block, not in a tool description.
  it.skip("switch_goal lists the goals (retired)", () => {});
});

describe("planned texts on the sheet (#311)", () => {
  const entry = (o: Partial<typeof scheduleEntries.$inferInsert>) =>
    db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: at("2026-12-04", "09:00"),
      tooLateAt: at("2026-12-04", "12:00"),
      purpose: "Morning kickoff",
      why: "PRIVATE WHY",
      createdBy: "planner",
      createdAt: at(WED, "03:00"),
      updatedAt: at(WED, "03:00"),
      ...o,
    }).returning();

  it("lists pending texts for the next week by day, time and label, never the planner's words", async () => {
    await copyRulesForTester(db, tester.id);
    const kickoff = (await activeRules(db, tester.id)).find((r) => r.title === "kickoff")!;
    await entry({ ruleId: kickoff.id, purpose: "Kickoff: remind them of the 12 pages and the train" });
    await entry({ createdBy: "founder", purpose: "Founder asked ZOH to text about: the marathon", dueAt: at("2026-12-05", "11:00"), tooLateAt: at("2026-12-05", "14:00") });
    await entry({ purpose: "Check in about the book club: ask if Marco came", dueAt: at("2026-12-06", "18:00"), tooLateAt: at("2026-12-06", "21:00") });
    // Not planned any more, or not this week.
    await entry({ purpose: "SENT", status: "sent" });
    await entry({ purpose: "CANCELLED", status: "cancelled" });
    await entry({ purpose: "CLAIMED", status: "claimed" });
    await entry({ purpose: "TOO LATE", dueAt: at(THU, "06:00"), tooLateAt: at(THU, "09:00") });
    await entry({ purpose: "NEXT WEEK", dueAt: at("2026-12-11", "09:00"), tooLateAt: at("2026-12-11", "12:00") });

    const s = await sheet();
    expect(s).toContain(`${PLANNED_HEADER}:\n- Fri 9:00 AM: kickoff\n- Sat 11:00 AM: a text from the team\n- Sun 6:00 PM: Check in about the book club`);
    for (const hidden of ["PRIVATE WHY", "12 pages and the train", "marathon", "Marco", "SENT", "CANCELLED", "CLAIMED", "TOO LATE", "NEXT WEEK"]) expect(s, hidden).not.toContain(hidden);
  });

  it("a text moved by a wake-up shows at its new time on the next sheet", async () => {
    const [row] = await entry({});
    await changeEntry(db, { entryId: row!.id, dueAt: at("2026-12-04", "11:30"), by: "wakeup", reason: "after their flight", now: NOW });
    expect(await sheet()).toContain("- Fri 11:30 AM: Morning kickoff");
  });

  it("a reminder ZOH schedules mid-reply shows on the next sheet, under a header that says it can change them", async () => {
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "manage_schedule", input: { action: "create_reminder", due_at: `${THU}T15:00`, purpose: "Stretch before the run", why: "they asked", reason: "they asked" } }] },
      "Done, I'll text you at 3!",
    );
    await createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }).reply({ tester, turns: [{ role: "user", text: "remind me at 3 to stretch" }], now: NOW });
    const after = JSON.stringify(model.requests.at(-1)!.messages);
    expect(after).toContain(`${PLANNED_HEADER}:\\n- Thu 3:00 PM: Stretch before the run`);
    // #366: where a change goes is said once, with their repeating texts.
    expect(after).toContain(TEXTS_HEADER);
    expect(TEXTS_HEADER).toContain("manage_schedule");
  });

  it("a text they asked for that couldn't go out is listed, so ZOH can be honest about it", async () => {
    await entry({ purpose: "Remind them to stretch", testerAsked: true, status: "missed", dueAt: at(WED, "19:00"), tooLateAt: at(WED, "20:00"), updatedAt: at(WED, "20:00") });
    expect(await sheet()).toContain("Texts they asked for that couldn't go out:\n- Wed 7:00 PM: Remind them to stretch (missed)");
    // After "forget everything", it's forgotten too.
    await db.update(testers).set({ memorySince: at(WED, "21:00") }).where(eq(testers.id, tester.id));
    tester = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
    expect(await sheet()).not.toContain("Remind them to stretch");
  });
});

describe("the person context (#311)", () => {
  it("goes in Yanni's order (brief, coaching, root, goal, step history, days, files, call notes), with nothing from the old plan, no commitment words or root About", async () => {
    const { root } = await ensureRequiredPages(db, tester, NOW);
    await db.update(memoryPages).set({ about: "ROOT ABOUT" }).where(eq(memoryPages.id, root.id));
    const area = await createPage(db, tester.id, { kind: "area", title: "Reading", parentId: root.id }, NOW);
    if (!area.ok) throw new Error(area.error);
    const goal = await createPage(db, tester.id, { kind: "goal", title: "Read more", parentId: area.value.id, goalSlug: "reading" }, NOW);
    if (!goal.ok) throw new Error(goal.error);
    await writeBrief(db, { testerId: tester.id, brief: "Reading on the train is working.", refs: {}, runId: "r", at: at(THU, "03:00") });
    await seedMissedStep(db, tester, await seedCommitment(db, tester, at("2026-11-29", "12:00"), { goalPage: goal.value }), MON);
    await db.insert(memoryDaily).values({ testerId: tester.id, date: WED, summary: "Read on the train." });
    await db.insert(messageRows).values({ direction: "inbound", contactNumber: ME, mediaUrl: "https://cdn.example/p.jpg", mediaContentType: "image/jpeg", createdAt: at(WED, "19:00") });
    await db.insert(onboardingCalls).values({ testerId: tester.id, notes: "Loves sci-fi." });

    const block = await memoryBlock(db, tester, NOW);
    // #445: nothing from the old plan (its destination, its reason, its step path): what they've committed to is the accountability state.
    for (const gone of ["Destination:", "Why this plan", "Step path:", "Current plan", "I'm all in on this", "ROOT ABOUT"]) expect(block, gone).not.toContain(gone);
    const order = [BRIEF_LABEL, "Coaching [coaching]", "[root]", "Read more [goal, focus]", "STEP HISTORY", "RECENT DAYS", "FILES THEY SENT", "FROM THEIR ONBOARDING CALL"].map((h) => block.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("step history: up to 14 judged steps before today, each with its verdict and why, nothing from before 'forget everything'", async () => {
    const c = await seedCommitment(db, tester, at("2026-11-14", "12:00"));
    // Nov 15 to Nov 30, each judged missed the night after.
    for (let i = 0; i < 16; i++) {
      const d = new Date(Date.UTC(2026, 10, 15 + i)).toISOString().slice(0, 10);
      await seedMissedStep(db, tester, c, d, `no reply ${d}`);
    }
    // Today's step is open: it's in the accountability state, not the history.
    await seedStep(db, tester, c, TUE, ["19:00"], "TODAY'S OPEN STEP");
    const block = await memoryBlock(db, tester, at(TUE, "10:00"));
    expect(block).toContain(`- Mon ${MON}, missed: "Read 10 pages (${MON})" (no reply ${MON})`);
    expect(block).toContain("no reply 2026-11-17");
    expect(block).not.toContain("no reply 2026-11-16"); // the 15th back
    expect(block.slice(block.indexOf("STEP HISTORY"))).not.toContain("TODAY'S OPEN STEP");

    await db.update(testers).set({ memorySince: at("2026-11-25", "12:00") }).where(eq(testers.id, tester.id));
    tester = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
    const after = await memoryBlock(db, tester, at(TUE, "10:00"));
    // The day of "forget everything" is left out whole: that morning's words were forgotten too.
    expect(after).toContain("no reply 2026-11-26");
    expect(after).not.toContain("no reply 2026-11-25");
    expect(after).not.toContain("no reply 2026-11-24");
  });

  it("file index: Monday's photo is listed on Thursday and opens; forgotten, deleted and pre-reset files aren't listed", async () => {
    const photo = (content: string, createdAt: Date, o: Partial<typeof messageRows.$inferInsert> = {}) =>
      db.insert(messageRows).values({ direction: "inbound", contactNumber: ME, content, mediaUrl: "https://cdn.example/p.jpg", mediaContentType: "image/jpeg", description: `${content} photo`, createdAt, ...o }).returning();
    const [monday] = await photo("treadmill", at(MON, "19:30"));
    const [forgotten] = await photo("FORGOTTEN", at(TUE, "19:30"));
    await db.insert(memoryForgotten).values({ testerId: tester.id, messageId: forgotten!.id });
    await photo("DELETED", at(WED, "19:30"), { mediaDeletedAt: at(WED, "20:00") });
    await photo("BEFORE RESET", at("2026-11-19", "19:30"));

    const block = await memoryBlock(db, tester, NOW);
    expect(block).toContain(`FILES THEY SENT (newest first; open_file with the m: ref to see one again)\n- ${messageRef(monday!.id)} Mon ${MON} photo: treadmill photo`);
    for (const hidden of ["FORGOTTEN", "DELETED", "BEFORE RESET"]) expect(block).not.toContain(hidden);
    const opened = await runMemoryTool(db, tester, "open_file", { ref: messageRef(monday!.id) }, { at: NOW, budget: { lookups: 0, searches: 0 }, checker: new FakeClaudeModel("SAFE") });
    expect(opened.ok).toBe(true);
  });

  it("a brief from before 'forget everything' isn't shown", async () => {
    await writeBrief(db, { testerId: tester.id, brief: "OLD BRIEF", refs: {}, runId: "r", at: at(WED, "03:00") });
    await db.update(testers).set({ memorySince: at(WED, "12:00") }).where(eq(testers.id, tester.id));
    tester = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
    expect(await memoryBlock(db, tester, NOW)).not.toContain("OLD BRIEF");
    expect((await db.select().from(plannerBriefs)).length).toBe(1);
  });

  it("a reply and a text ZOH starts at the same moment read the same person context; the started text's goal has no brief", async () => {
    await writeBrief(db, { testerId: tester.id, brief: "Train reading is working.", refs: {}, runId: "r", at: at(THU, "03:00") });
    const model = new FakeClaudeModel("Hey Sam!");
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({ tester, turns: [{ role: "user", text: "hey" }], now: NOW });
    await coach.startText!({ tester, turns: [], now: NOW, moment: "checkin", goal: "Purpose: Check-in", wakeUp: true });
    expect(model.memoryOf(0)).toContain("Train reading is working.");
    expect(model.memoryOf(-1)).toBe(model.memoryOf(0));
    expect(JSON.stringify(model.requests.at(-1)!.messages)).not.toContain("Situation brief");
  });

  it("every reply's core has the one precedence line, newest texts first; a request uses at most 5 cache breakpoints", async () => {
    expect(instructionsFor([]).core).toContain("Newer and more direct wins: their newest texts > the STATE > Current priorities > the person card > the rest of memory > the planner's account");
    const model = new FakeClaudeModel("Hey!");
    await createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }).reply({ tester, turns: [{ role: "user", text: "hey" }], now: NOW });
    const req = model.requests[0]!;
    const marked = req.system.filter((b) => "cache_control" in b && b.cache_control).length + (req.cacheLast ? 1 : 0);
    expect(marked).toBeLessThanOrEqual(5); // #443: +1 for the accountability block
  });
});

describe("memory lookups (#311)", () => {
  it(`${MAX_SEARCHES} searches a reply, then refused; ${MAX_LOOKUPS} lookups in all`, async () => {
    const budget = { lookups: 0, searches: 0 };
    const run = (name: string, input: object) => runMemoryTool(db, tester, name, input, { at: NOW, budget, checker: new FakeClaudeModel("SAFE") });
    for (let i = 0; i < 4; i++) expect((await run("search_memory", { query: `dune ${i}` })).ok).toBe(true);
    expect(await run("search_memory", { query: "dune 5" })).toMatchObject({ ok: false });
    const { root } = await ensureRequiredPages(db, tester, NOW);
    const page = `p:${root.id.slice(0, 8)}`;
    for (let i = 0; i < 3; i++) expect((await run("open_pages", { pages: [page] })).ok).toBe(true);
    expect(await run("open_pages", { pages: [page] })).toMatchObject({ ok: false });
  });
});

describe("the person context's size is kept with the reply (#311)", () => {
  let t: TestApp;
  afterEach(async () => {
    await t.close();
  });

  it("an answered text records how big the person context was, with no alert", async () => {
    let coach: Replier | undefined;
    const replier: Replier = {
      reply: (r) => coach!.reply(r),
      check: () => coach!.check(),
      startText: (r) => coach!.startText!(r),
    };
    t = await makeApp({ replier });
    coach = createCoach({ db: t.db, model: new FakeClaudeModel("Nice!"), checker: new FakeClaudeModel("SAFE") });
    await activeTester(t.db, { consentAt: new Date(Date.now() - 86_400_000), contextStartedAt: new Date(Date.now() - 86_400_000) });
    await postWebhook(t, inboundEvent({ content: "hey" }));
    await t.queue.idle();
    const [inbound] = await t.db.select().from(messageRows).where(eq(messageRows.direction, "inbound"));
    expect(Number(inbound!.timings.memory_chars)).toBeGreaterThan(0);
    expect(t.sendblue.calls.filter((c) => c.kind === "send")).toHaveLength(1);
  });
});

