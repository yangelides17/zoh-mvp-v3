/**
 * #334: Scheduler 1c tests — manage_schedule, request_replan, store hooks,
 * founder carry, missed entries, review queue.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { FakeClaudeModel, makeDb, noopDayKeeper, echoWakeUp } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  messages, plans, scheduleEntries, testers,
  type Tester,
} from "../src/db/schema.js";
import { addEntry, addRule, pendingEntries, activeRules, type AddEntryInput } from "../src/schedule/store.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import {
  createDispatcher,
  REVIEW_DELAY_MS,
  type DispatcherDeps,
} from "../src/schedule/dispatcher.js";
import { onReplace, onClose, onPlanChange } from "../src/schedule/hooks.js";
import { runTool, type ToolResult } from "../src/coach/tools.js";
import { state as makeState, tester as makeTester } from "./sheet-fixtures.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import { zonedTime, localClock } from "../src/time.js";
import { getTester } from "../src/testers/testers.js";

// ---- Setup ----

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET

const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

class FakeSendblue {
  sent: { number: string; content: string }[] = [];
  fail = false;
  async sendMessage(msg: { number: string; content: string }) {
    if (this.fail) throw new Error("send failed");
    this.sent.push(msg);
    return { messageHandle: `handle-${this.sent.length}`, status: "QUEUED", raw: {} };
  }
}

async function insertTester(opts: { phone?: string; phase?: string; reviewQueuedAt?: Date | null } = {}): Promise<Tester> {
  const phone = opts.phone ?? "+19085550100";
  const [t] = await db.insert(testers).values({
    phone,
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: (opts.phase ?? "active") as "active",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    reviewQueuedAt: opts.reviewQueuedAt,
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({
    direction: "inbound", contactNumber: phone,
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

function entryInput(overrides: Partial<AddEntryInput> = {}): AddEntryInput {
  return {
    testerId: tester.id,
    dueAt: new Date(baseNow.getTime() - 60_000),
    tooLateAt: new Date(baseNow.getTime() + 2 * 60 * 60_000),
    purpose: "Reminder",
    why: "tester asked",
    createdBy: "coach",
    reason: "tester asked",
    now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    ...overrides,
  };
}

function deps(overrides: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    db,
    log,
    sendblue: new FakeSendblue() as unknown as SendblueClient,
    allowedNumbers: ["*"],
    dayKeeper: noopDayKeeper,
    now: () => baseNow,
    ...overrides,
  };
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await insertTester();
});

// ---- manage_schedule tool tests ----

describe("manage_schedule", () => {
  it("create_reminder creates a tester_asked entry", async () => {
    const s = makeState({ tester });
    const result = await runTool(db, s, "manage_schedule", {
      action: "create_reminder",
      due_at: "2026-12-01T15:00",
      purpose: "Call the dentist",
      why: "they asked",
      reason: "tester asked",
    }, baseNow);
    expect(result.ok).toBe(true);

    const entries = await pendingEntries(db, tester.id);
    expect(entries.length).toBe(1);
    expect(entries[0]!.purpose).toBe("Call the dentist");
    expect(entries[0]!.testerAsked).toBe(true);
  });

  it("create_rule creates a rule and seeds the first entry", async () => {
    const s = makeState({ tester, today: "2026-12-01", now: baseNow });
    const result = await runTool(db, s, "manage_schedule", {
      action: "create_rule",
      title: "Nightly reflection",
      guidance: "Ask how the day went",
      days: "every_day",
      window: { from: "20:00", to: "21:00" },
      reason: "tester asked",
    }, baseNow);
    expect(result.ok).toBe(true);

    const rules = await activeRules(db, tester.id);
    expect(rules.some((r) => r.title === "Nightly reflection")).toBe(true);
    // First entry should be seeded.
    const entries = await pendingEntries(db, tester.id);
    expect(entries.length).toBeGreaterThanOrEqual(1);
  });

  it("stop_rule stops rule and cancels pending entries", async () => {
    const s = makeState({ tester });
    // Create a rule.
    const ruleResult = await addRule(db, {
      testerId: tester.id, title: "Nightly", guidance: "text",
      days: "every_day", window: { from: "20:00", to: "21:00" },
      reason: "test", by: "coach", now: baseNow,
    });
    expect(ruleResult.ok).toBe(true);
    const ruleId = "ruleId" in ruleResult ? ruleResult.ruleId : "";
    // Add an entry for the rule.
    await addEntry(db, {
      ...entryInput({
        dueAt: new Date(baseNow.getTime() + 60 * 60_000),
        ruleId,
        needDate: "2026-12-02",
        testerAsked: true,
      }),
    });

    const result = await runTool(db, s, "manage_schedule", {
      action: "stop_rule",
      rule_id: ruleId,
      reason: "tester asked",
    }, baseNow);
    expect(result.ok).toBe(true);

    const entries = await pendingEntries(db, tester.id);
    expect(entries.length).toBe(0);

    // Tick should send nothing.
    const sb = new FakeSendblue();
    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    await d.tickTester(tester, baseNow);
    expect(sb.sent).toHaveLength(0);
  });

  it("cancelled entry never sends", async () => {
    await addEntry(db, {
      ...entryInput({ exactText: "Hello", testerAsked: true }),
    });
    // Cancel it.
    const entries = await pendingEntries(db, tester.id);
    const s = makeState({ tester });
    await runTool(db, s, "manage_schedule", {
      action: "cancel",
      entry_id: entries[0]!.id,
      reason: "changed mind",
    }, baseNow);

    const sb = new FakeSendblue();
    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    await d.tickTester(tester, baseNow);
    expect(sb.sent).toHaveLength(0);
  });

  it("change moves entry due_at", async () => {
    // Entry originally due at 11 am ET (16:00 UTC).
    const result = await addEntry(db, {
      ...entryInput({
        dueAt: new Date("2026-12-01T16:00:00Z"),
        tooLateAt: new Date("2026-12-01T22:00:00Z"),
        testerAsked: true,
      }),
    });
    const entryId = "entry" in result ? result.entry.id : "";
    const s = makeState({ tester });
    // Move to 12 pm ET (17:00 UTC) — expressed as local time.
    const changeResult = await runTool(db, s, "manage_schedule", {
      action: "change",
      entry_id: entryId,
      new_due_at: "2026-12-01T12:00",
      reason: "moved to noon",
    }, baseNow);
    expect(changeResult.ok).toBe(true);

    // Tick at old time (16:00 UTC = 11am ET) → 0 texts (entry moved to 17:00 UTC).
    const sb = new FakeSendblue();
    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient, wakeUp: echoWakeUp }));
    await d.tickTester(tester, new Date("2026-12-01T16:00:00Z"));
    expect(sb.sent).toHaveLength(0);

    // Tick at new time (17:00 UTC = 12pm ET) → 1 text.
    await d.tickTester(tester, new Date("2026-12-01T17:00:00Z"));
    expect(sb.sent).toHaveLength(1);
  });

  it("quiet-hours rejection", async () => {
    const s = makeState({ tester });
    // 3 am ET = 08:00 UTC, inside default quiet hours (22:00 to 09:00).
    const result = await runTool(db, s, "manage_schedule", {
      action: "create_reminder",
      due_at: "2026-12-02T03:00",
      purpose: "Late night thing",
      reason: "test",
    }, baseNow);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("quiet hours");
  });

  it("list returns entries and rules", async () => {
    const s = makeState({ tester });
    await addEntry(db, {
      ...entryInput({ dueAt: new Date(baseNow.getTime() + 60 * 60_000), testerAsked: true }),
    });
    const result = await runTool(db, s, "manage_schedule", { action: "list" }, baseNow);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message).toContain("Reminder");
  });
});

// ---- #386: the ids ZOH is shown ----

describe("manage_schedule: an id ZOH is shown works when it hands it back (#386)", () => {
  const tool = (input: Record<string, unknown>, who: Tester = tester) =>
    runTool(db, makeState({ tester: who, today: "2026-12-01", now: baseNow }), "manage_schedule", input, baseNow);
  /** The id as ZOH sees it: read from the tool's own words, never from the database. */
  const shown = (r: ToolResult, pattern: RegExp): string => {
    if (!r.ok) throw new Error(r.error);
    const id = pattern.exec(r.message)?.[1];
    if (!id) throw new Error(`no id in: ${r.message}`);
    return id;
  };
  const LISTED = /^- (?!rule )(\S+) \|/m;
  const LISTED_RULE = /^- rule (\S+) \|/m;
  const CREATED = /\((\S+)\)/;
  /** How many texts a tick at this moment sends. */
  const sentAt = async (when: string) => {
    const sb = new FakeSendblue();
    await createDispatcher(deps({ sendblue: sb as unknown as SendblueClient, wakeUp: echoWakeUp })).tickTester(tester, new Date(when));
    return sb.sent.length;
  };
  /** A reminder they asked for, at 11 am ET. */
  const elevenAm = async (who: Tester = tester) => {
    const added = await addEntry(db, entryInput({ testerId: who.id, dueAt: new Date("2026-12-01T16:00:00Z"), tooLateAt: new Date("2026-12-01T22:00:00Z"), testerAsked: true }));
    if (!("entry" in added)) throw new Error("the reminder wasn't saved");
    return added.entry;
  };
  const entryNow = async (id: string) => (await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, id)))[0]!;
  const toNoon = (id: string) => tool({ action: "change", entry_id: id, new_due_at: "2026-12-01T12:00", reason: "moved to noon" });

  it("moves a reminder with the id from the list: nothing at the old time, one text at the new", async () => {
    await elevenAm();
    const id = shown(await tool({ action: "list" }), LISTED);
    expect(await toNoon(id)).toMatchObject({ ok: true });
    expect(await sentAt("2026-12-01T16:00:00Z")).toBe(0);
    expect(await sentAt("2026-12-01T17:00:00Z")).toBe(1);
  });

  it("moves a reminder with the id from the line that created it", async () => {
    const id = shown(await tool({ action: "create_reminder", due_at: "2026-12-01T11:00", purpose: "Call the dentist", why: "they asked", reason: "tester asked" }), CREATED);
    expect(await toNoon(id)).toMatchObject({ ok: true });
    expect(await sentAt("2026-12-01T16:00:00Z")).toBe(0);
    expect(await sentAt("2026-12-01T17:00:00Z")).toBe(1);
  });

  it("cancels a reminder with the id from the list: nothing is sent", async () => {
    await elevenAm();
    const id = shown(await tool({ action: "list" }), LISTED);
    expect(await tool({ action: "cancel", entry_id: id, reason: "changed mind" })).toMatchObject({ ok: true });
    expect(await sentAt("2026-12-01T16:00:00Z")).toBe(0);
  });

  const noonStretch = () => tool({ action: "create_rule", title: "Noon stretch", guidance: "Remind them to stretch", days: "every_day", window: { from: "12:00", to: "12:30" }, reason: "tester asked" });

  it("a repeating text's new time, with the id from the list: the next one comes at the new time", async () => {
    expect(await noonStretch()).toMatchObject({ ok: true });
    const id = shown(await tool({ action: "list" }), LISTED_RULE);
    expect(await tool({ action: "change", rule_id: id, window: { from: "13:00", to: "13:30" }, reason: "they asked" })).toMatchObject({ ok: true });
    expect((await activeRules(db, tester.id)).find((r) => r.title === "Noon stretch")!.window).toEqual({ from: "13:00", to: "13:30" });
    // Tomorrow's was already planned for noon: it moves with the rule.
    expect(await sentAt("2026-12-02T17:00:00Z")).toBe(0);
    expect(await sentAt("2026-12-02T18:00:00Z")).toBe(1);
  });

  it("a repeating text's new days: one already planned for a day that's no longer included is cancelled, others stay", async () => {
    // Tuesday Dec 1: the first one is planned for Wednesday.
    expect(await noonStretch()).toMatchObject({ ok: true });
    const id = shown(await tool({ action: "list" }), LISTED_RULE);
    expect(await tool({ action: "change", rule_id: id, days: ["wed", "fri"], reason: "they asked" })).toMatchObject({ ok: true });
    expect((await pendingEntries(db, tester.id)).filter((e) => e.ruleId === id)).toHaveLength(1);
    expect(await tool({ action: "change", rule_id: id, days: ["mon", "fri"], reason: "they asked" })).toMatchObject({ ok: true });
    expect((await pendingEntries(db, tester.id)).filter((e) => e.ruleId === id)).toHaveLength(0);
    expect(await sentAt("2026-12-02T17:00:00Z")).toBe(0);
  });

  it("stops a repeating text with the id from the list: none after the stop", async () => {
    expect(await noonStretch()).toMatchObject({ ok: true });
    const id = shown(await tool({ action: "list" }), LISTED_RULE);
    expect(await tool({ action: "stop_rule", rule_id: id, reason: "they asked" })).toMatchObject({ ok: true });
    expect((await activeRules(db, tester.id)).some((r) => r.title === "Noon stretch")).toBe(false);
    expect(await sentAt("2026-12-02T17:00:00Z")).toBe(0);
  });

  it("an id that matches nothing is refused and nothing changes (the shortened id from staging)", async () => {
    const entry = await elevenAm();
    await noonStretch();
    const short = entry.id.slice(0, 8);
    for (const input of [
      { action: "change", entry_id: short, new_due_at: "2026-12-01T12:00", reason: "moved" },
      { action: "cancel", entry_id: short, reason: "changed mind" },
    ]) {
      const r = await tool(input);
      expect(r).toMatchObject({ ok: false });
      if (!r.ok) expect(r.error).toContain("No pending reminder with that id");
    }
    for (const input of [
      { action: "change", rule_id: short, window: { from: "13:00", to: "13:30" }, reason: "moved" },
      { action: "stop_rule", rule_id: short, reason: "they asked" },
    ]) {
      const r = await tool(input);
      expect(r).toMatchObject({ ok: false });
      if (!r.ok) expect(r.error).toContain("No repeating text with that id");
    }
    expect(await entryNow(entry.id)).toMatchObject({ status: "pending", dueAt: new Date("2026-12-01T16:00:00Z") });
    expect((await activeRules(db, tester.id)).find((r) => r.title === "Noon stretch")!.window).toEqual({ from: "12:00", to: "12:30" });
  });

  it("a reminder that already went out can't be moved or cancelled", async () => {
    const entry = await elevenAm();
    await db.update(scheduleEntries).set({ status: "sent" }).where(eq(scheduleEntries.id, entry.id));
    expect(await toNoon(entry.id)).toMatchObject({ ok: false });
    expect(await tool({ action: "cancel", entry_id: entry.id, reason: "changed mind" })).toMatchObject({ ok: false });
    expect(await entryNow(entry.id)).toMatchObject({ status: "sent", dueAt: new Date("2026-12-01T16:00:00Z") });
  });

  it("another tester's reminder and repeating text are not found, and stay as they were", async () => {
    const other = await insertTester({ phone: "+19085550102" });
    const theirs = await elevenAm(other);
    await tool({ action: "create_rule", title: "Their evening", guidance: "Ask about the day", days: "every_day", window: { from: "20:00", to: "20:30" }, reason: "tester asked" }, other);
    const theirRule = shown(await tool({ action: "list" }, other), LISTED_RULE);

    expect(await toNoon(theirs.id)).toMatchObject({ ok: false });
    expect(await tool({ action: "cancel", entry_id: theirs.id, reason: "changed mind" })).toMatchObject({ ok: false });
    expect(await tool({ action: "change", rule_id: theirRule, window: { from: "13:00", to: "13:30" }, reason: "moved" })).toMatchObject({ ok: false });
    expect(await tool({ action: "stop_rule", rule_id: theirRule, reason: "they asked" })).toMatchObject({ ok: false });

    expect(await entryNow(theirs.id)).toMatchObject({ status: "pending", dueAt: new Date("2026-12-01T16:00:00Z") });
    expect((await activeRules(db, other.id)).find((r) => r.title === "Their evening")!.window).toEqual({ from: "20:00", to: "20:30" });
  });

  it("a move into quiet hours is refused like setting one there, and the reminder stays where it was", async () => {
    const entry = await elevenAm();
    const r = await tool({ action: "change", entry_id: entry.id, new_due_at: "2026-12-01T23:00", reason: "moved" });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toContain("quiet hours");
    expect((await entryNow(entry.id)).dueAt).toEqual(new Date("2026-12-01T16:00:00Z"));
  });
});

// ---- request_replan ----

describe("request_replan", () => {
  it("triggers replan callback", async () => {
    let replanCalled = false;
    const s = makeState({ tester });
    const result = await runTool(db, s, "request_replan", {
      reason: "They broke their ankle",
    }, baseNow, { replan: () => { replanCalled = true; }, checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);
    expect(replanCalled).toBe(true);
  });
});

// ---- Store hooks ----

describe("store hooks", () => {
  it("onReplace sets review_queued_at on tester", async () => {
    await onReplace(db, tester.id, "old-entry-id", "new-entry-id", baseNow);
    const [row] = await db.select().from(testers).where(eq(testers.id, tester.id));
    expect(row!.reviewQueuedAt).toBeTruthy();
  });

  it("onClose sets review_queued_at on tester", async () => {
    await onClose(db, tester.id, "some-entry-id", baseNow);
    const [row] = await db.select().from(testers).where(eq(testers.id, tester.id));
    expect(row!.reviewQueuedAt).toBeTruthy();
  });

  it("onPlanChange sets review_queued_at on tester", async () => {
    await onPlanChange(db, tester.id, baseNow);
    const [row] = await db.select().from(testers).where(eq(testers.id, tester.id));
    expect(row!.reviewQueuedAt).toBeTruthy();
  });

  it("review_queued_at not overwritten if already set", async () => {
    const early = new Date(baseNow.getTime() - 60_000);
    await db.update(testers).set({ reviewQueuedAt: early }).where(eq(testers.id, tester.id));
    await onClose(db, tester.id, "some-entry-id", baseNow);
    const [row] = await db.select().from(testers).where(eq(testers.id, tester.id));
    expect(row!.reviewQueuedAt!.getTime()).toBe(early.getTime());
  });

  it("dispatcher tick 2+ min after review_queued_at runs planner and clears flag", async () => {
    let plannerRan = false;
    let plannerTrigger: string | undefined;
    const queuedAt = new Date(baseNow.getTime() - REVIEW_DELAY_MS - 1000);
    const t = await insertTester({ phone: "+19085550199", reviewQueuedAt: queuedAt });

    const sb = new FakeSendblue();
    const d = createDispatcher(deps({
      sendblue: sb as unknown as SendblueClient,
      runPlanner: async (_t, _now, trigger) => { plannerRan = true; plannerTrigger = trigger; },
    }));
    await d.tickTester(t, baseNow);
    await d.waitForPlanner();
    expect(plannerRan).toBe(true);
    expect(plannerTrigger).toBe("review");
    // Flag should be cleared.
    const [row] = await db.select().from(testers).where(eq(testers.id, t.id));
    expect(row!.reviewQueuedAt).toBeNull();
  });

  it("planner failure leaves review queued; next sweep succeeds and clears it", async () => {
    let attempts = 0;
    const queuedAt = new Date(baseNow.getTime() - REVIEW_DELAY_MS - 1000);
    const t = await insertTester({ phone: "+19085550198", reviewQueuedAt: queuedAt });

    const sb = new FakeSendblue();
    const d = createDispatcher(deps({
      sendblue: sb as unknown as SendblueClient,
      runPlanner: async () => {
        attempts++;
        if (attempts === 1) throw new Error("transient failure");
      },
    }));
    // First tick: planner fails → flag stays.
    await d.tickTester(t, baseNow);
    await d.waitForPlanner();
    expect(attempts).toBe(1);
    const [after1] = await db.select().from(testers).where(eq(testers.id, t.id));
    expect(after1!.reviewQueuedAt).not.toBeNull();

    // #465 F9: second tick after backoff (5 min): planner succeeds → flag cleared.
    const afterBackoff = new Date(baseNow.getTime() + 6 * 60_000);
    const freshTester = (await db.select().from(testers).where(eq(testers.id, t.id)))[0]!;
    await d.tickTester(freshTester, afterBackoff);
    await d.waitForPlanner();
    expect(attempts).toBe(2);
    const [after2] = await db.select().from(testers).where(eq(testers.id, t.id));
    expect(after2!.reviewQueuedAt).toBeNull();
  });
});

// ---- Went-quiet pauses tester rules ----

describe("went-quiet pause", () => {
  it("tester-asked entry does not send while paused; resumes after unpause", async () => {
    // A due tester-asked entry.
    await addEntry(db, {
      ...entryInput({ exactText: "Stretch time!", testerAsked: true }),
    });

    // Pause (went quiet).
    await db.update(testers).set({ autoTextsPausedAt: baseNow }).where(eq(testers.id, tester.id));
    const paused = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;

    const sb = new FakeSendblue();
    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    await d.tickTester(paused, baseNow);
    expect(sb.sent).toHaveLength(0);

    // Unpause (they texted back).
    await db.update(testers).set({ autoTextsPausedAt: null }).where(eq(testers.id, tester.id));
    const unpaused = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
    await d.tickTester(unpaused, baseNow);
    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toBe("Stretch time!");
  });
});

// ---- Founder carry ----

describe("founder carry", () => {
  it("exact_text founder entry sends via tick", async () => {
    await addEntry(db, {
      ...entryInput({
        createdBy: "founder",
        exactText: "Great job yesterday!",
      }),
    });
    const sb = new FakeSendblue();
    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    await d.tickTester(tester, baseNow);
    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toBe("Great job yesterday!");
  });
});

// NOTE: missed tester-asked entries are shown via #311's unkeptTexts (src/schedule/planned.ts),
// which respects memorySince. The #334 missedTesterAsked was removed during review to avoid
// duplication with #311.
