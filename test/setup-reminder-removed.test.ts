/**
 * #384: the evening-before setup reminder is no longer a default. Startup removes the default, every tester's copy
 * of it and the setup texts already queued; a reminder the tester asked for is untouched.
 * The send case runs the real path: startup sync → dispatcher tick → wake-up → the coach (a scripted model) → send.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { FakeClaudeModel, makeDb, noopDayKeeper } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, ruleDefaults, rules, scheduleEntries, scheduleEvents, testers, type Tester } from "../src/db/schema.js";
import { addEntry } from "../src/schedule/store.js";
import { createCoach } from "../src/coach/coach.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import { needsForDays, type StepSchedule } from "../src/schedule/needs.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";

let db: Db;
let tester: Tester;
let model: FakeClaudeModel;
let sent: string[];
const now = new Date("2026-12-07T23:30:00Z"); // Mon 6:30 pm ET, the evening before a step day

const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

async function tick(at = now): Promise<void> {
  const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
  const sendblue = {
    sendMessage: async (m: { content: string }) => {
      sent.push(m.content);
      return { messageHandle: `handle-${sent.length}`, status: "QUEUED", raw: {} };
    },
  } as unknown as SendblueClient;
  const d = createDispatcher({ db, log, sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => at, wakeUp: createWakeUpFn({ db, log, replier: coach }) });
  await d.tickTester(tester, at);
}

/** What the database held before this change: the default and one tester's copy of it, as the old startup stored them. */
async function oldSetupRule(testerId: string, customized = false): Promise<string> {
  let [def] = await db.select().from(ruleDefaults).where(eq(ruleDefaults.title, "setup_reminder"));
  if (!def) {
    [def] = await db.insert(ruleDefaults).values({
      title: "setup_reminder", guidance: "The evening before a step that needs setting up: remind them to do the setup tonight.",
      days: "eve_of_step_days", window: { from: "18:00", to: "day_end" }, required: false, phase: "active", version: 1,
    }).returning();
  }
  const [copy] = await db.insert(rules).values({
    testerId, defaultId: def!.id, defaultVersion: 1, customized, title: "setup_reminder", guidance: def!.guidance,
    days: "eve_of_step_days", window: customized ? { from: "19:00", to: "day_end" } : { from: "18:00", to: "day_end" },
    required: false, phase: "active", active: true,
  }).returning();
  return copy!.id;
}

async function queue(overrides: { purpose: string; ruleId?: string; needDate?: string; testerAsked?: boolean; createdBy: "planner" | "coach" }): Promise<string> {
  const added = await addEntry(db, {
    testerId: tester.id, dueAt: new Date(now.getTime() - 60_000), tooLateAt: new Date(now.getTime() + 2 * 60 * 60_000),
    why: "Tomorrow is a step day", reason: "Planned ahead", now: new Date(now.getTime() - 20 * 60 * 60_000), ...overrides,
  });
  if (!("entry" in added)) throw new Error(`entry not added: ${JSON.stringify(added)}`);
  return added.entry.id;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  model = new FakeClaudeModel("no decision");
  sent = [];
  [tester] = await db.insert(testers).values({
    phone: "+19085550100", name: "Alex", timeZone: "America/New_York", timeZoneStatus: "confirmed", phase: "active",
    goalSlug: "reading", consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning() as [Tester];
  await db.insert(plans).values({
    testerId: tester.id, goalSlug: "reading", status: "locked", version: 1, setupStep: "Have the slide app ready", startDate: "2026-11-02",
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"], proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "hi", createdAt: new Date("2026-11-30T20:00:00Z") });
});

describe("the setup reminder is no longer a default (#384)", () => {
  it("startup removes the default and every tester's copy, edited or not, and a new tester doesn't get one", async () => {
    const [other] = await db.insert(testers).values({
      phone: "+19085550101", timeZone: "America/New_York", timeZoneStatus: "confirmed",
      consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    }).returning();
    await oldSetupRule(tester.id);
    await oldSetupRule(other!.id, true);

    await syncRuleDefaults(db);

    expect(await db.select().from(ruleDefaults).where(eq(ruleDefaults.title, "setup_reminder"))).toEqual([]);
    const titles = (await db.select({ title: rules.title }).from(rules)).map((r) => r.title);
    expect(titles).not.toContain("setup_reminder");
    // The other built-in texts are still there for both testers.
    expect(titles.filter((t) => t === "kickoff")).toHaveLength(2);

    const [fresh] = await db.insert(testers).values({
      phone: "+19085550102", timeZone: "America/New_York", timeZoneStatus: "confirmed",
      consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    }).returning();
    await copyRulesForTester(db, fresh!.id);
    const freshTitles = (await db.select({ title: rules.title }).from(rules).where(eq(rules.testerId, fresh!.id))).map((r) => r.title);
    expect(freshTitles).toContain("kickoff");
    expect(freshTitles).not.toContain("setup_reminder");
  });

  it("a copy that lost its link to the default (a loaded checkpoint) is removed too", async () => {
    const ruleId = await oldSetupRule(tester.id);
    await db.update(rules).set({ defaultId: null }).where(eq(rules.id, ruleId));

    await syncRuleDefaults(db);

    expect(await db.select().from(rules).where(eq(rules.id, ruleId))).toEqual([]);
  });

  it("a setup text queued before the change doesn't send; a reminder they asked for that evening still does", async () => {
    const ruleId = await oldSetupRule(tester.id);
    const setupEntry = await queue({ purpose: "Setup reminder: have the slide app ready for tomorrow", ruleId, needDate: "2026-12-07", createdBy: "planner" });
    const asked = await queue({ purpose: "Remind Alex to charge his e-reader tonight", testerAsked: true, createdBy: "coach" });
    model.script({ tools: [{ name: "send_this_text", input: { text: "Alex, charge the e-reader tonight 🔌" } }] });

    await syncRuleDefaults(db);
    await tick();

    expect(sent).toEqual(["Alex, charge the e-reader tonight 🔌"]);
    const [setup] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, setupEntry));
    expect(setup!.status).toBe("cancelled");
    expect(setup!.outcome).toContain("#384");
    const events = await db.select().from(scheduleEvents).where(eq(scheduleEvents.entryId, setupEntry));
    expect(events.filter((e) => e.kind === "cancelled")).toHaveLength(1);
    const [reminder] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, asked));
    expect(reminder!.status).toBe("sent");
  });

  it("with a setup step in the plan, the evening before a step day calls for no setup text, and the step day's texts are unchanged", async () => {
    await syncRuleDefaults(db);
    const mine = await db.select().from(rules).where(eq(rules.testerId, tester.id));

    // Mon Dec 7 and Tue Dec 8 are step days at 14:00.
    const stepSchedule: StepSchedule = {
      "2026-12-07": [{ time: "14:00", minutes: 60 }],
      "2026-12-08": [{ time: "14:00", minutes: 60 }],
    };
    const needs = needsForDays(mine, stepSchedule, tester, ["2026-12-07", "2026-12-08"]);

    expect(needs.filter((n) => n.date === "2026-12-07").map((n) => n.ruleTitle).sort()).toEqual(["checkin", "followup", "kickoff"]);
    expect(needs.filter((n) => n.date === "2026-12-08").map((n) => n.ruleTitle).sort()).toEqual(["checkin", "followup", "kickoff"]);
  });
});
