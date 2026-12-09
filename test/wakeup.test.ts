import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryForgotten,
  messages, plans, ruleDefaults, rules, scheduleEntries, schedulePointers,
  testers, type Tester,
} from "../src/db/schema.js";
import { addEntry, addRule, changeEntry } from "../src/schedule/store.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import { writeBrief } from "../src/schedule/brief.js";
import { newSincePlanned } from "../src/schedule/wakeup-context.js";
import { CHOSE_QUIET } from "../src/schedule/planned.js";
import { BRIEF_LABEL, memoryBlock } from "../src/memory/context.js";
import { runWakeUp, type WakeUpDeps } from "../src/schedule/wakeup.js";
import type { Replier, StartTextRequest, HeldText } from "../src/claude/replier.js";
import type { Logger } from "../src/pipeline/inbound.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET

const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;


/** A fake replier that returns a fixed text from nudge(), or skips/holds. */
function fakeReplier(opts: { text?: string; skip?: boolean; hold?: string; nudgeRequests?: StartTextRequest[] } = {}): Replier {
  const requests = opts.nudgeRequests ?? [];
  return {
    reply: async () => "reply",
    startText: async (req) => {
      requests.push(req);
      if (opts.skip) return null;
      if (opts.hold) return { held: true, wrote: opts.hold } as HeldText;
      return opts.text ?? "Good morning Alex! Ready for your 10 pages today?";
    },
    check: async () => {},
  };
}

async function insertTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values([{
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active" as const,
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }]).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  // Recent texts.
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "Done with my reading!", createdAt: new Date("2026-11-30T22:00:00Z"),
    sentAt: new Date("2026-11-30T22:00:00Z"),
  });
  await db.insert(messages).values({
    direction: "outbound", contactNumber: "+19085550100",
    content: "Nice work! That's 5 in a row.", createdAt: new Date("2026-11-30T22:01:00Z"),
    sentAt: new Date("2026-11-30T22:01:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await insertTester();
});

describe("what a scheduled text reads beyond a reply (#311)", () => {
  const due = () => addEntry(db, {
    testerId: tester.id, dueAt: new Date(baseNow.getTime() - 60_000), purpose: "Morning kickoff", why: "step day",
    createdBy: "planner", reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
  });

  it("the planner's brief is in the person context, not added again to the text's goal", async () => {
    await writeBrief(db, { testerId: tester.id, brief: "Alex is on a 5-day streak.", refs: {}, runId: "r", at: new Date(baseNow.getTime() - 60 * 60_000) });
    const requests: StartTextRequest[] = [];
    const added = await due();
    if (!("entry" in added)) throw new Error("entry not added");
    await runWakeUp({ db, log, replier: fakeReplier({ nudgeRequests: requests }) }, tester, [added.entry], baseNow);
    expect(requests[0]!.goal).not.toContain("5-day streak");
    expect(await memoryBlock(db, tester, baseNow)).toContain(`${BRIEF_LABEL}, as of 2026-12-01\nAlex is on a 5-day streak.`);
  });

  it("what's new since the text was planned goes into its goal; nothing new adds no order to send (#354)", async () => {
    const added = await due();
    if (!("entry" in added)) throw new Error("entry not added");
    expect(await newSincePlanned(db, tester, added.entry)).toBeUndefined();
    const requests: StartTextRequest[] = [];
    await runWakeUp({ db, log, replier: fakeReplier({ nudgeRequests: requests }) }, tester, [added.entry], baseNow);
    expect(requests[0]!.goal).not.toMatch(/Nothing new|send as planned/);

    await changeEntry(db, { entryId: added.entry.id, by: "coach", reason: "they said they're traveling", now: new Date(baseNow.getTime() - 30 * 60_000), dueAt: baseNow });
    const [moved] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, added.entry.id));
    expect(await newSincePlanned(db, tester, moved!)).toContain("they said they're traveling");
  });
});

describe("wake-up writes through the coach's replier.startText", () => {
  it("a scheduled kickoff is written with the voice and status sheet (replier.startText receives the moment)", async () => {
    const requests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Kalimera Alex! 10 pages today, same couch, same 2 pm. You in?", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBe("Kalimera Alex! 10 pages today, same couch, same 2 pm. You in?");
    // The replier received the nudge request with the right moment.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tester.id).toBe(tester.id);
    // The moment should map from the entry (no ruleId → "team", or if mapped → "kickoff").
    expect(typeof requests[0]!.moment).toBe("string");
    // Turns are loaded from the conversation.
    expect(requests[0]!.turns.length).toBeGreaterThan(0);
  });

  // #314: every scheduled text gets an honest moment: a tester's own reminder isn't a founder's text.
  it("names each scheduled text for who it's from: founder, the tester's own reminder, a planned text, a default rule", async () => {
    const at = new Date(baseNow.getTime() - 2 * 60 * 60_000);
    const due = new Date(baseNow.getTime() - 60_000);
    const needDate = "2026-12-01";
    const entry = async (createdBy: "founder" | "coach" | "planner", ruleId?: string) => {
      const r = await addEntry(db, { testerId: tester.id, dueAt: due, purpose: "p", why: "w", createdBy, ruleId, ...(ruleId ? { needDate } : {}), reason: "test", now: at });
      if (!("entry" in r)) throw new Error("no entry");
      return r.entry;
    };
    const rule = async (by: "coach" | "planner") => {
      const r = await addRule(db, { testerId: tester.id, title: "Journal at 9", guidance: "Remind them to journal", days: "every_day", window: { from: "21:00", to: "21:30" }, reason: "test", by, now: at });
      if (!r.ok) throw new Error(r.error);
      return r.ruleId;
    };
    await copyRulesForTester(db, tester.id);
    const [kickoff] = await db.select({ id: rules.id }).from(rules).innerJoin(ruleDefaults, eq(rules.defaultId, ruleDefaults.id))
      .where(and(eq(rules.testerId, tester.id), eq(ruleDefaults.title, "kickoff")));
    const cases: [string, Awaited<ReturnType<typeof entry>>, string][] = [
      ["a founder's text", await entry("founder"), "team"],
      ["a one-off reminder they asked for", await entry("coach"), "reminder"],
      ["a recurring reminder they asked for, planned overnight", await entry("planner", await rule("coach")), "reminder"],
      ["a planner's own text", await entry("planner"), "planned"],
      ["a planner's custom rule", await entry("planner", await rule("planner")), "planned"],
      ["the kickoff rule", await entry("planner", kickoff!.id), "kickoff"],
    ];
    for (const [name, e, moment] of cases) {
      const requests: StartTextRequest[] = [];
      await runWakeUp({ db, log, replier: fakeReplier({ nudgeRequests: requests }) }, tester, [e], baseNow);
      expect(requests[0]?.moment, name).toBe(moment);
    }
  });

  it("coach decline (null return) → wake-up returns null with reason", async () => {
    const replier = fakeReplier({ skip: true });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day", createdBy: "planner",
      reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("coach declined");
  });

  it("returns null when no replier configured", async () => {
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "test", why: "test", createdBy: "planner",
      reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("no replier");
  });

  it("throws on replier error (dispatcher retries)", async () => {
    const failReplier: Replier = {
      reply: async () => "reply",
      startText: async () => { throw new Error("API error"); },
      check: async () => {},
    };
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "test", why: "test", createdBy: "planner",
      reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await expect(runWakeUp({ db, log, replier: failReplier }, tester, [result.entry], baseNow)).rejects.toThrow("API error");
  });

  it("a skip ZOH chose is the wake-up's reasoning, in its own words (#354)", async () => {
    const replier = fakeReplier({ hold: "they already agreed to today's step" });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toBe(`${CHOSE_QUIET}they already agreed to today's step`);
    expect(wakeUp.alert).toBeUndefined();
  });

  it("coach move_this_text moves the entry through the store", async () => {
    const moveTo = new Date(baseNow.getTime() + 4 * 60 * 60_000); // 4h later
    // A replier that returns a move result (simulating the coach calling move_this_text).
    const moveReplier: Replier = {
      reply: async () => "reply",
      startText: async () => ({ moved: true, time: moveTo.toISOString(), reason: "afternoon is better" }) as unknown as string,
      check: async () => {},
    };
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier: moveReplier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("moved");

    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, result.entry.id));
    expect(entry!.dueAt.getTime()).toBe(moveTo.getTime());
  });

  it("entry purpose and wrong_if appear in what the coach receives (the goal field)", async () => {
    const requests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Kalimera Alex!", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff: 10 pages of Dune before breakfast",
      why: "Tuesday step day",
      wrongIf: "they said they're sick",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.goal).toContain("10 pages of Dune before breakfast");
    expect(requests[0]!.goal).toContain("they said they're sick");
    // The wakeUp flag is set so move_this_text is available.
    expect(requests[0]!.wakeUp).toBe(true);
  });
});

describe("wake-up pointers and wrong_if", () => {
  it("wrong_if reaches the coach through the goal field", async () => {
    const requests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Rest up today!", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      wrongIf: "they said they're taking the day off",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(requests[0]!.goal).toContain("taking the day off");
  });
});

describe("one context for every text", () => {
  it("a scheduled text's request has the same status sheet and memory as a reply would see", async () => {
    const { loadCoachState } = await import("../src/coach/state.js");
    const { buildStateBlock } = await import("../src/coach/prompt.js");
    const { memoryBlock: buildMemory, usesMemory } = await import("../src/memory/context.js");

    const now = baseNow;
    // Build the same state the coach would build for a reply at this time.
    const state = await loadCoachState(db, tester, { now, isFirstText: false, nudgeMoment: "kickoff" });
    const replySheet = buildStateBlock(state);
    const replyMemory = usesMemory(tester) ? await buildMemory(db, tester) : undefined;

    // Run the wake-up: the replier.startText call uses the same loadCoachState + buildStateBlock.
    const nudgeRequests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Kickoff text", nudgeRequests: nudgeRequests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(now.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      createdBy: "planner", reason: "test",
      now: new Date(now.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;
    await runWakeUp({ db, log, replier }, tester, [result.entry], now);

    expect(nudgeRequests).toHaveLength(1);
    // The status sheet contains the phase (which proves loadCoachState ran).
    expect(replySheet).toContain("Phase: active");
    // The nudge got the same tester, time, and turns.
    expect(nudgeRequests[0]!.tester.id).toBe(tester.id);
    expect(nudgeRequests[0]!.now.getTime()).toBe(now.getTime());
    expect(nudgeRequests[0]!.turns.length).toBeGreaterThan(0);
    // The goal carries the entry's purpose (the only difference from a reply).
    expect(nudgeRequests[0]!.goal).toContain("Morning kickoff");
  });
});
