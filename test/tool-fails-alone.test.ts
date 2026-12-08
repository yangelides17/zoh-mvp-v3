import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createCoach, TOOL_BROKE } from "../src/coach/coach.js";
import { consoleMessages, messages, plans, scheduleEntries, stepDays, testers, type Tester } from "../src/db/schema.js";
import { SYSTEM_DOWN_REPLY } from "../src/pipeline/inbound.js";
import { activeRules, addEntry, pendingEntries } from "../src/schedule/store.js";
import { setFocusGoal } from "../src/testers/goals.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, postWebhook, type TestApp } from "./helpers.js";

/**
 * #386: a tool that breaks mid-reply fails alone. The break here is a real database error: a trigger that
 * rejects moving a reminder, so every other write goes through as usual.
 */

const TZ = "America/New_York";
const SUN = "2026-11-01";
const MON = "2026-11-02";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const NOW = at(MON, "19:21");

let t: TestApp;
let client: PGlite;
let model: FakeClaudeModel;
let tester: Tester;
/** The reminder they asked for earlier, at 8 pm: the one a move breaks on. */
let reminderId: string;

async function text(content: string) {
  // Sent on the test's Monday, so typed proof counts as written that day.
  const res = await postWebhook(t, inboundEvent({ content, from_number: ME, number: ME, date_sent: NOW.toISOString() }));
  expect(res.statusCode).toBe(200);
  await t.queue.idle();
}
const sent = () => t.sendblue.sends.map((s) => s.content);
const move = () => ({ name: "manage_schedule", input: { action: "change", entry_id: reminderId, new_due_at: `${MON}T20:30`, reason: "they asked" } });
const reminder = async () => (await t.db.select().from(scheduleEntries).where(eq(scheduleEntries.id, reminderId)))[0]!;

beforeEach(async () => {
  const handle = await makeDb();
  client = handle.client;
  model = new FakeClaudeModel();
  t = await makeApp({ replier: createCoach({ db: handle.db, model }), now: () => NOW });
  [tester] = (await t.db
    .insert(testers)
    .values({ phone: ME, name: "Sam", goalSlug: "exercise", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at(SUN, "10:00"), contextStartedAt: at(SUN, "10:00") })
    .returning()) as [Tester];
  await t.db.insert(plans).values({
    testerId: tester.id,
    goalSlug: "exercise",
    status: "locked",
    version: 1,
    step: "Write the opener of the cover letter",
    stepTime: "19:00",
    days: ["mon", "wed", "fri"],
    proof: "screenshot",
    reason: "One paragraph a day.",
    minutes: 20,
    startDate: MON,
    commitment: "I'm in",
    lockedAt: at(SUN, "12:00"),
  });
  await setFocusGoal(t.db, tester.id, "exercise", at(SUN, "12:00"), "remove");
  const added = await addEntry(t.db, {
    testerId: tester.id,
    dueAt: at(MON, "20:00"),
    tooLateAt: at(MON, "22:00"),
    purpose: "Remind Sam to open the draft",
    why: "tester asked",
    testerAsked: true,
    createdBy: "coach",
    reason: "tester asked",
    now: at(MON, "12:00"),
  });
  if (!("entry" in added)) throw new Error("the reminder wasn't saved");
  reminderId = added.entry.id;
  await client.exec(`
    create or replace function reject_move() returns trigger language plpgsql as $$ begin raise exception 'the database said no'; end $$;
    create trigger reject_move before update of due_at on schedule_entries for each row execute function reject_move();
  `);
});
afterEach(async () => {
  await t.close();
  // The database is shared by the file's tests: the trigger goes with the test that made it.
  await client.exec("drop trigger if exists reject_move on schedule_entries; drop function if exists reject_move();");
});

describe("a tool that breaks mid-reply fails alone (#386)", () => {
  it("they get the coach's reply, not the system-down text; what else the reply did is saved; the founders hear", async () => {
    model.script(
      { tools: [move(), { name: "manage_schedule", input: { action: "create_reminder", due_at: `${MON}T21:00`, purpose: "Stretch", why: "they asked", reason: "they asked" } }] },
      "I couldn't move the 8 pm one, sorry. The 9 pm stretch reminder is set.",
    );
    await text("move my reminder to 8:30, and remind me at 9 to stretch");

    // One text, the coach's own, from one pass: nothing was started over.
    expect(sent()).toEqual(["I couldn't move the 8 pm one, sorry. The 9 pm stretch reminder is set."]);
    expect(model.requests).toHaveLength(2);
    // The coach was told that one action didn't finish.
    const results = JSON.stringify(model.requests[1]!.messages);
    expect(results).toContain(TOOL_BROKE);
    // The reminder didn't move, and the one made after the break is there.
    expect((await reminder()).dueAt).toEqual(at(MON, "20:00"));
    expect((await pendingEntries(t.db, tester.id)).map((e) => e.purpose).sort()).toEqual(["Remind Sam to open the draft", "Stretch"]);
    // Kept with their text, and one alert for the founders.
    const [inbound] = await t.db.select().from(messages).where(eq(messages.direction, "inbound"));
    expect(inbound).toMatchObject({ status: "REPLIED_WITH_ERRORS", error: expect.stringContaining("tool manage_schedule: ") });
    expect(inbound!.error).toContain("the database said no");
    expect(inbound!.error).not.toContain("claude (attempt");
    const alerts = await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.topic, "failure")));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.body).toContain("manage_schedule");
  });

  it("an id that matches nothing is no break: the coach is told so, they get its reply, and no alert is raised", async () => {
    // The shortened id ZOH was once shown, which the database rejected (staging, Dec 7).
    model.script(
      { tools: [{ name: "manage_schedule", input: { action: "change", entry_id: reminderId.slice(0, 8), new_due_at: `${MON}T20:30`, reason: "they asked" } }] },
      "I can't find that reminder. Want me to set a new one for 8:30?",
    );
    await text("move my reminder to 8:30");

    expect(sent()).toEqual(["I can't find that reminder. Want me to set a new one for 8:30?"]);
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("No pending reminder with that id");
    expect((await reminder()).dueAt).toEqual(at(MON, "20:00"));
    const [inbound] = await t.db.select().from(messages).where(eq(messages.direction, "inbound"));
    expect(inbound).toMatchObject({ status: "REPLIED", error: null });
    expect(await t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "failure"))).toHaveLength(0);
  });

  it("a failed move, then a daily reminder: one repeating text and its first entry, and no system-down text", async () => {
    model.script({ tools: [move()] }, "I couldn't move it, something broke on my side.");
    await text("move my reminder to 8:30");
    // The move is tried again alongside the new ask, as it was on staging.
    model.script(
      { tools: [move(), { name: "manage_schedule", input: { action: "create_rule", title: "Noon stretch", guidance: "Remind them to stretch", days: "every_day", window: { from: "12:00", to: "12:30" }, reason: "they asked" } }] },
      "Noon every day, set.",
    );
    await text("remind me every day at noon to stretch");

    expect(sent()).toEqual(["I couldn't move it, something broke on my side.", "Noon every day, set."]);
    expect(sent()).not.toContain(SYSTEM_DOWN_REPLY);
    const rules = (await activeRules(t.db, tester.id)).filter((r) => r.title === "Noon stretch");
    expect(rules).toHaveLength(1);
    expect((await pendingEntries(t.db, tester.id)).filter((e) => e.ruleId === rules[0]!.id)).toHaveLength(1);
  });

  it("a failed move, then valid proof: the step is marked done once, and no system-down text", async () => {
    const opener = "For three years I've been the person my team calls when the numbers don't add up.";
    model.script({ tools: [move()] }, "I couldn't move it, something broke on my side.");
    await text("move my reminder to 8:30");
    model.script(
      { tools: [move(), { name: "mark_step_done", input: { how: "full", proof: "plausible", seen: opener, text_proof: true } }] },
      "That opener lands. How did writing it feel?",
    );
    await text(`ok here's the opener: "${opener}"`);

    expect(sent()).toEqual(["I couldn't move it, something broke on my side.", "That opener lands. How did writing it feel?"]);
    const days = await t.db.select().from(stepDays).where(eq(stepDays.testerId, tester.id));
    expect(days.filter((d) => d.status === "done").map((d) => d.date)).toEqual([MON]);
    // Two calls for the first text, two for the second: the proof's reply ran once.
    expect(model.requests).toHaveLength(4);
  });
});
