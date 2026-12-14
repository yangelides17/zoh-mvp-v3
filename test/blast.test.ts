import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { blastLines } from "../src/console/blast.js";
import { textsSinceReply, threadChunk } from "../src/console/data.js";
import { itemHtml } from "../src/console/views/threads.js";
import { blasts, consoleMessages, messages, plans, scheduleEntries, testers, type Tester } from "../src/db/schema.js";
import { BLAST_FOLDER } from "../src/media/storage.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { createDispatcher, type Dispatcher } from "../src/schedule/dispatcher.js";
import { createOwnTextEntry, createSendTextEntry } from "../src/schedule/founder-entries.js";
import { addEntry } from "../src/schedule/store.js";
import { deleteTester } from "../src/testers/delete.js";
import { zonedTime } from "../src/time.js";
import { echoWakeUp, inboundEvent, LINE, makeApp, ME, noopDayKeeper, postWebhook, startedText, type TestApp } from "./helpers.js";

// #435: one text from the founders to every active tester (or the people named), with files; and the 3-unanswered
// cap and the went-quiet pause hold only texts ZOH starts on its own, never the founders'.

const TZ = "America/New_York";
const SECRET = "console-test-secret";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const HOUR = 60 * 60_000;
const WORDS = "ZOH 1.0 is out! Here's what changed.";

let t: TestApp;
let now: Date;
let scheduler: Dispatcher;

beforeEach(async () => {
  now = at("2026-11-03", "12:00");
  t = await makeApp({
    console: { password: "pw", sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
    now: () => now,
    allowedNumbers: ["*"],
    consoleCoach: { answer: async () => undefined, readFile: async (file) => `What's in ${file.name}.` },
  });
  scheduler = createDispatcher({ db: t.db, log: silent, sendblue: t.sendblue, media: t.media, wakeUp: echoWakeUp, allowedNumbers: ["*"], lineNumber: LINE, dayKeeper: noopDayKeeper });
});
afterEach(async () => {
  await scheduler.stop();
  await t.close();
});

const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, "Yanni"), SECRET))}`;
const get = (url: string) => t.app.inject({ method: "GET", url, headers: { cookie: cookie() } });
const post = (url: string) => t.app.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() }, payload: "" });

type TestFile = { name: string; type: string; bytes: Uint8Array };
const PDF: TestFile = { name: "newsletter.pdf", type: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) };
const PHOTO: TestFile = { name: "team.jpg", type: "image/jpeg", bytes: new Uint8Array([255, 216, 255]) };
const VIDEO: TestFile = { name: "tour.mp4", type: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]) };

/** The page's form as the browser sends it: the words, any files, and the people named. */
async function draft(text: string, opts: { files?: TestFile[]; named?: string } = {}) {
  const boundary = "----zohblast";
  const head = (name: string, extra = "") => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n`;
  const payload = Buffer.concat([
    Buffer.from(`${head("text")}\r\n${text}\r\n`),
    Buffer.from(`${head("named")}\r\n${opts.named ?? ""}\r\n`),
    ...(opts.files ?? []).flatMap((f) => [Buffer.from(`${head("file", `; filename="${f.name}"`)}Content-Type: ${f.type}\r\n\r\n`), Buffer.from(f.bytes), Buffer.from("\r\n")]),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  return t.app.inject({ method: "POST", url: "/console/blast", headers: { "content-type": `multipart/form-data; boundary=${boundary}`, cookie: cookie() }, payload });
}

/** Draft, then confirm on the check page: what a founder does. Returns the check page and the send's response. */
async function blast(text: string, opts: { files?: TestFile[]; named?: string } = {}) {
  const drafted = await draft(text, opts);
  expect(drafted.statusCode).toBe(303);
  const url = drafted.headers.location as string;
  const preview = (await get(url)).body;
  const sent = await post(`${url}/send`);
  return { preview, sent };
}

/** The next tick, a minute on: everything due goes out. */
async function tick(minutes = 1) {
  now = new Date(now.getTime() + minutes * 60_000);
  await scheduler.tick(now);
}

let n = 0;
async function tester(name: string, values: Partial<typeof testers.$inferInsert> = {}, heardAgoMs: number | null = HOUR): Promise<Tester> {
  n += 1;
  const [row] = await t.db
    .insert(testers)
    .values({
      phone: `+1908555${String(1000 + n)}`,
      name,
      goalSlug: "reading",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "assumed_eastern",
      consentAt: at("2026-10-20", "10:00"),
      contextStartedAt: at("2026-10-20", "10:00"),
      ...values,
    })
    .returning();
  if (heardAgoMs !== null) await heard(row!, new Date(now.getTime() - heardAgoMs));
  return row!;
}
async function heard(who: Tester, when: Date) {
  await t.db.insert(messages).values({ direction: "inbound", contactNumber: who.phone, content: "ok", createdAt: when, sentAt: when });
}
const sendsTo = (who: Tester) => t.sendblue.sends.filter((s) => s.number === who.phone);
/** A text ZOH would start on its own (the planner's), due now. */
async function zohsOwn(who: Tester) {
  const result = await addEntry(t.db, { testerId: who.id, dueAt: new Date(now.getTime() + 1000), purpose: "Check-in", why: "test", createdBy: "planner", reason: "test", now });
  if (!("entry" in result)) throw new Error(result.error);
  return result.entry;
}
const statusOf = async (id: string) => (await t.db.select().from(scheduleEntries).where(eq(scheduleEntries.id, id)))[0]!.status;

describe("a blast: who gets it", () => {
  it("goes once, word for word, to every active tester, and to nobody silent, stopped or still onboarding", async () => {
    const ana = await tester("Ana");
    const bea = await tester("Bea", {}, 2 * 24 * HOUR);
    const cal = await tester("Cal", {}, 4 * 24 * HOUR);
    const dee = await tester("Dee", { stoppedAt: at("2026-11-02", "10:00") });
    const eli = await tester("Eli", { phase: "onboarding" });

    const { preview, sent } = await blast(WORDS);
    expect(sent.statusCode).toBe(303);
    expect(preview).toContain("Goes to 2 people");
    expect(preview).toMatch(/Cal[^<]*<[^>]*>· no text from them since/);
    expect(preview).toMatch(/Dee[^<]*<[^>]*>· texted stop/);
    expect(preview).toMatch(/Eli[^<]*<[^>]*>· still onboarding/);
    expect(t.sendblue.sends).toHaveLength(0);

    await tick();
    await tick();
    expect(sendsTo(ana).map((s) => s.content)).toEqual([WORDS]);
    expect(sendsTo(bea).map((s) => s.content)).toEqual([WORDS]);
    for (const out of [cal, dee, eli]) expect(sendsTo(out)).toHaveLength(0);
    // The page shows it as a line, with nothing under it: nothing failed.
    const page = (await get("/console/blast")).body;
    expect(page).toContain("to 2 people");
    expect(page).not.toContain("blast-failed");
  });

  it("goes only to the people named, by name or by number, active or not", async () => {
    const ana = await tester("Ana");
    const bea = await tester("Bea");
    const cal = await tester("Cal", {}, 9 * 24 * HOUR);
    await blast(WORDS, { named: `bea, ${cal.phone.slice(-4)}` });
    await tick();
    expect(sendsTo(bea)).toHaveLength(1);
    expect(sendsTo(cal)).toHaveLength(1);
    expect(sendsTo(ana)).toHaveLength(0);
  });

  it("never reaches a named tester who texted stop, and says why", async () => {
    const dee = await tester("Dee", { stoppedAt: at("2026-11-02", "10:00") });
    const { preview, sent } = await blast(WORDS, { named: "Dee" });
    expect(preview).toMatch(/Dee[^<]*<[^>]*>· texted stop/);
    expect(preview).toContain("Goes to 0 people");
    expect(sent.statusCode).toBe(400);
    await tick();
    expect(sendsTo(dee)).toHaveLength(0);
  });

  it("refuses a blast with no words, or with a sixth file, before anything is stored", async () => {
    await tester("Ana");
    const noWords = await draft("", { files: [PDF] });
    expect(noWords.statusCode).toBe(400);
    expect(noWords.body).toContain("A blast needs words");
    const tooMany = await draft(WORDS, { files: [PDF, PDF, PDF, PDF, PDF, PDF] });
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.body).toContain("At most 5 files");
    expect(await t.db.select().from(blasts)).toHaveLength(0);
    expect(t.media.objects.size).toBe(0);
  });
});

describe("a blast: files", () => {
  it("one PDF: each person gets one text with the words and the file, uploaded once", async () => {
    const ana = await tester("Ana");
    const bea = await tester("Bea");
    await blast(WORDS, { files: [PDF] });
    await tick();
    for (const who of [ana, bea]) {
      expect(sendsTo(who)).toHaveLength(1);
      expect(sendsTo(who)[0]).toMatchObject({ content: WORDS, mediaUrl: "https://cdn.sendblue.test/1/newsletter.pdf" });
    }
    expect(t.sendblue.uploads.map((u) => u.name)).toEqual(["newsletter.pdf"]);
  });

  it("a photo, a video and a PDF: three texts each, in that order, the words on the first, and each thread shows the files", async () => {
    const ana = await tester("Ana");
    const bea = await tester("Bea");
    await blast(WORDS, { files: [PHOTO, VIDEO, PDF] });
    await tick();
    for (const who of [ana, bea]) {
      expect(sendsTo(who).map((s) => [s.content ?? null, s.mediaUrl])).toEqual([
        [WORDS, "https://cdn.sendblue.test/1/team.jpg"],
        [null, "https://cdn.sendblue.test/2/tour.mp4"],
        [null, "https://cdn.sendblue.test/3/newsletter.pdf"],
      ]);
      const out = (await t.db.select().from(messages).where(eq(messages.contactNumber, who.phone))).filter((m) => m.direction === "outbound");
      expect(out).toHaveLength(3);
      // Our own copy, in the blast's folder, and what ZOH read in it (so the coach knows what went out).
      for (const m of out) expect(m.mediaKey).toMatch(new RegExp(`^${BLAST_FOLDER}`));
      expect(out.map((m) => m.description).sort()).toEqual(["What's in newsletter.pdf.", "What's in team.jpg.", "What's in tour.mp4."]);
    }
    // Stored once and uploaded once, not per person.
    expect(t.sendblue.uploads).toHaveLength(3);
    expect(t.media.objects.size).toBe(3);
  });

  it("a file that can't be uploaded stops the whole blast: nobody is texted, and the page says so", async () => {
    await tester("Ana");
    await tester("Bea");
    t.sendblue.failUpload = true;
    const { sent } = await blast(WORDS, { files: [PDF] });
    expect(sent.statusCode).toBe(400);
    expect(sent.body).toContain("couldn&#39;t be uploaded");
    expect(sent.body).toContain("nothing was sent");
    await tick();
    expect(t.sendblue.sends).toHaveLength(0);
    expect(await t.db.select().from(scheduleEntries)).toHaveLength(0);
    // Still a draft: it can be sent again once the upload works.
    expect((await t.db.select().from(blasts))[0]!.status).toBe("draft");
  });

  it("deleting one recipient leaves the blast's file for everyone else's thread", async () => {
    const ana = await tester("Ana");
    await tester("Bea");
    await blast(WORDS, { files: [PDF] });
    await tick();
    const [key] = [...t.media.objects.keys()];
    await deleteTester(t.db, t.media, ana, { block: false, by: "Yanni", at: now });
    expect(t.media.objects.has(key!)).toBe(true);
  });
});

describe("a blast: when it can't go", () => {
  it("Sendblue declines one person: the others still get it, and a line under the blast names who didn't; no alerts", async () => {
    const ana = await tester("Ana");
    const bea = await tester("Bea");
    const cal = await tester("Cal");
    const send = t.sendblue.sendMessage.bind(t.sendblue);
    t.sendblue.sendMessage = async (input) => {
      if (input.number === bea.phone) throw new Error("Sendblue send failed (HTTP 400)");
      return send(input);
    };
    await blast(WORDS);
    await tick();
    expect(sendsTo(ana)).toHaveLength(1);
    expect(sendsTo(cal)).toHaveLength(1);
    const [line] = await blastLines(t.db);
    expect(line!.to).toBe(3);
    expect(line!.failures).toHaveLength(1);
    expect(line!.failures[0]).toContain("Bea");
    const page = (await get("/console/blast")).body;
    expect(page).toMatch(/blast-failed">Didn't reach Bea/);
    // The line is where a blast's failures show: no alert on each tester's card.
    expect((await t.db.select().from(consoleMessages)).filter((m) => m.kind === "alert")).toHaveLength(0);
  });

  it("one person's text can't be queued: the others still get it once, and the line names who didn't", async () => {
    const ana = await tester("Ana");
    const bea = await tester("Bea");
    const cal = await tester("Cal");
    // The database refuses Bea's entry, as a hiccup mid-send would.
    await t.db.execute(sql.raw(`create function refuse_bea() returns trigger as $$ begin if new.tester_id = '${bea.id}' then raise exception 'refused'; end if; return new; end $$ language plpgsql`));
    await t.db.execute(sql.raw("create trigger refuse_bea before insert on schedule_entries for each row execute function refuse_bea()"));
    try {
      const { sent } = await blast(WORDS);
      expect(sent.statusCode).toBe(303);
    } finally {
      await t.db.execute(sql.raw("drop function refuse_bea() cascade"));
    }
    await tick();
    expect(sendsTo(ana)).toHaveLength(1);
    expect(sendsTo(cal)).toHaveLength(1);
    expect(sendsTo(bea)).toHaveLength(0);
    expect((await get("/console/blast")).body).toMatch(/blast-failed">Didn't reach Bea[^<]*couldn&#39;t be queued/);
  });

  it("waits out a tester's quiet hours and goes when their morning starts", async () => {
    now = at("2026-11-03", "23:30");
    const ana = await tester("Ana");
    await blast(WORDS);
    await tick();
    expect(sendsTo(ana)).toHaveLength(0);
    now = at("2026-11-04", "09:01");
    await tick();
    expect(sendsTo(ana).map((s) => s.content)).toEqual([WORDS]);
  });
});

describe("the 3-unanswered cap and the went-quiet pause hold only ZOH's own texts", () => {
  it("a blast doesn't count: with 2 unanswered texts from ZOH and a blast, ZOH's next one still goes", async () => {
    const ana = await tester("Ana");
    await startedText(t.db, ana, new Date(now.getTime() - 30 * 60_000));
    await startedText(t.db, ana, new Date(now.getTime() - 20 * 60_000));
    await blast(WORDS);
    await tick();
    expect(sendsTo(ana).map((s) => s.content)).toEqual([WORDS]);
    const own = await zohsOwn(ana);
    await tick(40);
    expect(await statusOf(own.id)).toBe("sent");
    expect(sendsTo(ana)).toHaveLength(2);
  });

  it("3 unanswered: a founder's word-for-word text and one ZOH writes for them still arrive; ZOH's own is held", async () => {
    const ana = await tester("Ana");
    for (const ago of [50, 40, 30]) await startedText(t.db, ana, new Date(now.getTime() - ago * 60_000));
    const own = await zohsOwn(ana);
    await tick();
    expect(await statusOf(own.id)).toBe("pending");
    expect(sendsTo(ana)).toHaveLength(0);

    await createSendTextEntry(t.db, { tester: ana, body: "Hey, it's Yanni. All good?", reason: "Founder send_text", now });
    await tick();
    expect(sendsTo(ana).map((s) => s.content)).toEqual(["Hey, it's Yanni. All good?"]);

    await createOwnTextEntry(t.db, { tester: ana, body: "the new stretch video", reason: "Founder own_text", now: new Date(now.getTime() + 40 * 60_000) });
    await tick(41);
    expect(sendsTo(ana)).toHaveLength(2);
    expect(sendsTo(ana)[1]!.content).toContain("the new stretch video");
    // ZOH's own text is still waiting on a reply, as before.
    expect(await statusOf(own.id)).not.toBe("sent");
  });

  it("ZOH's texts paused after they went quiet: a founder's text still arrives; ZOH's own is held", async () => {
    const ana = await tester("Ana", { autoTextsPausedAt: at("2026-11-02", "10:00") }, 5 * 24 * HOUR);
    const own = await zohsOwn(ana);
    await createSendTextEntry(t.db, { tester: ana, body: "Thinking of you. Still want this?", reason: "Founder send_text", now });
    await tick();
    expect(sendsTo(ana).map((s) => s.content)).toEqual(["Thinking of you. Still want this?"]);
    expect(await statusOf(own.id)).toBe("pending");
  });

  it("a founder text's card says how many texts they haven't answered", async () => {
    const ana = await tester("Ana");
    for (const ago of [50, 40, 30]) await startedText(t.db, ana, new Date(now.getTime() - ago * 60_000));
    expect(await textsSinceReply(t.db, ana)).toBe(3);
    await t.db.insert(consoleMessages).values({ testerId: ana.id, kind: "request", author: "Yanni", body: "All good?", exact: true, requestStatus: "pending", delivery: "own_text", createdAt: now });
    const [item] = await threadChunk(t.db, ana.id);
    const ctx = { testerId: ana.id, titles: new Map(), now, to: "Ana" };
    expect(itemHtml(item!, { ...ctx, unanswered: 3 })).toContain("hasn&#39;t answered the last 3 texts");
    expect(itemHtml(item!, { ...ctx, unanswered: 0 })).not.toContain("answered the last");
  });
});

describe("a reply to a blast", () => {
  it("reaches the coach with the blast in what it reads", async () => {
    const [me] = await t.db
      .insert(testers)
      .values({ phone: ME, name: "Sam", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "assumed_eastern", consentAt: at("2026-11-01", "10:00"), contextStartedAt: at("2026-11-01", "10:00") })
      .returning();
    await t.db.insert(plans).values({
      testerId: me!.id, goalSlug: "reading", status: "locked", version: 1, step: "10 pages of Dune", stepTime: "19:00",
      days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "Ten pages a night builds the habit.", minutes: 20,
      startDate: "2026-11-02", lockedAt: at("2026-11-01", "12:00"),
    });
    await heard(me!, new Date(now.getTime() - HOUR));
    await blast(WORDS);
    await tick();
    expect(sendsTo(me!)).toHaveLength(1);

    now = new Date(now.getTime() + 10 * 60_000);
    await postWebhook(t, inboundEvent({ content: "ooh what changed?", date_sent: now.toISOString() }));
    await t.queue.idle();
    const turns = t.replier.inputs.at(-1)!.turns;
    expect(turns.some((turn) => turn.role === "assistant" && turn.text.includes(WORDS))).toBe(true);
  });
});
