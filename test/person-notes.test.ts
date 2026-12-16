import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClaudeModel, ModelRequest, ModelResponse } from "../src/claude/replier.js";
import { createCoach } from "../src/coach/coach.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries,
  messages as messageRows,
  personNoteRuns,
  personNotes,
  plannerRuns,
  plans,
  testers,
  type Tester,
} from "../src/db/schema.js";
import { runMemoryTool } from "../src/memory/coach-tools.js";
import { BRIEF_LABEL, memoryBlock } from "../src/memory/context.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import {
  CARD_LABEL,
  PRIORITIES_LABEL,
  currentNotes,
  nightlyNotes,
  notesMaterial,
  saveCardEdit,
  scrubNotes,
} from "../src/memory/person.js";
import { addEntry, createPage, ensureRequiredPages, pageRef } from "../src/memory/store.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { writeBrief } from "../src/schedule/brief.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import { resetTester } from "../src/testers/testers.js";
import { zonedTime } from "../src/time.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { FakeClaudeModel, ME, makeApp, makeDb } from "./helpers.js";

/** #311 PR B: the person card and Current priorities, written nightly and read at the top of the person context. */

const TZ = "America/New_York";
const WED = "2026-12-02";
const THU = "2026-12-03";
const SUN = "2026-12-06";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const noopLog = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;

const CARD = "WHO THEY ARE\n- Sam, a nurse on night shifts (Dec 1, m:aaaa1111)\nHANDLE WITH CARE\n- Not known yet.";
const PRIORITIES = "NOW\n- Interview Friday: nervous, prepping evenings; squeezes the reading (Dec 2, m:bbbb2222)\nALSO GOING ON\n- Moving flats\nPAST 14 DAYS\n- None.";

/** The writer's one call: both notes. */
const saves = (card = CARD, priorities = PRIORITIES) => ({ tools: [{ name: "save_notes", input: { card, priorities } }] });

/** A checker that rejects any line holding one of `words` (and anything on a forgotten topic it's given). */
class WordChecker implements ClaudeModel {
  seen: string[] = [];
  constructor(private words: string[] = []) {}
  async create(req: ModelRequest): Promise<ModelResponse> {
    const text = String(req.messages[0]!.content);
    this.seen.push(text);
    const topics = (req.system[0]!.text.split("Forgotten topics")[1] ?? "").split("\n").flatMap((l) => (l.startsWith("- ") ? [l.slice(2).toLowerCase()] : []));
    const hit = [...this.words, ...topics].find((w) => text.toLowerCase().includes(w));
    return { content: [{ type: "text", text: hit ? `REJECT: mentions ${hit}` : "SAFE" }], stopReason: "end_turn", usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } };
  }
  async check() {}
}

let db: Db;
let tester: Tester;

async function activeTester(o: Partial<typeof testers.$inferInsert> = {}): Promise<Tester> {
  const [row] = await db
    .insert(testers)
    .values({
      phone: ME,
      name: "Sam",
      goalSlug: "reading",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "confirmed",
      consentAt: at("2026-11-20", "08:00"),
      contextStartedAt: at("2026-11-20", "08:00"),
      // Memory is filed through yesterday, so the keeper's only work tonight is the notes (and the planner).
      memoryThrough: WED,
      ...o,
    })
    .returning();
  await db.insert(plans).values({
    testerId: row!.id, goalSlug: "reading", status: "locked", version: 1, step: "10 pages of Dune", stepTime: "19:00",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "Ten pages a night builds the habit.",
    startDate: "2026-11-20", lockedAt: at("2026-11-20", "08:30"),
  });
  // They texted this week: the planner (and so the writer) counts them as active.
  await db.insert(messageRows).values({ direction: "inbound", contactNumber: ME, content: "done, 10 pages", createdAt: at(WED, "19:30") });
  return row!;
}

const fresh = async () => (tester = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!);
/** One night's notes step at `now`, with memory filed through the day before (as the keeper leaves it). */
async function night(writer: ClaudeModel, checker: ClaudeModel, now: Date): Promise<void> {
  const yesterday = new Date(now.getTime() - 86_400_000).toLocaleDateString("en-CA", { timeZone: TZ });
  if (!tester.memoryThrough || tester.memoryThrough < yesterday) {
    await db.update(testers).set({ memoryThrough: yesterday }).where(eq(testers.id, tester.id));
    await fresh();
  }
  await nightlyNotes({ db, model: writer, checker, log: noopLog }, tester, now);
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await activeTester();
});

describe("the nightly person notes (#311 PR B)", () => {
  it("none before the first night; after the keeper's run both lead the person context, above the brief, and the planner still runs", async () => {
    await writeBrief(db, { testerId: tester.id, brief: "Reading on the train works.", refs: {}, runId: "r", at: at(WED, "03:00") });
    const before = await memoryBlock(db, tester, at(THU, "02:00"));
    expect(before).not.toContain(CARD_LABEL);
    expect(before).not.toContain(PRIORITIES_LABEL);

    const writer = new FakeClaudeModel().script(saves());
    const planned: string[] = [];
    const keeper = createMemoryKeeper({
      db, log: noopLog, model: new FakeClaudeModel(), checker: new WordChecker(), allowedNumbers: ["*"],
      personNotes: (t, now) => nightlyNotes({ db, model: writer, checker: new WordChecker(), log: noopLog }, t, now),
      planningPass: async (t) => void planned.push(t.id),
    });
    await keeper.tick(at(THU, "03:05"));

    const block = await memoryBlock(db, tester, at(THU, "10:00"));
    const order = [CARD_LABEL, PRIORITIES_LABEL, BRIEF_LABEL, "Coaching [coaching]"].map((s) => block.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(block).toContain(`${CARD_LABEL}, as of ${WED}\n${CARD}`);
    expect(block).toContain(`${PRIORITIES_LABEL}, as of ${WED}\n${PRIORITIES}`);
    expect(planned).toEqual([tester.id]);
    const [run] = await db.select().from(personNoteRuns);
    expect(run!.status).toBe("succeeded");
    expect(run!.durationMs).not.toBeNull();
  });

  // Claude Sonnet 5.5 answers a forced tool with a 400, which left every card blank on staging (Dec 7).
  it("asks for save_notes without forcing the tool", async () => {
    const writer = new FakeClaudeModel().script(saves());
    await night(writer, new WordChecker(), at(THU, "03:05"));
    expect(writer.requests[0]!.toolChoice).toBe("auto");
    expect((await currentNotes(db, tester.id)).card?.text).toBe(CARD);
  });

  it("runs once per tester-day, never before the memory-run hour, before memory reaches yesterday, or for a tester gone quiet", async () => {
    const writer = new FakeClaudeModel().script(saves(), saves());
    // The step itself, as the keeper calls it (the `night` helper would move memory along).
    const step = (model: ClaudeModel, now: Date) => nightlyNotes({ db, model, checker: new WordChecker(), log: noopLog }, tester, now);
    await step(writer, at(THU, "02:30"));
    expect(writer.requests).toHaveLength(0);
    await db.update(testers).set({ memoryThrough: "2026-12-01" }).where(eq(testers.id, tester.id));
    await fresh();
    await step(writer, at(THU, "03:05"));
    expect(writer.requests).toHaveLength(0);
    await db.update(testers).set({ memoryThrough: WED }).where(eq(testers.id, tester.id));
    await fresh();
    await step(writer, at(THU, "03:05"));
    await step(writer, at(THU, "05:00"));
    expect(writer.requests).toHaveLength(1);

    // Quiet for over two weeks: no notes written for them.
    const quiet = new FakeClaudeModel().script(saves());
    await db.update(testers).set({ memoryThrough: "2026-12-19" }).where(eq(testers.id, tester.id));
    await fresh();
    await step(quiet, at("2026-12-20", "03:05"));
    expect(quiet.requests).toHaveLength(0);
  });

  it("the memory pass failing skips the notes; a failed writer retries an hour later, the planner still runs and the last notes show their day", async () => {
    const writer = new FakeClaudeModel().script(saves());
    await night(writer, new WordChecker(), at(WED, "03:05"));
    await db.update(testers).set({ memoryThrough: WED }).where(eq(testers.id, tester.id));
    await fresh();

    const failing = new FakeClaudeModel().script(new Error("overloaded"), new Error("overloaded"), saves());
    const planned: string[] = [];
    const keeper = createMemoryKeeper({
      db, log: noopLog, model: new FakeClaudeModel(), checker: new WordChecker(), allowedNumbers: ["*"],
      personNotes: (t, now) => nightlyNotes({ db, model: failing, checker: new WordChecker(), log: noopLog }, t, now),
      planningPass: async (t) => void planned.push(t.id),
    });
    await keeper.tick(at(THU, "03:05"));
    expect(planned).toHaveLength(1);
    expect(await memoryBlock(db, tester, at(THU, "10:00"))).toContain(`${CARD_LABEL}, as of 2026-12-01`);

    await keeper.tick(at(THU, "03:30"));
    expect(failing.requests).toHaveLength(1);
    await keeper.tick(at(THU, "04:10"));
    expect(failing.requests).toHaveLength(2);
    const runs = await db.select().from(personNoteRuns).where(eq(personNoteRuns.date, THU));
    expect(runs.map((r) => r.status)).toEqual(["failed", "failed"]);

    // A memory pass that fails that night: no notes step at all (the planner still runs).
    const keeperDown = createMemoryKeeper({
      db, log: noopLog, model: new FakeClaudeModel().script(new Error("down")), checker: new WordChecker(), allowedNumbers: ["*"],
      personNotes: async () => {
        throw new Error("should not run");
      },
      planningPass: async (t) => void planned.push(t.id),
    });
    await db.insert(messageRows).values({ direction: "inbound", contactNumber: ME, content: "busy day", createdAt: at(THU, "12:00") });
    const plannedBefore = planned.length;
    await keeperDown.tick(at("2026-12-04", "03:05"));
    expect(planned).toHaveLength(plannedBefore + 1);
    expect((await db.select().from(personNoteRuns).where(eq(personNoteRuns.date, "2026-12-04")))).toHaveLength(0);
    expect(await db.select().from(plannerRuns)).toHaveLength(0);
  });

  it("a rejected line goes back with its reason; a line still rejected on the last round is dropped", async () => {
    const leaky = "- Started a new medication for sleep (Dec 1, m:cccc3333)";
    const writer = new FakeClaudeModel().script(saves(`${CARD}\n${leaky}`), saves(`${CARD}\n${leaky}`), saves(`${CARD}\n${leaky}`));
    await night(writer, new WordChecker(["medication"]), at(THU, "03:05"));
    expect(writer.requests).toHaveLength(3);
    const back = JSON.stringify(writer.requests[1]!.messages.at(-1));
    expect(back).toContain("Started a new medication for sleep");
    expect(back).toContain("mentions medication");
    const { card, priorities } = await currentNotes(db, tester.id);
    expect(card!.text).toBe(CARD);
    expect(priorities!.text).toBe(PRIORITIES);
  });

  it("an empty note never replaces the last one; two empty notes fail the run, which retries", async () => {
    await night(new FakeClaudeModel().script(saves()), new WordChecker(), at(WED, "03:05"));
    await night(new FakeClaudeModel().script(saves("", `${PRIORITIES}\n- New this week`)), new WordChecker(), at(THU, "03:05"));
    let notes = await currentNotes(db, tester.id);
    expect(notes.card!.text).toBe(CARD);
    expect(notes.card!.asOf).toBe("2026-12-01");
    expect(notes.priorities!.text).toContain("New this week");

    await night(new FakeClaudeModel().script({ tools: [{ name: "save_notes", input: { card: 42 } }] }), new WordChecker(), at("2026-12-04", "03:05"));
    notes = await currentNotes(db, tester.id);
    expect(notes.card!.text).toBe(CARD);
    expect((await db.select().from(personNoteRuns).where(eq(personNoteRuns.date, "2026-12-04"))).map((r) => r.status)).toEqual(["failed"]);
  });

  it("a run cut off midway (left 'started' by a deploy) doesn't block the day: it's retried an hour on", async () => {
    await db.insert(personNoteRuns).values({ testerId: tester.id, date: THU, startedAt: at(THU, "03:05") });
    const writer = new FakeClaudeModel().script(saves());
    await night(writer, new WordChecker(), at(THU, "03:30"));
    expect(writer.requests).toHaveLength(0);
    await night(writer, new WordChecker(), at(THU, "04:10"));
    expect(writer.requests).toHaveLength(1);
    expect((await currentNotes(db, tester.id)).card!.text).toBe(CARD);
  });

  it("a founder's edit is read in the next reply and given to the writer on a weekday and on Sunday's rebuild", async () => {
    await night(new FakeClaudeModel().script(saves()), new WordChecker(), at(THU, "03:05"));
    const edit = "WHO THEY ARE\n- Sam reads best on the train home, never at night.";
    await saveCardEdit(db, tester, edit, "Yanni", at(THU, "11:00"));

    const model = new FakeClaudeModel("Hey Sam!");
    await createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }).reply({ tester, turns: [{ role: "user", text: "hey" }], now: at(THU, "12:00") });
    expect(model.memoryOf()).toContain(edit);

    const friday = new FakeClaudeModel().script(saves());
    await night(friday, new WordChecker(), at("2026-12-04", "03:05"));
    const fridayInput = String(friday.requests[0]!.messages[0]!.content);
    expect(fridayInput).toContain(`THE FOUNDERS' EDIT OF THE CARD (Yanni, ${THU})`);
    expect(fridayInput).toContain(edit);
    expect(fridayInput).toContain("THE CARD AS IT STANDS");

    const sunday = new FakeClaudeModel().script(saves());
    await night(sunday, new WordChecker(), at(SUN, "03:05"));
    const sundayInput = String(sunday.requests[0]!.messages[0]!.content);
    expect(sundayInput).toContain(edit);
    expect(sundayInput).toContain("SUNDAY: rebuild the card");
    expect(sundayInput).not.toContain("THE CARD AS IT STANDS");
  });

});

describe("forgetting and resetting the person notes (#311 PR B)", () => {
  it("'forget X' drops the lines citing it from both notes before the replan reads them", async () => {
    const { root } = await ensureRequiredPages(db, tester, at(WED, "03:00"));
    const created = await createPage(db, tester.id, { kind: "area", title: "The interview", parentId: root.id }, at(WED, "03:00"));
    if (!created.ok) throw new Error(created.error);
    const ref = pageRef(created.value.id);
    await night(
      new FakeClaudeModel().script(saves(`${CARD}\n- Worried about the interview (Dec 2, ${ref})`, `NOW\n- Interview Friday (Dec 2, ${ref})\n- The reading step (Dec 2, m:bbbb2222)`)),
      new WordChecker(),
      at(THU, "03:05"),
    );
    let atReplan = "";
    const result = await runMemoryTool(db, tester, "forget", { pages: [ref] }, {
      at: at(THU, "12:00"),
      budget: { lookups: 0, searches: 0 },
      replan: () => void currentNotes(db, tester.id).then((n) => (atReplan = `${n.card!.text}\n${n.priorities!.text}`)),
      checker: new FakeClaudeModel("SAFE"),
    });
    expect(result.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(atReplan).not.toContain(ref);
    expect(atReplan).toContain("The reading step");
    const { card, priorities } = await currentNotes(db, tester.id);
    expect(`${card!.text}${priorities!.text}`).not.toContain(ref);
  });

  it("a forgotten topic is checked line by line, the founders' pinned edit included", async () => {
    await night(new FakeClaudeModel().script(saves(`${CARD}\n- Her ex keeps texting her`, `NOW\n- Her ex is moving back\n- The reading step`)), new WordChecker(), at(THU, "03:05"));
    await saveCardEdit(db, tester, "WHO THEY ARE\n- Sam, after her ex left\n- Reads on the train", "Stamati", at(THU, "09:00"));
    await scrubNotes(db, tester, { refs: [], topic: "her ex", checker: new WordChecker() });
    const { card, priorities } = await currentNotes(db, tester.id);
    expect(card!.text).toBe("WHO THEY ARE\n- Reads on the train");
    expect(card!.pinned).toBe("WHO THEY ARE\n- Reads on the train");
    expect(priorities!.text).toBe("NOW\n- The reading step");
  });

  it("if the topic check fails, both notes go, and the forget still finishes (hook and replan)", async () => {
    await night(new FakeClaudeModel().script(saves()), new WordChecker(), at(THU, "03:05"));
    // It answers forget's own lookup, then goes down for the notes' line check.
    const down: ClaudeModel = {
      create: async (req) => {
        if (req.system[0]!.text.startsWith("Identify")) return { content: [{ type: "text", text: "{}" }], stopReason: "end_turn", usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } };
        throw new Error("checker down");
      },
      check: async () => {},
    };
    let replanned = false;
    const result = await runMemoryTool(db, tester, "forget", { note: "the interview" }, {
      at: at(THU, "12:00"), budget: { lookups: 0, searches: 0 }, checker: down, replan: () => void (replanned = true),
    });
    expect(result.ok).toBe(true);
    expect(replanned).toBe(true);
    expect(await db.select().from(personNotes)).toHaveLength(0);
  });

  it("'forget everything' and a reset delete both notes; after a reset the writer reads nothing from before it", async () => {
    await night(new FakeClaudeModel().script(saves()), new WordChecker(), at(THU, "03:05"));
    await runMemoryTool(db, tester, "forget", { everything: true }, { at: at(THU, "12:00"), budget: { lookups: 0, searches: 0 }, checker: new FakeClaudeModel("SAFE") });
    expect(await db.select().from(personNotes)).toHaveLength(0);

    await fresh();
    await night(new FakeClaudeModel().script(saves()), new WordChecker(), at("2026-12-04", "03:05"));
    expect(await db.select().from(personNotes)).toHaveLength(2);
    const { coaching } = await ensureRequiredPages(db, tester, at(THU, "13:00"));
    const [source] = await db.insert(messageRows).values({ direction: "inbound", contactNumber: ME, content: "I hate mornings", createdAt: at(THU, "12:30") }).returning();
    const old = await addEntry(db, { pageId: coaching.id, testerId: tester.id, type: "fact", text: "OLD LIFE: hates mornings", learnedOn: THU, sourceMessageId: source!.id }, at(THU, "13:00"));
    expect(old).toBeTruthy();
    await db.update(testers).set({ isTestUser: true }).where(eq(testers.id, tester.id));
    tester = await resetTester(db, await fresh(), at("2026-12-04", "09:00"));
    expect(await db.select().from(personNotes)).toHaveLength(0);
    // #465 X11: a reset now deletes all memory, so the old entry is gone too.
    expect(await db.select().from(memoryEntries).where(eq(memoryEntries.text, "OLD LIFE: hates mornings"))).toHaveLength(0);
    const material = await notesMaterial(db, tester, at("2026-12-05", "03:05"), { rebuild: false });
    expect(material).not.toContain("OLD LIFE");
    expect(material).not.toContain("done, 10 pages");
  });
});

describe("the console's person card (#311 PR B)", () => {
  it("shows the card and priorities on the Progress tab; a founder's edit is saved with their name and pinned", async () => {
    const SECRET = "person-notes-secret";
    const now = at(THU, "11:00");
    const t = await makeApp({ console: { password: "pw", sessionSecret: SECRET, names: ["Yanni", "Stamati"] }, now: () => now });
    try {
      const [row] = await t.db
        .insert(testers)
        .values({ phone: ME, name: "Sam", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at("2026-11-20", "08:00"), contextStartedAt: at("2026-11-20", "08:00") })
        .returning();
      await t.db.insert(personNotes).values([
        { testerId: row!.id, kind: "card", text: CARD, asOf: WED, at: at(THU, "03:05") },
        { testerId: row!.id, kind: "priorities", text: PRIORITIES, asOf: WED, at: at(THU, "03:05") },
      ]);
      const cookie = `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, "Stamati"), SECRET))}`;
      const page = await t.app.inject({ method: "GET", url: `/console/testers/${row!.id}?tab=progress`, headers: { cookie } });
      expect(page.body).toContain("Person card and priorities");
      expect(page.body).toContain("Interview Friday: nervous");

      const edit = "WHO THEY ARE\n- Reads on the train home";
      const saved = await t.app.inject({
        method: "POST",
        url: `/console/testers/${row!.id}/person/card`,
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        payload: new URLSearchParams({ text: edit }).toString(),
      });
      expect(saved.statusCode).toBe(303);
      const { card } = await currentNotes(t.db, row!.id);
      expect(card).toMatchObject({ text: edit, pinned: edit, editedBy: "Stamati" });
    } finally {
      await t.close();
    }
  });
});

describe("what the notes writer reads about their steps (#445)", () => {
  it("their judged steps with each verdict and why, and what they've committed to; nothing from the old plan", async () => {
    const { seedCommitment, seedJudgedStep } = await import("./helpers.js");
    const c = await seedCommitment(db, tester, at("2026-11-29", "12:00"), { commitment: "Read 10 pages a night", rhythm: "Every night at 7" });
    const [MON, TUE] = ["2026-11-30", "2026-12-01"];
    await seedJudgedStep(db, tester, c, MON, "kept", { text: "10 pages of Dune" });
    await seedJudgedStep(db, tester, c, TUE, "missed");
    const material = await notesMaterial(db, tester, at(THU, "03:05"), { rebuild: false });
    expect(material).toContain(`STEPS\n${MON} kept "10 pages of Dune": Their photo shows it\n${TUE} missed "Read 10 pages (${TUE})": No reply that day`);
    expect(material).toMatch(/WHAT THEY'VE COMMITTED TO\n2026-11-29 commitment \(open\): "Read 10 pages a night"\n2026-11-29 rhythm \(open\): "Every night at 7"/);
    for (const gone of ["STEP DAYS", "PLAN HISTORY", "TAKEAWAYS", "Ten pages a night builds the habit"]) expect(material, gone).not.toContain(gone);
  });
});
