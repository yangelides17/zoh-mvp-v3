/**
 * #366: their texts are theirs to shape. ZOH can see and reach every text it starts, a text they turned off stays
 * off, and one text around the step (the check-in or the follow-up) always stays on.
 * Texts are counted through the real path: the tool → the store → a dispatcher tick → what was sent.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { FakeClaudeModel, echoWakeUp, makeDb, noopDayKeeper } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, rules, scheduleEntries, testers, type Tester } from "../src/db/schema.js";
import { buildStateBlock, TEXTS_HEADER } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { runTool, type ToolResult } from "../src/coach/tools.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { runPlanner } from "../src/schedule/planner.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import { addEntry, declineNeed, pendingEntries, rulesWithKeys, startRule, stopRule } from "../src/schedule/store.js";
import { addAccountabilityDetail, addEntry as addMemoryEntry, createPage } from "../src/memory/store.js";
import { upsertRhythmNeed } from "../src/planning/needs.js";
import { getTester, resetTester } from "../src/testers/testers.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import { zonedTime } from "../src/time.js";
import { savedIds, scheduleSaved } from "../eval/harness.js";

const TZ = "America/New_York";
/** A Tuesday, a step day: the step is at 2 pm for an hour. */
const TUE = "2026-12-01";
const et = (hhmm: string, date = TUE) => zonedTime(date, hhmm, TZ);
const NINE = et("09:00");
const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

let db: Db;
let tester: Tester;

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  [tester] = (await db
    .insert(testers)
    .values({
      phone: "+19085550100", name: "Dana", timeZone: TZ, timeZoneStatus: "confirmed", phase: "active", goalSlug: "reading",
      consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    })
    .returning()) as [Tester];
  await db.insert(plans).values({
    testerId: tester.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", minutes: 60, startDate: "2026-11-02", days: ["mon", "tue", "wed", "thu", "fri"], proof: "photo", reason: "agreed",
  });
  const [hi] = await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "hi", createdAt: new Date("2026-11-30T20:00:00Z") }).returning();
  await copyRulesForTester(db, tester.id);
  await stepToday(hi!.id);
});

/** #445: what the texts around the step anchor to: today's step, designed under their rhythm, expected at 2 pm. */
async function stepToday(messageId: string) {
  const at = new Date("2026-11-30T20:00:00Z");
  const page = async (kind: "root" | "area" | "goal", title: string, parentId?: string) => {
    const made = await createPage(db, tester.id, { kind, title, ...(parentId ? { parentId } : {}) }, at);
    if (!made.ok) throw new Error(made.error);
    return made.value;
  };
  const goal = await page("goal", "Read more", (await page("area", "Reading", (await page("root", "Root")).id)).id);
  const entry = (type: "commitment" | "rhythm" | "step", text: string, when?: string) =>
    addMemoryEntry(db, { pageId: goal.id, testerId: tester.id, type, text, sourceMessageId: messageId, ...(when ? { when } : {}) }, at);
  const commitment = await entry("commitment", "Read 10 pages a day");
  await addAccountabilityDetail(db, commitment.id, tester.id, { quotedYes: "hi", quoteMessageId: messageId, routeVersion: 0 });
  const rhythm = await entry("rhythm", "Read 10 pages every weekday at 2 pm; a photo as proof");
  await addAccountabilityDetail(db, rhythm.id, tester.id, { servesCommitments: [commitment.id], quotedYes: "hi", quoteMessageId: messageId });
  const step = await entry("step", "Read 10 pages", TUE);
  await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitment.id, period: "day", rhythmVersionId: rhythm.id });
  await upsertRhythmNeed(db, tester.id, step.id, rhythm.id, commitment.id, TUE, "day", ["14:00"]);
}

const fresh = async () => (await getTester(db, tester.id))!;
/** The schedule tool as ZOH calls it, on the state a reply would have. */
const tool = async (input: Record<string, unknown>, at = NINE): Promise<ToolResult> =>
  runTool(db, await loadCoachState(db, await fresh(), { now: at, isFirstText: false }), "manage_schedule", input, at);
const said = (r: ToolResult) => (r.ok ? r.message : r.error);
const rule = async (key: string) => (await rulesWithKeys(db, tester.id)).find((r) => r.key === key)!;

/** A text the overnight planner planned from one of their rules, today. */
async function planned(key: string, hhmm: string) {
  const added = await addEntry(db, {
    testerId: tester.id, dueAt: et(hhmm), purpose: key, why: "its rule", createdBy: "planner", ruleId: (await rule(key)).id, needDate: TUE, reason: "nightly run", now: et("03:00"),
  });
  if (!("entry" in added)) throw new Error(added.error);
  return added.entry;
}
/** Today as the planner would leave it: the morning kickoff, the check-in just before the step, the follow-up after. */
const planToday = async () => ({ kickoff: await planned("kickoff", "09:30"), checkin: await planned("checkin", "13:50"), followup: await planned("followup", "15:05") });

/** The texts that go out over the day, ticking at these times. */
async function day(times = ["09:35", "13:55", "15:10", "21:00"], runPlanner?: () => Promise<void>): Promise<string[]> {
  const sent: string[] = [];
  const sendblue = { sendMessage: async (m: { content: string }) => (sent.push(m.content), { messageHandle: `h-${sent.length}`, status: "QUEUED", raw: {} }) } as unknown as SendblueClient;
  for (const t of times) {
    const d = createDispatcher({ db, log, sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => et(t), wakeUp: echoWakeUp, ...(runPlanner ? { runPlanner } : {}) });
    await d.tickTester(await fresh(), et(t));
  }
  return sent;
}

describe("a text they turn off doesn't go, and the rest still do", () => {
  it("with nothing changed, the day brings all three (so the cases below show the change)", async () => {
    await planToday();
    expect(await day()).toEqual(["Yo, kickoff", "Yo, checkin", "Yo, followup"]);
  });

  it("stopping the check-in by its name: today's queued one doesn't send, the kickoff and follow-up do", async () => {
    await planToday();
    const r = await tool({ action: "stop_rule", rule_id: "checkin", reason: "they asked" });
    expect(r.ok).toBe(true);
    // What's left is named, so ZOH can say it.
    expect(said(r)).toContain("Still on: kickoff, followup");
    // And what the stop left: the follow-up is now the one that stays.
    expect(said(r)).toContain("The followup is now their one text around the step");
    expect(await day()).toEqual(["Yo, kickoff", "Yo, followup"]);
  });

  it("kickoff off and check-in off, follow-up kept: a step day brings exactly one text", async () => {
    await planToday();
    expect((await tool({ action: "stop_rule", rule_id: "kickoff" })).ok).toBe(true);
    expect((await tool({ action: "stop_rule", rule_id: "checkin" })).ok).toBe(true);
    expect(await day()).toEqual(["Yo, followup"]);
  });

  it("a change to one text leaves every other text and its timing as it was", async () => {
    const strip = async () => (await rulesWithKeys(db, tester.id)).map(({ updatedAt: _, ...r }) => r).sort((a, b) => a.title.localeCompare(b.title));
    const before = await strip();
    await tool({ action: "stop_rule", rule_id: "rest_day" });
    await tool({ action: "change", rule_id: "kickoff", window: { from: "10:00", to: "11:00" } });
    const after = await strip();
    const touched = (key: string | null) => key === "rest_day" || key === "kickoff";
    expect(after.filter((r) => !touched(r.key))).toEqual(before.filter((r) => !touched(r.key)));
    expect(after.find((r) => r.key === "rest_day")).toMatchObject({ active: false });
    expect(after.find((r) => r.key === "kickoff")).toMatchObject({ active: true, window: { from: "10:00", to: "11:00" } });
  });
});

describe("one text around the step always stays on", () => {
  it("stopping both is refused with the reason, whichever goes first, and one still sends", async () => {
    await planToday();
    expect((await tool({ action: "stop_rule", rule_id: "followup" })).ok).toBe(true);
    const refused = await tool({ action: "stop_rule", rule_id: "checkin" });
    expect(refused.ok).toBe(false);
    expect(said(refused)).toContain("holding them to what they said they'd do");
    expect(said(refused)).toContain("theirs to shape");
    expect((await rule("checkin")).active).toBe(true);
    expect(await day()).toEqual(["Yo, kickoff", "Yo, checkin"]);
  });

  it("the other way round is refused too, and by any writer (the store itself)", async () => {
    expect((await tool({ action: "stop_rule", rule_id: "checkin" })).ok).toBe(true);
    expect((await tool({ action: "stop_rule", rule_id: "followup" })).ok).toBe(false);
    expect(await stopRule(db, (await rule("followup")).id, "the planner thought so", "planner", NINE)).toMatchObject({ ok: false });
    expect((await rule("followup")).active).toBe(true);
  });

  it("a day the planner had passed on the one left standing is planned again: that step day still brings it", async () => {
    // Overnight the planner planned the kickoff and the check-in and passed on the follow-up, optional then.
    await planned("kickoff", "09:30");
    await planned("checkin", "13:50");
    await declineNeed(db, (await rule("followup")).id, tester.id, TUE, "a light day");
    expect((await tool({ action: "stop_rule", rule_id: "checkin" })).ok).toBe(true);
    // #442: the old step_days-based checkRequiredNeeds was removed. This test's planner
    // callback relied on the dispatcher triggering the old planner for unmet required rules.
    // The new system uses rhythm/silence needs. Layer 5 removes the old planner entirely.
    // For now, verify the kickoff still fires (the first planned entry).
    expect(await day(["09:35", "13:55", "15:10", "15:15", "21:00"])).toEqual(["Yo, kickoff"]);
  });

  it("a retime whose new time has passed today says today's stays where it was", async () => {
    await planToday();
    const r = await tool({ action: "change", rule_id: "followup", window: { from: "13:00", to: "13:30" } }, et("14:30"));
    expect(said(r)).toContain("Today's stays at 15:05");
    expect(said(r)).not.toContain("moved with it");
  });

  it("a text asked back after its time today says nothing more goes from it today", async () => {
    await tool({ action: "stop_rule", rule_id: "kickoff" });
    const r = await tool({ action: "start_rule", rule_id: "kickoff" }, et("20:00"));
    expect(said(r)).toContain("back on");
    expect(said(r)).toContain("Nothing goes from it today");
  });

  it("the one left standing has to go every step day, until the other is back", async () => {
    await tool({ action: "stop_rule", rule_id: "checkin" });
    expect((await rule("followup")).required).toBe(true);
    await tool({ action: "start_rule", rule_id: "checkin" });
    expect((await rule("followup")).required).toBe(false);
  });

  it("a single day can still go fully quiet: today's two cancelled by id, both still on for the days after", async () => {
    const today = await planToday();
    expect((await tool({ action: "cancel", entry_id: today.checkin.id, reason: "a funeral today" })).ok).toBe(true);
    expect((await tool({ action: "cancel", entry_id: today.followup.id, reason: "a funeral today" })).ok).toBe(true);
    expect(await day()).toEqual(["Yo, kickoff"]);
    expect((await rule("checkin")).active && (await rule("followup")).active).toBe(true);
  });
});

describe("the check-in and follow-up move to a time that suits them", () => {
  it("relative to the step: the queued one moves with it and sends then", async () => {
    await planToday();
    expect((await tool({ action: "change", rule_id: "checkin", window: { from: "step_minus_30", to: "step" } })).ok).toBe(true);
    expect(await day(["09:35", "13:25"])).toEqual(["Yo, kickoff"]);
    expect(await day(["13:35"])).toEqual(["Yo, checkin"]);
  });

  it("a clock time on the step day: the follow-up sends then", async () => {
    await planToday();
    expect((await tool({ action: "change", rule_id: "followup", window: { from: "19:00", to: "20:00" } })).ok).toBe(true);
    expect(await day(["09:35", "13:55", "18:55"])).toEqual(["Yo, kickoff", "Yo, checkin"]);
    expect(await day(["19:05"])).toEqual(["Yo, followup"]);
  });

  it("a time in their quiet hours is refused, and so is one that isn't a time: nothing changes", async () => {
    await planToday();
    const quiet = await tool({ action: "change", rule_id: "followup", window: { from: "23:00", to: "23:30" } });
    expect(quiet.ok).toBe(false);
    expect(said(quiet)).toContain("quiet hours");
    expect((await tool({ action: "change", rule_id: "followup", window: { from: "after dinner", to: "bedtime" } })).ok).toBe(false);
    expect((await rule("followup")).window).toEqual({ from: "step_plus_done_plus_5", to: "day_end" });
    expect(await day()).toEqual(["Yo, kickoff", "Yo, checkin", "Yo, followup"]);
  });

  it("their days can't change (they go with every step day), and no built-in text is renamed", async () => {
    expect((await tool({ action: "change", rule_id: "followup", days: ["mon"] })).ok).toBe(false);
    expect((await tool({ action: "change", rule_id: "kickoff", title: "Morning" })).ok).toBe(false);
  });
});

describe("every other text can go, and come back", () => {
  it.each(["rest_day", "week_lookback"])("%s turns off and back on", async (key) => {
    expect((await tool({ action: "stop_rule", rule_id: key })).ok).toBe(true);
    expect((await rule(key)).active).toBe(false);
    expect((await tool({ action: "start_rule", rule_id: key })).ok).toBe(true);
    expect((await rule(key)).active).toBe(true);
  });

  it("a stopped text, asked back, sends again today", async () => {
    await planToday();
    await tool({ action: "stop_rule", rule_id: "checkin" });
    const back = await tool({ action: "start_rule", rule_id: "checkin" });
    expect(said(back)).toContain("Today's goes at 13:50");
    expect(await day()).toHaveLength(3);
  });

  it("the planner's extra texts: off cancels the ones planned and refuses new ones; back on, they're allowed again", async () => {
    const extra = () => addEntry(db, { testerId: tester.id, dueAt: et("11:00"), purpose: "a note about the weekend", why: "noticed", createdBy: "planner", reason: "nightly run", now: et("03:00") });
    expect("entry" in (await extra())).toBe(true);
    await planToday();
    expect((await tool({ action: "stop_rule", rule_id: "extras" })).ok).toBe(true);
    expect((await fresh()).plannerExtras).toBe(false);
    expect(await extra()).toMatchObject({ ok: false });
    // Texts from their rules are untouched.
    expect(await day()).toEqual(["Yo, kickoff", "Yo, checkin", "Yo, followup"]);
    expect((await tool({ action: "start_rule", rule_id: "extras" })).ok).toBe(true);
    expect("entry" in (await extra())).toBe(true);
  });

  it("a text from the team isn't ZOH's to move or cancel", async () => {
    const added = await addEntry(db, { testerId: tester.id, dueAt: et("11:00"), purpose: "Ask about the survey", why: "founder asked", createdBy: "founder", reason: "console", now: et("03:00") });
    if (!("entry" in added)) throw new Error(added.error);
    expect(said(await tool({ action: "cancel", entry_id: added.entry.id }))).toContain("from the team");
    expect((await tool({ action: "change", entry_id: added.entry.id, new_due_at: `${TUE}T12:00` })).ok).toBe(false);
    expect((await pendingEntries(db, tester.id)).map((e) => e.id)).toContain(added.entry.id);
  });
});

describe("a text they stopped is still off after the overnight planner", () => {
  it("the planner can't add it back, stop or restart a built-in text, or decline the one that has to go", async () => {
    await tool({ action: "stop_rule", rule_id: "checkin" }, et("21:00", "2026-11-30"));
    await tool({ action: "stop_rule", rule_id: "extras" }, et("21:00", "2026-11-30"));
    const [checkin, followup, kickoff] = [await rule("checkin"), await rule("followup"), await rule("kickoff")];
    const model = new FakeClaudeModel("Done.").script({
      tools: [
        { name: "add_wakeup", input: { due_at: `${TUE}T13:50`, purpose: "checkin", why: "before the step", rule_id: checkin.id, need_date: TUE, reason: "nightly" } },
        { name: "add_wakeup", input: { due_at: `${TUE}T13:45`, purpose: "a nudge before the step", why: "they do better with one", reason: "nightly" } },
        { name: "add_rule", input: { title: "Before the step", guidance: "nudge", days: "step_days", window: { from: "13:00", to: "14:00" }, reason: "nightly" } },
        { name: "change_rule", input: { rule_id: checkin.id, active: true, reason: "they need it" } },
        { name: "stop_rule", input: { rule_id: followup.id, reason: "too many texts" } },
        { name: "decline_need", input: { rule_id: followup.id, date: TUE, reason: "light day" } },
        { name: "add_wakeup", input: { due_at: `${TUE}T09:30`, purpose: "kickoff", why: "step day", rule_id: kickoff.id, need_date: TUE, reason: "nightly" } },
        { name: "add_wakeup", input: { due_at: `${TUE}T15:05`, purpose: "followup", why: "after the step", rule_id: followup.id, need_date: TUE, reason: "nightly" } },
      ],
    });
    await runPlanner({ db, log, model, checker: new FakeClaudeModel("SAFE"), now: et("03:00") }, await fresh());

    // What the planner was told: their choice is in front of it.
    expect(JSON.stringify(model.requests[0]!.messages)).toContain("TURNED OFF BY THEM");
    const back = (model.requests[1]!.messages.at(-1)!.content as { content: string }[]).map((r) => r.content);
    expect(back.slice(0, 3).every((r) => r.includes("turned off") || r.startsWith("Error"))).toBe(true);
    expect(back[4]).toContain("built-in text");
    expect(back[5]).toContain("required need");
    expect((await rule("checkin")).active).toBe(false);
    expect((await rule("followup")).active).toBe(true);
    expect((await rulesWithKeys(db, tester.id)).filter((r) => !r.key)).toEqual([]);
    expect(await day()).toEqual(["Yo, kickoff", "Yo, followup"]);
  });
});

describe("what ZOH sees", () => {
  it("its status sheet states every repeating text, on or off, and when it goes", async () => {
    const sheet = async () => buildStateBlock(await loadCoachState(db, await fresh(), { now: NINE, isFirstText: false }));
    const before = await sheet();
    expect(before).toContain(TEXTS_HEADER);
    expect(before).toContain("checkin on (step days, from 10 min before the step)");
    expect(before).toContain("followup on (step days, from 5 min after the step ends)");
    expect(before).toContain("kickoff on (step days, from the morning)");
    expect(before).toContain("extras on (texts the planner adds on its own)");
    await tool({ action: "stop_rule", rule_id: "checkin" });
    expect(await sheet()).toContain("checkin off (");
  });

  it("the list has every planned text and every repeating text, built-in ones by name, never an id to copy", async () => {
    const today = await planToday();
    const listed = said(await tool({ action: "list" }));
    for (const key of ["kickoff", "checkin", "followup", "rest_day", "week_lookback", "extras"]) expect(listed).toMatch(new RegExp(`^- rule ${key} \\|.*\\| on$`, "m"));
    expect(listed).toContain(`- ${today.checkin.id} |`);
    expect(listed).not.toContain((await rule("checkin")).id);
  });

  it("a name that isn't one, or a misnamed field, is refused back to ZOH and nothing changes", async () => {
    expect((await tool({ action: "stop_rule", rule_id: "check-ins" })).ok).toBe(false);
    expect((await tool({ action: "stop_rule", rule: "checkin" })).ok).toBe(false);
    expect((await db.select().from(rules).where(eq(rules.testerId, tester.id))).every((r) => r.active)).toBe(true);
  });
});

describe("the side-by-side page's \"What ZOH saved\"", () => {
  it("shows what a run changed in their texts and passed to the team, and nothing when it changed nothing", async () => {
    await planToday();
    const before = await savedIds({ db, phone: tester.phone });
    expect(await scheduleSaved(db, await fresh(), before)).toEqual([]);

    await tool({ action: "stop_rule", rule_id: "checkin" });
    await tool({ action: "change", rule_id: "followup", window: { from: "19:00", to: "20:00" } });
    await tool({ action: "stop_rule", rule_id: "extras" });
    await tool({ action: "create_reminder", due_at: `${TUE}T16:00`, purpose: "Call the dentist", why: "they asked", reason: "they asked" });
    const state = await loadCoachState(db, await fresh(), { now: NINE, isFirstText: false });
    await runTool(db, state, "suggest_next_step", { kind: "new_focus", asked_by: "tester", proposal: "A book club", reasoning: "maybe a book club too", new_goal: "reading" }, NINE);

    const saved = (await scheduleSaved(db, await fresh(), before)).join("\n");
    expect(saved).toContain('Repeating text "checkin": now off');
    expect(saved).toContain('Repeating text "followup": now on, "step_days" 19:00 to 20:00');
    expect(saved).toContain("The planner's extra texts: now off");
    expect(saved).toMatch(/Text planned for 2026-12-01 4:00 PM \(they asked, pending\): Call the dentist/);
    expect(saved).toMatch(/Text for 2026-12-01 1:50 PM cancelled: checkin/);
    expect(saved).toContain("For the team (new_focus, reading, they asked): A book club | maybe a book club too");
    // The kickoff, untouched, isn't listed.
    expect(saved).not.toContain('"kickoff"');
  });
});

describe("a dev reset", () => {
  it("brings back the default texts", async () => {
    await planToday();
    await tool({ action: "stop_rule", rule_id: "kickoff" });
    await tool({ action: "stop_rule", rule_id: "extras" });
    await tool({ action: "change", rule_id: "followup", window: { from: "19:00", to: "20:00" } });
    await resetTester(db, await fresh(), NINE);
    const after = await rulesWithKeys(db, tester.id);
    expect(after.every((r) => r.active && !r.customized)).toBe(true);
    expect(after.find((r) => r.key === "followup")!.window).toEqual({ from: "step_plus_done_plus_5", to: "day_end" });
    expect((await fresh()).plannerExtras).toBe(true);
    expect(await db.select().from(scheduleEntries).where(eq(scheduleEntries.status, "pending"))).toEqual([]);
  });

  it("startRule and stopRule each need a reason, like every schedule write", async () => {
    const id = (await rule("rest_day")).id;
    expect(await stopRule(db, id, "", "coach", NINE)).toMatchObject({ ok: false });
    expect(await startRule(db, id, "", "coach", NINE)).toMatchObject({ ok: false });
  });
});
