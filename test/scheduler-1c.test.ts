/**
 * #334: Scheduler 1c tests — manage_schedule, request_replan, store hooks,
 * founder carry, missed entries, review queue.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeDb, noopDayKeeper, echoWakeUp } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  messages, plans, testers,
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

// ---- request_replan ----

describe("request_replan", () => {
  it("triggers replan callback", async () => {
    let replanCalled = false;
    const s = makeState({ tester });
    const result = await runTool(db, s, "request_replan", {
      reason: "They broke their ankle",
    }, baseNow, { replan: () => { replanCalled = true; } });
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
    expect(attempts).toBe(1);
    const [after1] = await db.select().from(testers).where(eq(testers.id, t.id));
    expect(after1!.reviewQueuedAt).not.toBeNull();

    // Second tick: planner succeeds → flag cleared.
    const freshTester = (await db.select().from(testers).where(eq(testers.id, t.id)))[0]!;
    await d.tickTester(freshTester, baseNow);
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
