import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { flags, memoryFacts, memoryLinks, memoryPages, messages, plans, stepDays, testers, type Message, type Tester } from "../src/db/schema.js";
import type { MediaDescriber } from "../src/memory/describe.js";
import { createMemoryKeeper, daysDue, KEEPER_MAX_ROUNDS, runKeeperTool, writeDay } from "../src/memory/keeper.js";
import { renderPage } from "../src/memory/render.js";
import {
  addFact,
  createPage,
  ensureCorePages,
  ensureGoalPages,
  factRef,
  findPage,
  link,
  messageRef,
  pageRef,
  pathThrough,
  relatedPages,
  searchMemory,
  timeline,
} from "../src/memory/store.js";
import { zonedTime } from "../src/time.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { getTester, resetTester } from "../src/testers/testers.js";
import { DEV, FakeClaudeModel, inboundEvent, makeApp, ME, postWebhook, STRANGER, testPhoto, WESTERN, type TestApp } from "./helpers.js";
import { makeDocx, makePdf } from "../eval/media.js";
import { runMemoryTool } from "../src/memory/coach-tools.js";

const TZ = "America/New_York";
const MON = "2026-11-02";
const TUE = "2026-11-03";
const WED = "2026-11-04";
const THU = "2026-11-05";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent: Logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

let t: TestApp;
beforeEach(async () => {
  t = await makeApp();
});
afterEach(async () => {
  await t.close();
});

async function tester(phone = ME, o: Partial<typeof testers.$inferInsert> = {}): Promise<Tester> {
  const [row] = await t.db
    .insert(testers)
    .values({
      phone,
      name: "Mike",
      goalSlug: "reading",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "assumed_eastern",
      memoryVersion: "v1", // #268: this file tests v1 memory; removed in PR B
      consentAt: at(MON, "08:00"),
      contextStartedAt: at(MON, "08:00"),
      ...o,
    })
    .returning();
  return row!;
}

async function say(who: Tester, direction: "inbound" | "outbound", when: Date, content: string, extra: Partial<Message> = {}): Promise<Message> {
  const [m] = await t.db.insert(messages).values({ direction, contactNumber: who.phone, content, createdAt: when, sentAt: when, ...extra }).returning();
  return m!;
}

const pagesOf = (who: Tester) => t.db.select().from(memoryPages).where(eq(memoryPages.testerId, who.id));
const dailyDocs = async (who: Tester) => (await pagesOf(who)).filter((p) => p.kind === "daily");

function keeper(model: FakeClaudeModel, phones = [ME]) {
  return createMemoryKeeper({ db: t.db, log: silent, model, allowedNumbers: phones });
}

describe("the overnight pass", () => {
  it("files days for testers off the list once ALLOWED_NUMBERS is \"*\" (launched)", async () => {
    const newcomer = await tester(STRANGER);
    await say(newcomer, "inbound", at(MON, "19:30"), "done, 10 pages");
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_daily_doc", input: { title: "Mon Nov 2: 10 pages", summary: "Read 10 pages.", body: "Done." } }] },
      "",
    );
    expect((await keeper(model).tick(at(TUE, "03:00"))).size).toBe(0);
    expect([...(await keeper(model, ["*"]).tick(at(TUE, "03:00"))).values()]).toEqual([[MON]]);
  });

  it("writes exactly one daily doc per texting day at 3 am, none for a silent day, and never runs a day twice", async () => {
    const mike = await tester();
    const m1 = await say(mike, "inbound", at(MON, "19:30"), "done, 10 pages");
    await say(mike, "outbound", at(MON, "19:31"), "LFG Mike!");
    // Tuesday: silence. Wednesday: one text.
    await say(mike, "inbound", at(WED, "20:00"), "did it again");

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_daily_doc", input: { title: "Mon Nov 2: 10 pages", summary: "Read 10 pages.", body: `Done at 7:30 (${messageRef(m1.id)}).` } }] },
      "",
      { tools: [{ name: "write_daily_doc", input: { title: "Wed Nov 4: 10 pages", summary: "Read again.", body: "Done." } }] },
      "",
    );
    const k = keeper(model);

    // Before 3 am Tuesday, Monday isn't over for memory yet.
    expect((await k.tick(at(TUE, "02:59"))).size).toBe(0);
    expect(await dailyDocs(mike)).toHaveLength(0);

    expect([...(await k.tick(at(TUE, "03:00"))).values()]).toEqual([[MON]]);
    expect((await dailyDocs(mike)).map((d) => d.date)).toEqual([MON]);

    // Wednesday 3 am files Tuesday: no texts, so no doc and no Claude call.
    const calls = model.requests.length;
    await k.tick(at(WED, "03:00"));
    expect(model.requests.length).toBe(calls);
    expect((await getTester(t.db, mike.id))!.memoryThrough).toBe(TUE);

    await k.tick(at(THU, "03:00"));
    await k.tick(at(THU, "03:30"));
    await k.tick(at(THU, "09:00"));
    const docs = await dailyDocs(mike);
    expect(docs.map((d) => d.date).sort()).toEqual([MON, WED]);
    expect(docs.find((d) => d.date === MON)!.title).toBe("Mon Nov 2: 10 pages");
    expect(model.requests.length).toBe(4);
  });

  it("writes a plain daily doc when Claude never does, so every texting day still has one", async () => {
    const mike = await tester();
    await say(mike, "inbound", at(MON, "19:30"), "done");
    const model = new FakeClaudeModel("Nothing to file.");
    expect(await writeDay(t.db, model, mike, MON, at(TUE, "03:00"))).toBe(true);
    const [doc] = await dailyDocs(mike);
    expect(doc!.summary).toBe("1 text from them; no summary written.");
  });

  it("stops after its round limit", async () => {
    const mike = await tester();
    const m = await say(mike, "inbound", at(MON, "19:30"), "my sister Ana reads with me");
    const self = (await ensureCorePages(t.db, mike, at(MON, "20:00"))).self;
    const model = new FakeClaudeModel();
    for (let i = 0; i < KEEPER_MAX_ROUNDS + 3; i++) {
      model.script({ tools: [{ name: "add_fact", input: { page: pageRef(self.id), text: `fact ${i}`, source: messageRef(m.id) } }] });
    }
    await writeDay(t.db, model, mike, MON, at(TUE, "03:00"));
    expect(model.requests).toHaveLength(KEEPER_MAX_ROUNDS);
    expect(model.requests.at(-1)!.toolChoice).toBe("none");
  });

  it("reads the day's texts with refs, photos by their description, and the tester's core pages", async () => {
    const mike = await tester();
    const m = await say(mike, "inbound", at(MON, "19:30"), "page 112!", { mediaUrl: "https://cdn/x.jpg", mediaContentType: "image/jpeg", description: "A book open at page 112" });
    const model = new FakeClaudeModel();
    await writeDay(t.db, model, mike, MON, at(TUE, "03:00"));
    const req = model.requests[0]!;
    const texts = JSON.stringify(req.messages);
    expect(texts).toContain(messageRef(m.id));
    expect(texts).toContain("[photo: A book open at page 112] page 112!");
    expect(req.system[1]!.text).toContain("Mike (the tester)");
    expect(req.system[1]!.text).toContain("How they like to be coached");
    expect(req.system[1]!.text).toContain("Goal: Read & learn more (books, ideas, any topic)");
  });

  // #219: it filed a voice note the coach had counted as "no proof sent" (the plan asked for a video).
  it("reads what the app recorded for the day: a step done with proof of another kind than planned", async () => {
    const mike = await tester();
    await say(mike, "inbound", at(MON, "15:10"), "", { mediaUrl: "https://cdn/v.caf", mediaContentType: "audio/x-caf", transcript: "Finished the routine, gotta run" });
    await t.db.insert(stepDays).values({
      testerId: mike.id,
      date: MON,
      status: "done",
      step: "3 min desk stretches",
      proofVerdict: "plausible",
      proofSeen: "Voice note saying he finished the 3-minute routine",
      stepProof: "10 sec video of one move",
    });
    const model = new FakeClaudeModel();
    await writeDay(t.db, model, mike, MON, at(TUE, "03:00"));
    const texts = JSON.stringify(model.requests[0]!.messages);
    expect(texts).toContain('THE STEP THAT DAY: \\"3 min desk stretches\\", marked done; the proof that counted: Voice note saying he finished the 3-minute routine');
  });

  it("reads a missed day as missed, and says when no step was recorded", async () => {
    const mike = await tester();
    await say(mike, "inbound", at(MON, "21:00"), "did it, forgot the pic");
    await say(mike, "inbound", at(TUE, "12:00"), "rest day vibes");
    await t.db.insert(stepDays).values({ testerId: mike.id, date: MON, status: "missed", step: "20 pages", note: "No proof sent" });
    const model = new FakeClaudeModel();
    await writeDay(t.db, model, mike, MON, at(TUE, "03:00"));
    await writeDay(t.db, model, mike, TUE, at(WED, "03:00"));
    expect(JSON.stringify(model.requests[0]!.messages)).toContain('THE STEP THAT DAY: \\"20 pages\\", missed (ZOH\'s note: No proof sent)');
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("THE STEP THAT DAY: none recorded");
    expect(await dailyDocs(mike)).toHaveLength(2);
  });

  it("backfills up to 14 days on a tester's first run, never before their context started", async () => {
    const mike = await tester(ME, { contextStartedAt: at("2026-10-01", "08:00") });
    expect(daysDue(mike, at(THU, "03:00"))).toHaveLength(14);
    expect(daysDue(mike, at(THU, "03:00"))[0]).toBe("2026-10-22");
    const fresh = await tester(DEV, { contextStartedAt: at(TUE, "08:00") });
    expect(daysDue(fresh, at(THU, "03:00"))).toEqual([TUE, WED]);
    expect(daysDue({ ...fresh, memoryThrough: TUE }, at(THU, "02:00"))).toEqual([]);
  });

  it("only runs for allowed testers", async () => {
    const other = await tester(WESTERN);
    await say(other, "inbound", at(MON, "19:30"), "hi");
    const model = new FakeClaudeModel();
    await keeper(model, [ME]).tick(at(TUE, "03:00"));
    expect(model.requests).toHaveLength(0);
  });

  it("waits an hour after a failed day instead of retrying every minute", async () => {
    const mike = await tester();
    await say(mike, "inbound", at(MON, "19:30"), "done");
    const model = new FakeClaudeModel().script(new Error("overloaded"));
    const k = keeper(model);
    await k.tick(at(TUE, "03:00"));
    await k.tick(at(TUE, "03:01"));
    expect(model.requests).toHaveLength(1);
    expect((await getTester(t.db, mike.id))!.memoryThrough).toBeNull();
    await k.tick(at(TUE, "04:01"));
    expect(model.requests.length).toBeGreaterThan(1);
    expect((await getTester(t.db, mike.id))!.memoryThrough).toBe(MON);
  });
});

describe("facts cite the tester's own texts", () => {
  async function ctxFor(who: Tester) {
    return { db: t.db, tester: who, date: MON, at: at(TUE, "03:00"), wroteDoc: false };
  }

  it("creates a cited person page linked to the tester's page", async () => {
    const mike = await tester();
    const m = await say(mike, "inbound", at(MON, "19:30"), "my dog Max helps me sleep");
    const { self } = await ensureCorePages(t.db, mike, at(MON, "20:00"));
    const out = await runKeeperTool(await ctxFor(mike), "create_page", {
      kind: "subject",
      title: "Max (his dog)",
      summary: "His dog; helps him sleep.",
      facts: [{ text: "Max helps him sleep", source: messageRef(m.id) }],
    });
    expect(out.ok).toBe(true);
    const max = (await pagesOf(mike)).find((p) => p.title === "Max (his dog)")!;
    const [fact] = await t.db.select().from(memoryFacts).where(eq(memoryFacts.pageId, max.id));
    expect(fact!.sourceMessageId).toBe(m.id);
    expect(fact!.day).toBe(MON);
    expect((await relatedPages(t.db, max)).map((p) => p.id)).toEqual([self.id]);
  });

  it("rejects a fact citing another tester's text, ZOH's own text, or nothing real", async () => {
    const mike = await tester();
    const other = await tester(DEV);
    const theirs = await say(other, "inbound", at(MON, "19:30"), "my brother Leo");
    const zoh = await say(mike, "outbound", at(MON, "19:31"), "Your sister Ana sounds great");
    const { self } = await ensureCorePages(t.db, mike, at(MON, "20:00"));
    const ctx = await ctxFor(mike);
    for (const source of [messageRef(theirs.id), messageRef(zoh.id), "m:deadbeef", "not-a-ref"]) {
      const out = await runKeeperTool(ctx, "add_fact", { page: pageRef(self.id), text: "has a brother Leo", source });
      expect(out.ok, source).toBe(false);
    }
    const bad = await runKeeperTool(ctx, "create_page", { kind: "person", title: "Leo", summary: "x", facts: [{ text: "x", source: messageRef(theirs.id) }] });
    expect(bad.ok).toBe(false);
    expect(await t.db.select().from(memoryFacts).where(eq(memoryFacts.testerId, mike.id))).toHaveLength(0);
    expect((await pagesOf(mike)).map((p) => p.kind).sort()).toEqual(["preferences", "self"]);
  });

  it("never finds another tester's page or fact by ref", async () => {
    const mike = await tester();
    const other = await tester(DEV);
    const m = await say(other, "inbound", at(MON, "19:30"), "x");
    const theirs = await createPage(t.db, other.id, { kind: "person", title: "Leo", summary: "" }, at(MON, "20:00"));
    const fact = await addFact(t.db, theirs, { text: "secret", sourceMessageId: m.id }, at(MON, "20:00"));
    expect(await findPage(t.db, mike.id, pageRef(theirs.id))).toBeUndefined();
    const ctx = await ctxFor(mike);
    expect((await runKeeperTool(ctx, "open_page", { page: pageRef(theirs.id) })).ok).toBe(false);
    expect((await runKeeperTool(ctx, "remove_fact", { fact: factRef(fact.id) })).ok).toBe(false);
  });

  it("keeps stated preferences on the preferences page and voice on their own page", async () => {
    const mike = await tester();
    const m = await say(mike, "inbound", at(MON, "19:30"), "less hype pls lol");
    const { self, preferences } = await ensureCorePages(t.db, mike, at(MON, "20:00"));
    const ctx = await ctxFor(mike);
    expect((await runKeeperTool(ctx, "add_fact", { page: pageRef(self.id), text: "less hype", source: messageRef(m.id), section: "stated" })).ok).toBe(false);
    expect((await runKeeperTool(ctx, "add_fact", { page: pageRef(preferences.id), text: "less hype", source: messageRef(m.id), section: "stated" })).ok).toBe(true);
    expect((await runKeeperTool(ctx, "add_fact", { page: pageRef(self.id), text: "texts in lowercase, says lol", source: messageRef(m.id), section: "voice" })).ok).toBe(true);
  });

  it("carries style notes saved before memory over as stated preferences", async () => {
    const mike = await tester(ME, { styleNotes: "no emojis; gentler" });
    const { preferences } = await ensureCorePages(t.db, mike, at(MON, "20:00"));
    const text = await renderPage(t.db, mike, preferences);
    expect(text).toContain("Stated (they said so; always wins):\n- no emojis\n- gentler");
  });
});

describe("learned preferences need a pattern", () => {
  it(`refuses one from a single moment, and allows it after 3 observations on 3 different days`, async () => {
    const mike = await tester();
    const days = [MON, TUE, WED];
    const sources = [];
    for (const d of days) sources.push(await say(mike, "inbound", at(d, "08:05"), "ok ok im up, doing it"));
    const learn = { pattern: "replies fast to challenges", text: "Challenges work: lead with one." };

    const ctx = (date: string) => ({ db: t.db, tester: mike, date, at: at(date, "23:00"), wroteDoc: false });
    await runKeeperTool(ctx(MON), "record_observation", { pattern: learn.pattern, text: "Replied in 2 min to a challenge", source: messageRef(sources[0]!.id) });
    expect((await runKeeperTool(ctx(MON), "learn_preference", learn)).ok).toBe(false);
    // Two on the same day still isn't a pattern.
    await runKeeperTool(ctx(MON), "record_observation", { pattern: learn.pattern, text: "Again", source: messageRef(sources[0]!.id) });
    await runKeeperTool(ctx(TUE), "record_observation", { pattern: learn.pattern, text: "Replied fast again", source: messageRef(sources[1]!.id) });
    expect((await runKeeperTool(ctx(TUE), "learn_preference", learn)).ok).toBe(false);
    await runKeeperTool(ctx(WED), "record_observation", { pattern: learn.pattern, text: "And again", source: messageRef(sources[2]!.id) });
    expect((await runKeeperTool(ctx(WED), "learn_preference", learn)).ok).toBe(true);

    const learned = await t.db.select().from(memoryFacts).where(and(eq(memoryFacts.testerId, mike.id), eq(memoryFacts.section, "learned")));
    expect(learned.map((f) => f.text)).toEqual([learn.text]);
  });
});

describe("goal paths", () => {
  async function switched(who: Tester, from: string, to: string, reason: string, when: Date) {
    await t.db.insert(flags).values({ testerId: who.id, kind: "goal_switch", detail: `${from} → ${to}: ${reason}`, createdAt: when });
  }

  it("links goal pages in the order they had them and reads the whole path from either end", async () => {
    const mike = await tester(ME, { goalSlug: "exercise" });
    await switched(mike, "reading", "bedtime", "reading at night kept him up", at(MON, "10:00"));
    await switched(mike, "bedtime", "exercise", "sleep is fine now, wants to move", at(WED, "10:00"));
    await t.db.insert(plans).values([
      { testerId: mike.id, goalSlug: "exercise", status: "locked", version: 1, step: "10 push-ups", stepTime: "07:00", days: ["mon", "wed", "fri"], proof: "photo", reason: "Start small.", lockedAt: at(WED, "11:00") },
      { testerId: mike.id, goalSlug: "exercise", status: "locked", version: 2, step: "20 push-ups", stepTime: "07:00", days: ["mon", "wed", "fri"], proof: "photo", reason: "Building up.", lockedAt: at(THU, "11:00") },
    ]);
    const pages = await ensureGoalPages(t.db, mike, at(THU, "12:00"));
    expect(pages.map((p) => [p.goalSlug, p.status])).toEqual([
      ["reading", "past"],
      ["bedtime", "past"],
      ["exercise", "active"],
    ]);

    const [reading, , exercise] = pages;
    const forward = await pathThrough(t.db, reading!);
    const backward = await pathThrough(t.db, exercise!);
    expect(forward.map((p) => p.goalSlug)).toEqual(["reading", "bedtime", "exercise"]);
    expect(backward.map((p) => p.goalSlug)).toEqual(["reading", "bedtime", "exercise"]);

    const text = await renderPage(t.db, mike, exercise!);
    expect(text).toMatch(/Goal path, first to latest: .*Goal: Read & learn more \(books, ideas, any topic\) .*→ .*Goal: Sleep better \[switched Nov 2: reading at night kept him up\] → .*Goal: Get fitter \(this page\) \[switched Nov 4: sleep is fine now, wants to move\]/);
    expect(text).toContain("Step path, first to latest: v1 (Nov 4): 10 push-ups → v2 (Nov 5): 20 push-ups (current)");

    // Running it again changes nothing.
    await ensureGoalPages(t.db, mike, at(THU, "13:00"));
    expect(await t.db.select().from(memoryLinks).where(eq(memoryLinks.kind, "leads_to"))).toHaveLength(2);
  });

  it("shows related links on both pages", async () => {
    const mike = await tester();
    const ana = await createPage(t.db, mike.id, { kind: "person", title: "Ana (his sister)", summary: "" }, at(MON, "20:00"));
    const [goal] = await ensureGoalPages(t.db, mike, at(MON, "20:00"));
    await link(t.db, mike.id, ana.id, goal!.id, "related");
    await link(t.db, mike.id, goal!.id, ana.id, "related");
    expect((await relatedPages(t.db, ana)).map((p) => p.id)).toEqual([goal!.id]);
    expect((await relatedPages(t.db, goal!)).map((p) => p.id)).toEqual([ana.id]);
    expect(await renderPage(t.db, mike, goal!)).toContain(`Related: ${pageRef(ana.id)} Ana (his sister)`);
    expect(await t.db.select().from(memoryLinks).where(eq(memoryLinks.kind, "related"))).toHaveLength(1);
  });
});

describe("search and the timeline", () => {
  it("finds facts, pages and texts by word form, only for this tester and never forgotten texts", async () => {
    const mike = await tester();
    const other = await tester(DEV);
    const m = await say(mike, "inbound", at(MON, "19:30"), "my knee was hurting after running");
    await say(other, "inbound", at(MON, "19:30"), "my knee is fine");
    const page = await createPage(t.db, mike.id, { kind: "subject", title: "Left knee", summary: "Sore after runs" }, at(MON, "20:00"));
    await addFact(t.db, page, { text: "Knee hurts after long runs", sourceMessageId: m.id }, at(MON, "20:00"));

    const hits = await searchMemory(t.db, mike, "knee run");
    expect(hits.map((h) => h.ref)).toEqual(expect.arrayContaining([pageRef(page.id), messageRef(m.id)]));
    expect(hits.some((h) => h.text === "my knee is fine")).toBe(false);

    await t.db.insert((await import("../src/db/schema.js")).memoryForgotten).values({ testerId: mike.id, messageId: m.id });
    expect((await searchMemory(t.db, mike, "hurting")).some((h) => h.ref === messageRef(m.id))).toBe(false);
  });

  it("lists pages, daily docs and media newest first", async () => {
    const mike = await tester();
    await say(mike, "inbound", at(MON, "08:00"), "", { mediaUrl: "https://cdn/a.caf", mediaContentType: "audio/x-caf", transcript: "ran 3 miles" });
    const ana = await createPage(t.db, mike.id, { kind: "person", title: "Ana (his sister)", summary: "Reads with him" }, at(MON, "09:00"));
    await say(mike, "inbound", at(MON, "10:00"), "", { mediaUrl: "https://cdn/b.jpg", mediaContentType: "image/jpeg", description: "Dune open at page 40" });
    const items = await timeline(t.db, mike, 30);
    expect(items.map((i) => [i.kind, i.summary])).toEqual([
      ["photo", "Dune open at page 40"],
      ["person", "Reads with him"],
      ["voice note", "ran 3 miles"],
    ]);
    expect(items[1]!.ref).toBe(pageRef(ana.id));
  });
});

describe("media goes into memory as it arrives", () => {
  class FakeDescriber implements MediaDescriber {
    calls: { caption?: string; at: number }[] = [];
    async describe(_image: unknown, caption?: string) {
      this.calls.push({ caption, at: performance.now() });
      return "Dune open at page 112";
    }
    documents: unknown[] = [];
    async describeDocument(doc: unknown) {
      this.documents.push(doc);
      return "An essay draft about a lighthouse keeper";
    }
  }

  it("describes a photo right after the reply is sent, and search finds it at once", async () => {
    await t.close();
    const describer = new FakeDescriber();
    t = await makeApp({ describer });
    await postWebhook(t, inboundEvent({ content: "pages done", media_url: "https://cdn.example/photo.jpg" }));
    await t.queue.idle();
    const [stored] = await t.db.select().from(messages).where(eq(messages.direction, "inbound"));
    expect(stored!.description).toBe("Dune open at page 112");
    expect(describer.calls[0]!.caption).toBe("pages done");
    expect(describer.calls[0]!.at).toBeGreaterThan(t.sendblue.sends[0]!.at);

    const mike = (await t.db.select().from(testers))[0]!;
    expect((await searchMemory(t.db, mike, "Dune")).map((h) => h.ref)).toContain(messageRef(stored!.id));
    expect((await timeline(t.db, mike))[0]!.summary).toBe("Dune open at page 112 · pages done");
  });

  it("makes a voice note searchable by its transcript right away", async () => {
    await postWebhook(t, inboundEvent({ content: "", media_url: "https://cdn.example/note.caf" }));
    await t.queue.idle();
    const mike = (await t.db.select().from(testers))[0]!;
    const hits = await searchMemory(t.db, mike, "run");
    expect(hits[0]!.where).toBe("their voice note");
    expect(hits[0]!.text).toBe("I went for a run this morning");
  });

  it("never lets a failed description touch the reply", async () => {
    await t.close();
    const down = async () => { throw new Error("Claude down"); };
    t = await makeApp({ describer: { describe: down, describeDocument: down } });
    await postWebhook(t, inboundEvent({ media_url: "https://cdn.example/photo.jpg" }));
    await t.queue.idle();
    expect(t.sendblue.sends).toHaveLength(1);
    const [stored] = await t.db.select().from(messages).where(eq(messages.direction, "inbound"));
    expect(stored!.status).toBe("REPLIED");
    expect(stored!.description).toBeNull();
  });
});

describe("stop and reset", () => {
  it("keeps memory when a tester texts stop, and wipes it on a dev-account reset", async () => {
    await postWebhook(t, inboundEvent({ from_number: DEV, number: DEV, content: "hi" }));
    await t.queue.idle();
    let dev = (await t.db.select().from(testers).where(eq(testers.phone, DEV)))[0]!;
    const m = (await t.db.select().from(messages).where(eq(messages.direction, "inbound")))[0]!;
    const { self } = await ensureCorePages(t.db, dev, new Date());
    await addFact(t.db, self, { text: "likes dogs", sourceMessageId: m.id }, new Date());

    await postWebhook(t, inboundEvent({ from_number: DEV, number: DEV, content: "stop" }));
    await t.queue.idle();
    expect(await pagesOf(dev)).toHaveLength(2);

    dev = (await getTester(t.db, dev.id))!;
    dev = await resetTester(t.db, { ...dev, memoryThrough: MON }, new Date());
    expect(await pagesOf(dev)).toHaveLength(0);
    expect(await t.db.select().from(memoryFacts).where(eq(memoryFacts.testerId, dev.id))).toHaveLength(0);
    expect(dev.memoryThrough).toBeNull();
  });
});

describe("the coach reads memory once the plan is locked (part 2)", () => {
  async function lockedPlan(who: Tester) {
    await t.db.insert(plans).values({
      testerId: who.id, goalSlug: "reading", status: "locked", version: 1, step: "10 pages", stepTime: "21:00",
      days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "Habit.", startDate: MON, lockedAt: at(MON, "08:00"),
    });
  }
  const turnsFor = (text: string) => [{ role: "user" as const, text }];

  it("gives an active tester their page, preferences, goal page, the last 7 daily docs and the index, cached; nobody else gets it", async () => {
    const mike = await tester();
    await lockedPlan(mike);
    const m = await say(mike, "inbound", at(MON, "19:30"), "my sister Ana reads with me");
    const { self } = await ensureCorePages(t.db, mike, at(MON, "20:00"));
    await ensureGoalPages(t.db, mike, at(MON, "20:00"));
    await addFact(t.db, self, { text: "has a sister Ana", sourceMessageId: m.id }, at(MON, "20:00"));
    const ana = await createPage(t.db, mike.id, { kind: "person", title: "Ana (his sister)", summary: "Reads with him" }, at(MON, "20:00"));
    for (let i = 1; i <= 9; i++) {
      const date = `2026-10-${String(20 + i).padStart(2, "0")}`;
      await createPage(t.db, mike.id, { kind: "daily", date, title: `Day doc ${date}`, summary: "", body: "" }, at(MON, "20:00"));
    }
    const model = new FakeClaudeModel("Love that.");
    const coach = createCoach({ db: t.db, model, voice: "VOICE" });
    await coach.reply({ tester: mike, turns: turnsFor("hi"), now: at(TUE, "09:00") });

    const req = model.requests[0]!;
    // #200: the core, the parts this reply loads, the memory block (each cached), then the state.
    expect(req.system).toHaveLength(4);
    expect(req.system[2]!.text).toBe(model.memoryOf());
    expect(req.system[2]!.cache_control).toEqual({ type: "ephemeral" });
    const memory = model.memoryOf()!;
    expect(memory).toContain("Mike (the tester)");
    expect(memory).toContain("- f:");
    expect(memory).toContain("has a sister Ana");
    expect(memory).toContain("How they like to be coached");
    expect(memory).toContain("Goal: Read & learn more (books, ideas, any topic)");
    expect(memory).toContain("Day doc 2026-10-29");
    expect(memory).toContain("Day doc 2026-10-23");
    const recentDays = memory.slice(memory.indexOf("RECENT DAYS"), memory.indexOf("INDEX ("));
    expect(recentDays).not.toContain("Day doc 2026-10-22");
    expect(recentDays.match(/Day doc /g)).toHaveLength(7);
    expect(memory).toContain(`${pageRef(ana.id)} [person] Ana (his sister) — Reads with him`);
    expect(model.stateOf()).toContain("STATE");
    expect(req.tools.map((x) => x.name)).toEqual(expect.arrayContaining(["open_pages", "search_memory", "forget", "save_preference"]));

    // A nudge gets the same block.
    await coach.nudge!({ tester: mike, turns: [], now: at(TUE, "09:05"), moment: "kickoff" });
    expect(model.memoryOf()).toBe(memory);

    // Before the plan locks: no memory block and no lookups, just save_preference.
    const planning = { ...mike, phase: "planning" as const };
    await coach.reply({ tester: planning, turns: turnsFor("hi"), now: at(TUE, "09:10") });
    // #200: the core and plan agreement, then the state; no memory block.
    expect(model.requests.at(-1)!.system).toHaveLength(3);
    expect(model.memoryOf()).toBeUndefined();
    const names = model.requests.at(-1)!.tools.map((x) => x.name);
    expect(names).toContain("save_preference");
    expect(names).not.toContain("open_pages");
  });

  it("reads today's and yesterday's texts word for word, never fewer than 30; the whole conversation before the plan locks", async () => {
    const now = Date.now();
    const mike = await tester(ME, { contextStartedAt: new Date(now - 10 * 86_400_000) });
    for (let i = 0; i < 40; i++) await say(mike, i % 2 ? "outbound" : "inbound", new Date(now - 5 * 86_400_000 + i * 60_000), `old ${i}`);
    await postWebhook(t, inboundEvent({ content: "today" }));
    await t.queue.idle();
    expect(t.replier.received[0]).toHaveLength(30);
    expect(t.replier.received[0]!.at(-1)!.text).toBe("today");

    // A busy two days: all of them, even past 30.
    for (let i = 0; i < 34; i++) await say(mike, i % 2 ? "outbound" : "inbound", new Date(now - 60 * 60_000 + i * 1_000), `recent ${i}`);
    await postWebhook(t, inboundEvent({ content: "again" }));
    await t.queue.idle();
    expect(t.replier.received[1]!.map((x) => x.text).filter((x) => x.startsWith("old"))).toEqual([]);
    expect(t.replier.received[1]!.length).toBeGreaterThanOrEqual(36);

    // Before the plan locks: everything since their context started.
    await t.db.update(testers).set({ phase: "planning" }).where(eq(testers.id, mike.id));
    await postWebhook(t, inboundEvent({ content: "planning" }));
    await t.queue.idle();
    expect(t.replier.received[2]!.filter((x) => x.text.startsWith("old"))).toHaveLength(40);
  });

  it("caps lookups at 5 a reply, 2 of them searches, and never reaches another tester's memory", async () => {
    const mike = await tester();
    const other = await tester(DEV);
    const theirs = await createPage(t.db, other.id, { kind: "person", title: "Leo", summary: "" }, at(MON, "20:00"));
    const mine = await createPage(t.db, mike.id, { kind: "person", title: "Ana", summary: "his sister" }, at(MON, "20:00"));
    const ctx = () => ({ at: at(TUE, "09:00"), budget });
    let budget = { lookups: 0, searches: 0 };
    expect((await runMemoryTool(t.db, mike, "open_pages", { pages: [pageRef(theirs.id)] }, ctx())).ok && budget.lookups).toBe(1);
    expect(JSON.stringify(await runMemoryTool(t.db, mike, "open_pages", { pages: [pageRef(theirs.id)] }, ctx()))).toContain("no such page");
    expect((await runMemoryTool(t.db, mike, "search_memory", { query: "Leo" }, ctx())).ok).toBe(true);
    expect((await runMemoryTool(t.db, mike, "search_memory", { query: "sister" }, ctx())).ok).toBe(true);
    expect((await runMemoryTool(t.db, mike, "search_memory", { query: "Ana" }, ctx())).ok).toBe(false);
    expect((await runMemoryTool(t.db, mike, "open_pages", { pages: [pageRef(mine.id)] }, ctx())).ok).toBe(true);
    expect((await runMemoryTool(t.db, mike, "open_pages", { pages: [pageRef(mine.id)] }, ctx())).ok).toBe(false);

    budget = { lookups: 0, searches: 0 };
    expect((await runMemoryTool(t.db, mike, "open_pages", { pages: Array(6).fill(pageRef(mine.id)) }, ctx())).ok).toBe(false);
    const found = await runMemoryTool(t.db, mike, "search_memory", { query: "Leo" }, ctx());
    expect(found.ok && found.message).toContain("Nothing found");
  });

  it("saves a stated preference during the reply, citing their text; the next reply's memory shows it and drops the learned one it overrides", async () => {
    const mike = await tester();
    await lockedPlan(mike);
    const m = await say(mike, "inbound", at(TUE, "09:00"), "less hype pls, it's too much");
    const { preferences } = await ensureCorePages(t.db, mike, at(MON, "23:00"));
    const learned = await addFact(t.db, preferences, { text: "Hype works: lead with energy", sourceMessageId: m.id, section: "learned", label: "replies to hype" }, at(MON, "23:00"));
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "save_preference", input: { preference: "less hype", replaces: [factRef(learned.id)] } }] },
      "Got it, dialing it back.",
    );
    const coach = createCoach({ db: t.db, model, voice: "VOICE" });
    await coach.reply({ tester: mike, turns: turnsFor("less hype pls, it's too much"), now: at(TUE, "09:01"), messageId: m.id });
    const stated = await t.db.select().from(memoryFacts).where(and(eq(memoryFacts.testerId, mike.id), eq(memoryFacts.section, "stated")));
    expect(stated.map((f) => [f.text, f.sourceMessageId])).toEqual([["less hype", m.id]]);

    await coach.reply({ tester: (await getTester(t.db, mike.id))!, turns: turnsFor("ok"), now: at(TUE, "09:05") });
    const memory = model.memoryOf()!;
    expect(memory).toMatch(/Stated \(they said so; always wins\):\n- f:\w+ less hype/);
    expect(memory).not.toContain("Hype works");
    expect(model.stateOf()).toContain("Style notes: less hype");
  });

  it("forgets: facts go and their texts stop being searched or filed; everything wipes memory; stop keeps it", async () => {
    const mike = await tester();
    await lockedPlan(mike);
    const m = await say(mike, "inbound", at(MON, "19:30"), "I hate my job at the bank");
    const keep = await say(mike, "inbound", at(MON, "19:40"), "Ana reads with me");
    const { self } = await ensureCorePages(t.db, mike, at(MON, "23:00"));
    const fact = await addFact(t.db, self, { text: "Hates his job at the bank", sourceMessageId: m.id }, at(MON, "23:00"));
    await addFact(t.db, self, { text: "Reads with his sister Ana", sourceMessageId: keep.id }, at(MON, "23:00"));
    const ctx = { at: at(TUE, "09:00"), budget: { lookups: 0, searches: 0 } };

    expect((await runMemoryTool(t.db, mike, "forget", { facts: [factRef(fact.id)] }, ctx)).ok).toBe(true);
    expect(await findFactText(mike, "Hates his job")).toBe(false);
    expect((await searchMemory(t.db, mike, "bank")).length).toBe(0);
    expect((await runMemoryTool(t.db, mike, "forget", { note: "his job" }, ctx)).ok).toBe(true);
    expect(await renderPage(t.db, mike, (await ensureCorePages(t.db, mike, ctx.at)).preferences)).toContain("Asked to forget (never bring up, never file):\n- his job");
    // The overnight pass never sees the forgotten text again.
    const model = new FakeClaudeModel();
    await writeDay(t.db, model, mike, MON, at(TUE, "03:00"));
    expect(JSON.stringify(model.requests[0]!.messages)).not.toContain("bank");
    expect(JSON.stringify(model.requests[0]!.messages)).toContain("Ana reads with me");

    // A person or thing with its own page: the whole page goes, and its texts with it.
    const dogText = await say(mike, "inbound", at(MON, "19:50"), "my dog Max helps me sleep");
    const max = await createPage(t.db, mike.id, { kind: "person", title: "Max (his dog)", summary: "His dog; helps him sleep." }, at(MON, "23:00"));
    await addFact(t.db, max, { text: "Helps him sleep", sourceMessageId: dogText.id }, at(MON, "23:00"));
    await link(t.db, mike.id, self.id, max.id, "related");
    const sam = await tester("+15550002222");
    const samPage = await createPage(t.db, sam.id, { kind: "person", title: "Rex (her dog)" }, at(MON, "23:00"));
    expect((await runMemoryTool(t.db, mike, "forget", { pages: [pageRef(samPage.id)] }, ctx)).ok).toBe(false);
    expect((await runMemoryTool(t.db, mike, "forget", { pages: [pageRef(self.id)] }, ctx)).ok).toBe(false);
    expect((await runMemoryTool(t.db, mike, "forget", { pages: [pageRef(max.id)] }, ctx)).ok).toBe(true);
    expect((await pagesOf(mike)).map((p) => p.title)).not.toContain("Max (his dog)");
    expect(await findFactText(mike, "Helps him sleep")).toBe(false);
    expect(await searchMemory(t.db, mike, "Max")).toEqual([]);
    expect((await timeline(t.db, mike)).map((i) => i.title)).not.toContain("Max (his dog)");
    // A note stays, so later replies and the overnight pass know it was forgotten on purpose.
    expect(await renderPage(t.db, mike, (await ensureCorePages(t.db, mike, ctx.at)).preferences)).toContain("- Max (his dog)");
    expect(await pagesOf(sam)).toHaveLength(1);
    // A subject page (a place, group, event or thing) goes the same way.
    const clubText = await say(mike, "inbound", at(MON, "20:00"), "joined the Riverside running club");
    const club = await createPage(t.db, mike.id, { kind: "subject", title: "Riverside running club", summary: "A club he joined." }, at(MON, "23:00"));
    await addFact(t.db, club, { text: "Joined in October", sourceMessageId: clubText.id }, at(MON, "23:00"));
    await link(t.db, mike.id, self.id, club.id, "related");
    const gone = await runMemoryTool(t.db, mike, "forget", { pages: [pageRef(club.id)] }, ctx);
    expect(gone.ok && gone.message).toContain("Riverside running club");
    expect((await pagesOf(mike)).map((p) => p.title)).not.toContain("Riverside running club");
    expect(await findFactText(mike, "Joined in October")).toBe(false);
    expect(await searchMemory(t.db, mike, "Riverside")).toEqual([]);
    expect((await t.db.select().from(memoryLinks).where(eq(memoryLinks.testerId, mike.id))).map((l) => l.toPageId)).not.toContain(club.id);

    const all = await runMemoryTool(t.db, mike, "forget", { everything: true }, ctx);
    expect(all.ok).toBe(true);
    expect(await pagesOf(mike)).toHaveLength(0);
    const after = (await getTester(t.db, mike.id))!;
    expect(after.memorySince).toEqual(ctx.at);
    expect(after.styleNotes).toBe("");
    expect(await searchMemory(t.db, after, "Ana")).toEqual([]);
  });

  async function findFactText(who: Tester, text: string): Promise<boolean> {
    const rows = await t.db.select().from(memoryFacts).where(eq(memoryFacts.testerId, who.id));
    return rows.some((r) => r.text.startsWith(text));
  }

  it("logs each reply's tokens on the text it answered", async () => {
    await t.close();
    const { db } = await (await import("./helpers.js")).makeDb();
    const model = new FakeClaudeModel().script({ tools: [{ name: "save_preference", input: { preference: "no emojis" } }] }, "Got it.");
    t = await makeApp({ replier: createCoach({ db, model, voice: "VOICE" }) });
    await postWebhook(t, inboundEvent({ content: "no emojis pls" }));
    await t.queue.idle();
    const [inbound] = await t.db.select().from(messages).where(eq(messages.direction, "inbound"));
    expect(inbound!.timings).toMatchObject({ claude_input_tokens: 2000, claude_cache_read_tokens: 8000, claude_cache_write_tokens: 0, claude_output_tokens: 100 });
  });

  it("shows older photos to the coach by their description", async () => {
    const { toTurns } = await import("../src/pipeline/inbound.js");
    const mike = await tester();
    const photo = await say(mike, "inbound", at(MON, "19:30"), "done", { mediaUrl: "https://cdn/x.jpg", mediaContentType: "image/jpeg", description: "Dune open at page 112" });
    const now = await say(mike, "inbound", at(MON, "19:40"), "next");
    expect(toTurns([photo, now], new Map([[now.id, {}]]))[0]!.text).toBe("[Sent a photo earlier: Dune open at page 112]\ndone");
  });
});

describe("#163: open_file reopens a file they sent", () => {
  const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const ESSAY = "The lighthouse keeper woke before dawn and counted the ships.";
  const ctx = () => ({ at: at(THU, "09:00"), budget: { lookups: 0, searches: 0 }, media: t.media });

  /** A file they sent, kept in the bucket the way the pipeline keeps it. */
  async function sent(who: Tester, name: string, bytes: Uint8Array, type: string, extra: Partial<Message> = {}) {
    const key = `media/${who.id}/${name}`;
    await t.media.put(key, bytes, type);
    return say(who, "inbound", at(MON, "20:00"), "", { mediaUrl: `https://cdn.example/${name}`, mediaKey: key, mediaContentType: type, ...extra });
  }

  it("reads a document again from our copy, in full", async () => {
    const mike = await tester();
    const m = await sent(mike, "essay.docx", await makeDocx(ESSAY), WORD);
    const result = await runMemoryTool(t.db, mike, "open_file", { ref: messageRef(m.id) }, ctx());
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.message).toContain("The document they sent 2026-11-02");
    expect(result.message).toContain(`<document>\n${ESSAY}\n</document>`);
  });

  it("hands back a PDF or a photo as the file itself, and a voice note as its words", async () => {
    const mike = await tester();
    const pdf = await sent(mike, "essay.pdf", makePdf([ESSAY]), "application/pdf");
    const photo = await sent(mike, "squat.jpg", await testPhoto(), "image/jpeg");
    const voice = await sent(mike, "note.m4a", new Uint8Array([1]), "audio/mp4", { transcript: "ran three miles" });
    const open = async (m: Message) => {
      const r = await runMemoryTool(t.db, mike, "open_file", { ref: messageRef(m.id) }, ctx());
      if (!r.ok) throw new Error(r.error);
      return r;
    };
    expect((await open(pdf)).blocks?.[0]).toMatchObject({ type: "document", source: { media_type: "application/pdf" } });
    expect((await open(photo)).blocks?.[0]).toMatchObject({ type: "image", source: { media_type: "image/jpeg" } });
    expect((await open(voice)).message).toContain('Its words: "ran three miles"');
  });

  it("never opens another tester's file, and counts toward the lookup limit", async () => {
    const mike = await tester();
    const ana = await tester(WESTERN, { name: "Ana" });
    const hers = await sent(ana, "diary.txt", new TextEncoder().encode("private"), "text/plain");
    expect(await runMemoryTool(t.db, mike, "open_file", { ref: messageRef(hers.id) }, ctx())).toMatchObject({ ok: false });
    const mine = await sent(mike, "notes.txt", new TextEncoder().encode("mine"), "text/plain");
    const spent = { ...ctx(), budget: { lookups: 5, searches: 0 } };
    expect(await runMemoryTool(t.db, mike, "open_file", { ref: messageRef(mine.id) }, spent)).toMatchObject({ ok: false, error: expect.stringContaining("Lookup limit") });
  });

  it("puts the reopened file in the coach's tool result", async () => {
    const mike = await tester();
    await t.db.insert(plans).values({
      testerId: mike.id, goalSlug: "reading", status: "locked", version: 1, step: "10 pages", stepTime: "21:00",
      days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "Habit.", startDate: MON, lockedAt: at(MON, "08:00"),
    });
    const pdf = await sent(mike, "essay.pdf", makePdf([ESSAY]), "application/pdf");
    const model = new FakeClaudeModel().script({ tools: [{ name: "open_file", input: { ref: messageRef(pdf.id) } }] }, "Your ending lands.");
    const coach = createCoach({ db: t.db, model, voice: "VOICE", media: t.media });
    await coach.reply({ tester: mike, turns: [{ role: "user", text: "what did you think of my ending on Monday?" }], now: at(THU, "09:00") });
    expect(model.requests[0]!.tools.map((x) => x.name)).toContain("open_file");
    const results = model.requests[1]!.messages.at(-1)!.content as { type: string; content?: unknown }[];
    const toolResult = results.find((b) => b.type === "tool_result")!;
    expect(toolResult.content).toEqual([
      { type: "text", text: expect.stringContaining("The document they sent 2026-11-02, attached (1 page).") },
      expect.objectContaining({ type: "document" }),
    ]);
  });
});
