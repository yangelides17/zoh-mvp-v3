/**
 * #344: a broken background read no longer costs the reply. The last try of a reply (and of a text ZOH starts) is
 * written from the recent texts and whatever else loaded; ZOH is told what couldn't be loaded, and so are the founders.
 * Each case breaks a piece the way Dec 5 did (its table is gone) and runs the real path through wiring.
 */
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Replier } from "../src/claude/replier.js";
import { createCoach } from "../src/coach/coach.js";
import { GAPS_LABEL, newGaps, read } from "../src/coach/gaps.js";
import { buildStateBlock } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import type { Db } from "../src/db/client.js";
import { consoleMessages, messages, plans, scheduleEntries, testers, type Tester } from "../src/db/schema.js";
import { memoryBlock } from "../src/memory/context.js";
import { SYSTEM_DOWN_REPLY, type Logger } from "../src/pipeline/inbound.js";
import { createDispatcher, MAX_WAKEUP_ATTEMPTS } from "../src/schedule/dispatcher.js";
import { addEntry } from "../src/schedule/store.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, noopDayKeeper, postWebhook, type TestApp, seedCommittedDays } from "./helpers.js";

const TZ = "America/New_York";
const NOW = zonedTime("2026-12-03", "10:00", TZ);

/** Tables taken away by a test, put back after it (the database is shared by the file's tests). */
let gone: string[] = [];
async function breakTable(db: Db, ...tables: string[]): Promise<void> {
  for (const table of tables) {
    await db.execute(sql.raw(`ALTER TABLE ${table} RENAME TO ${table}_gone`));
    gone.push(table);
  }
}
async function mendTables(db: Db): Promise<void> {
  for (const table of gone) await db.execute(sql.raw(`ALTER TABLE ${table}_gone RENAME TO ${table}`));
  gone = [];
}

async function activeTester(db: Db): Promise<Tester> {
  const started = new Date(NOW.getTime() - 10 * 86_400_000);
  const [row] = await db
    .insert(testers)
    .values({ phone: ME, name: "Sam", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: started, contextStartedAt: started })
    .returning();
  await db.insert(plans).values({
    testerId: row!.id, goalSlug: "reading", status: "locked", version: 1, step: "10 pages of Dune", stepTime: "19:00",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "Ten pages a night builds the habit.",
  });
  // #445: what they've agreed to, with a step each day as the planning pass designs them.
  await seedCommittedDays(db, row!, zonedTime("2026-11-30", "08:00", TZ), "2026-12-01", 7, "19:00");
  return row!;
}

const alertsOf = async (db: Db) => (await db.select().from(consoleMessages)).filter((m) => m.kind === "alert").map((m) => m.body ?? "");

/** Each piece with a table of its own, and the name ZOH and the founders are given for it. */
const PIECES: [table: string, name: string][] = [
  ["person_notes", "their person card"],
  ["planner_briefs", "the planner's account of their week"],
  ["memory_daily", "their recent days' summaries"],
  ["memory_entries", "their memory pages"],
  ["coaching_guidance", "the team's coaching guidance"],
  // #445: what they've agreed to and today's steps, in place of the plan's own tables.
  ["rhythm_needs", "today's steps"],
];

describe("a reply with a piece of context broken (#344)", () => {
  let t: TestApp;
  let model: FakeClaudeModel;
  let tester: Tester;

  beforeEach(async () => {
    model = new FakeClaudeModel("Nice!");
    let coach: Replier | undefined;
    const replier: Replier = { reply: (r) => coach!.reply(r), check: () => coach!.check(), startText: (r) => coach!.startText!(r) };
    t = await makeApp({ replier, allowGaps: true, now: () => NOW });
    coach = createCoach({ db: t.db, model, checker: new FakeClaudeModel("SAFE") });
    tester = await activeTester(t.db);
  });
  afterEach(async () => {
    await t.close();
    await mendTables(t.db);
  });

  const text = async (content = "did the reading, felt good") => {
    await postWebhook(t, inboundEvent({ content }));
    await t.queue.idle();
  };
  const sent = () => t.sendblue.calls.filter((c) => c.kind === "send").map((c) => c.content);
  /** Everything the model was handed for its last call. */
  const given = () => JSON.stringify(model.requests.at(-1));

  it("the person card can't be read: they still get ZOH's reply, once, and the founders one alert naming it", async () => {
    await breakTable(t.db, "person_notes");
    await text();
    expect(sent()).toEqual(["Nice!"]);
    expect(given()).toContain(GAPS_LABEL);
    expect(given()).toContain("their person card");
    expect(await alertsOf(t.db)).toEqual([expect.stringContaining("their person card")]);
  });

  it.each(PIECES)("%s gone: a real reply, and ZOH is told %s couldn't be loaded", async (table, name) => {
    await breakTable(t.db, table);
    await text();
    expect(sent()).toEqual(["Nice!"]);
    expect(given()).toContain(GAPS_LABEL);
    expect(given()).toContain(name);
  });

  it("every one of them gone at once: still a real reply, from the texts", async () => {
    await breakTable(t.db, ...PIECES.map(([table]) => table));
    await text("did the reading, felt good");
    expect(sent()).toEqual(["Nice!"]);
    expect(given()).toContain("did the reading, felt good");
    for (const [, name] of PIECES) expect(given()).toContain(name);
  });

  it("ten more texts that day raise no more alerts", async () => {
    await breakTable(t.db, "person_notes");
    for (let i = 0; i < 11; i++) await text(`text ${i}`);
    expect(sent()).toHaveLength(11);
    expect((await alertsOf(t.db)).filter((a) => a.includes("their person card"))).toHaveLength(1);
  });

  it("nothing broken: no gap line, no alert, and the first try is the reply", async () => {
    await text();
    expect(sent()).toEqual(["Nice!"]);
    expect(model.requests).toHaveLength(1);
    expect(given()).not.toContain(GAPS_LABEL);
    expect(await alertsOf(t.db)).toEqual([]);
  });

  it("today's steps can't be read: a save is turned down and nothing is written", async () => {
    await breakTable(t.db, "rhythm_needs");
    model.script({ tools: [{ name: "save_name", input: { name: "Samuel" } }] }, "Can't save that just now.");
    await text("call me Samuel");
    expect(sent()).toEqual(["Can't save that just now."]);
    expect(given()).toContain("Nothing was saved");
    const [after] = await t.db.select().from(testers).where(eq(testers.id, tester.id));
    expect(after!.name).toBe("Sam");
  });

  it.each(["suggestions", "onboarding_calls"])("%s can't be read (a save decides from it): a save is turned down", async (table) => {
    await breakTable(t.db, table);
    model.script({ tools: [{ name: "save_name", input: { name: "Samuel" } }] }, "Can't save that just now.");
    await text("call me Samuel");
    expect(given()).toContain("Nothing was saved");
    const [after] = await t.db.select().from(testers).where(eq(testers.id, tester.id));
    expect(after!.name).toBe("Sam");
  });

  it("the founders' due text can't be read: the reply goes out, and that text is not marked as carried in it", async () => {
    const added = await addEntry(t.db, {
      testerId: tester.id, dueAt: new Date(NOW.getTime() - 60_000), tooLateAt: new Date(NOW.getTime() + 2 * 3_600_000),
      purpose: "Ask how the new job is going", why: "Yanni asked", createdBy: "founder", reason: "From the console", now: new Date(NOW.getTime() - 3_600_000),
    });
    if (!("entry" in added)) throw new Error(`entry not added: ${JSON.stringify(added)}`);
    // The sheet's own reads of it fail (as a missing column would make them); the table is still there to be updated.
    await t.db.execute(sql.raw("ALTER TABLE schedule_entries RENAME COLUMN purpose TO purpose_gone"));
    try {
      await text();
    } finally {
      await t.db.execute(sql.raw("ALTER TABLE schedule_entries RENAME COLUMN purpose_gone TO purpose"));
    }
    expect(sent()).toEqual(["Nice!"]);
    expect(given()).toContain("the team's requests");
    const [entry] = await t.db.select().from(scheduleEntries).where(eq(scheduleEntries.id, added.entry.id));
    expect(entry!.status).toBe("pending");
  });

  it("only the person card missing: the same save goes through", async () => {
    await breakTable(t.db, "person_notes");
    model.script({ tools: [{ name: "save_name", input: { name: "Samuel" } }] }, "Samuel it is.");
    await text("call me Samuel");
    expect(sent()).toEqual(["Samuel it is."]);
    const [after] = await t.db.select().from(testers).where(eq(testers.id, tester.id));
    expect(after!.name).toBe("Samuel");
  });

  it("without the switch (every other test), a broken read still fails loudly", async () => {
    await t.close();
    let coach: Replier | undefined;
    const replier: Replier = { reply: (r) => coach!.reply(r), check: () => coach!.check(), startText: (r) => coach!.startText!(r) };
    t = await makeApp({ replier, now: () => NOW });
    coach = createCoach({ db: t.db, model, checker: new FakeClaudeModel("SAFE") });
    await activeTester(t.db);
    await breakTable(t.db, "person_notes");
    await text();
    expect(sent()).toEqual([SYSTEM_DOWN_REPLY]);
  });
});

describe("the context itself (#344)", () => {
  let db: Db;
  let tester: Tester;
  beforeEach(async () => {
    ({ db } = await makeDb());
    tester = await activeTester(db);
  });
  afterEach(() => mendTables(db));

  it("with nothing broken, allowing gaps changes neither the memory block nor the sheet", async () => {
    expect(await memoryBlock(db, tester, NOW, { gaps: newGaps() })).toBe(await memoryBlock(db, tester, NOW));
    const opts = { now: NOW, isFirstText: false };
    expect(buildStateBlock(await loadCoachState(db, tester, opts, newGaps()))).toBe(buildStateBlock(await loadCoachState(db, tester, opts)));
  });

  it("a read is skipped and named only when gaps are allowed; otherwise it throws as before", async () => {
    const broken = () => Promise.reject(new Error("relation does not exist"));
    await expect(read(undefined, "their person card", broken, [])).rejects.toThrow("relation does not exist");
    const gaps = newGaps();
    expect(await read(gaps, "their person card", broken, ["fallback"])).toEqual(["fallback"]);
    expect([...gaps.missing]).toEqual([["their person card", "relation does not exist"]]);
    expect(gaps.savesHeld).toBe(false);
    await read(gaps, "their plan", broken, undefined, true);
    expect(gaps.savesHeld).toBe(true);
  });
});

describe("a text ZOH starts, with a piece of context broken (#344)", () => {
  let db: Db;
  let tester: Tester;
  let model: FakeClaudeModel;
  let sent: string[];
  const noop = () => {};
  const log = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

  beforeEach(async () => {
    ({ db } = await makeDb());
    tester = await activeTester(db);
    model = new FakeClaudeModel();
    sent = [];
    await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "hi", createdAt: new Date(NOW.getTime() - 86_400_000) });
    const added = await addEntry(db, {
      testerId: tester.id, dueAt: new Date(NOW.getTime() - 60_000), tooLateAt: new Date(NOW.getTime() + 2 * 3_600_000),
      purpose: "Morning kickoff", why: "It's a step day", createdBy: "planner", reason: "Nightly run", now: new Date(NOW.getTime() - 2 * 3_600_000),
    });
    if (!("entry" in added)) throw new Error(`entry not added: ${JSON.stringify(added)}`);
  });
  afterEach(() => mendTables(db));

  /** One dispatcher tick with the real wake-up and coach (or a wake-up that always breaks). */
  async function tick(minutes: number, wakeUp?: Parameters<typeof createDispatcher>[0]["wakeUp"]): Promise<void> {
    const at = new Date(NOW.getTime() + minutes * 60_000);
    const sendblue = {
      sendMessage: async (m: { content: string }) => {
        sent.push(m.content);
        return { messageHandle: `handle-${sent.length}`, status: "QUEUED", raw: {} };
      },
    } as unknown as SendblueClient;
    const d = createDispatcher({
      db, log, sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => at, allowGaps: true,
      wakeUp: wakeUp ?? createWakeUpFn({ db, log, replier: createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }) }),
    });
    await d.tickTester(tester, at);
  }

  it("the morning text is due and the person card can't be read: it still goes out, once, with one alert naming the piece", async () => {
    await breakTable(db, "person_notes");
    model.script({ tools: [{ name: "send_this_text", input: { text: "Morning Sam. Ten pages tonight at 7?" } }] });
    for (let i = 0; i < MAX_WAKEUP_ATTEMPTS + 1; i++) await tick(i);
    expect(sent).toEqual(["Morning Sam. Ten pages tonight at 7?"]);
    expect(JSON.stringify(model.requests.at(-1))).toContain("their person card");
    expect(await alertsOf(db)).toEqual([expect.stringContaining("their person card")]);
  });

  it("a text ZOH planned itself fails every attempt: the founders get an alert", async () => {
    const broken = async () => {
      throw new Error("boom");
    };
    for (let i = 0; i < MAX_WAKEUP_ATTEMPTS + 1; i++) await tick(i, broken);
    expect(sent).toEqual([]);
    expect(await alertsOf(db)).toEqual([expect.stringContaining(`failed after ${MAX_WAKEUP_ATTEMPTS} attempts`)]);
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("failed");
  });
});
