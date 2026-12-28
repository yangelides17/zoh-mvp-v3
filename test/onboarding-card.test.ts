import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { consoleMessages, files, memoryForgotten, memoryEntries, messages, onboardingCalls, plans, testers, type OnboardingCall, type Tester } from "../src/db/schema.js";
import { memoryBlock } from "../src/memory/context.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import { callRef, searchMemory } from "../src/memory/writer.js";
import { ensureRequiredPages, pageRef } from "../src/memory/store.js";
import { CARD_INSTRUCTIONS, NOT_TRUE } from "../src/onboarding/call.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, FakeRecordingTranscriber, ME, makeApp, seedCommitment, type FakeStep, type TestApp } from "./helpers.js";

/**
 * #284: after the call, recording 2 and the summary card; approving the card completes onboarding, and that night's
 * memory pass files the call from its transcripts, piece by piece, with the card guiding corrections and "Not true".
 */

const TZ = "America/New_York";
const SECRET = "console-test-secret";
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const NOTES = "Their goal and why it matters to them: the Rubik's cube, to surprise their nephew Leo.";
const REC1 = "[Part 1 of 2]\nSpeaker 1: What do you want to work on?\nSpeaker 2: The cube, for my nephew Leo.\n\n[Part 2 of 2]\nSpeaker 2: I'm a nurse, 12-hour shifts.";
const REC2 = "Speaker 2: Texting ZOH felt like a friend. The call was a bit long though.";
const CARD = `Summary: Maya onboarded on Nov 10.\nWhat we learned:\nShe's a nurse on 12-hour shifts.\nShe wants to surprise her nephew Leo.\nTheir feedback: texting ZOH felt like a friend; the call was a bit long.\nThe plan: the white cross daily at 8 pm.\n${NOT_TRUE}`;

let t: TestApp;
let now: Date;
let model: FakeClaudeModel;

beforeEach(async () => {
  now = zonedTime("2026-11-10", "20:00", TZ);
  model = new FakeClaudeModel(CARD);
  t = await makeApp({
    now: () => now,
    console: { password: "pw", sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
    onboarding: { transcriber: new FakeRecordingTranscriber(REC2), model },
  });
});
afterEach(async () => {
  await t.close();
});

const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, "Yanni"), SECRET))}`;

/** A tester who has had the call: confirmed at 18:00 with recording 1 read, a few texts, and (unless not) the plan locked.
 *  #465 N12: withCommitment seeds an open commitment, needed for makeCard. */
async function afterCall(opts: { locked?: boolean; withCommitment?: boolean } = {}): Promise<Tester> {
  const confirmed = zonedTime("2026-11-10", "18:00", TZ);
  const [tester] = await t.db
    .insert(testers)
    .values({ phone: ME, name: "Maya", phase: "active", goalSlug: "fun_skill", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: confirmed, contextStartedAt: confirmed, memoryThrough: "2026-11-11" })
    .returning();
  await t.db.insert(onboardingCalls).values({
    testerId: tester!.id, recordingKey: "console/rec1", recordingType: "audio/mp4", recordingStatus: "ready", transcript: REC1, notes: NOTES,
    confirmedAt: confirmed, confirmedBy: "Yanni", ...(opts.locked === false ? {} : { planLockedAt: zonedTime("2026-11-10", "18:50", TZ) }),
  });
  await t.media.put("console/rec1", new Uint8Array([1, 2]), "audio/mp4");
  await t.db.insert(messages).values([
    { contactNumber: ME, direction: "outbound", content: "Maya! First step: the white cross.", createdAt: zonedTime("2026-11-10", "18:01", TZ) },
    { contactNumber: ME, direction: "inbound", content: "honestly texting you is fun", createdAt: zonedTime("2026-11-10", "18:20", TZ) },
  ]);
  // #465 N12: makeCard now requires an open commitment.
  if (opts.withCommitment !== false) await seedCommitment(t.db, tester!, zonedTime("2026-11-10", "18:30", TZ));
  return tester!;
}

async function call(): Promise<OnboardingCall> {
  const [tester] = await t.db.select().from(testers).where(eq(testers.phone, ME));
  return (await t.db.select().from(onboardingCalls).where(eq(onboardingCalls.testerId, tester!.id)))[0]!;
}

async function form(path: string, fields: Record<string, string> = {}) {
  const [tester] = await t.db.select().from(testers).where(eq(testers.phone, ME));
  const res = await t.app.inject({
    method: "POST",
    url: `/console/testers/${tester!.id}/onboarding/${path}`,
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() },
    payload: new URLSearchParams(fields).toString(),
  });
  await t.queue.idle();
  return res;
}

async function uploadRecording2() {
  const [tester] = await t.db.select().from(testers).where(eq(testers.phone, ME));
  const boundary = "----zohcall2";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="rec2.m4a"\r\nContent-Type: audio/mp4\r\n\r\n`),
    Buffer.from([5, 6, 7]),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await t.app.inject({
    method: "POST",
    url: `/console/testers/${tester!.id}/onboarding/recording2`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, cookie: cookie() },
    payload,
  });
  await t.queue.idle();
  return res;
}

const page = async (tab = "onboarding") => {
  const [tester] = await t.db.select().from(testers).where(eq(testers.phone, ME));
  return (await t.app.inject({ method: "GET", url: `/console/testers/${tester!.id}?tab=${tab}`, headers: { cookie: cookie() } })).body;
};

const requestText = (i: number) => JSON.stringify(model.requests[i]!.messages);

describe("after the call", () => {
  it("only once their plan is locked: before that the section is hidden and its routes refuse", async () => {
    await afterCall({ locked: false });
    expect(await page()).not.toContain("After the call");
    expect((await form("card/make")).statusCode).toBe(409);
    expect((await uploadRecording2()).statusCode).toBe(409);
    // Refused means nothing was kept: no recording 2 saved or read, no card.
    expect(await call()).toMatchObject({ rec2Key: null, rec2Status: null, card: null });
  });

  it("recording 2: its transcript and summary are saved, and the card is made from both recordings and the texts", async () => {
    await afterCall();
    model.script("Summary of the rest: Maya liked texting ZOH; the call felt long.", CARD);
    expect((await uploadRecording2()).statusCode).toBe(303);
    const row = await call();
    expect(row).toMatchObject({ rec2Status: "ready", rec2Transcript: REC2, rec2Summary: "Summary of the rest: Maya liked texting ZOH; the call felt long.", card: CARD, cardEdited: false });
    // The card's request: both transcripts, the texts since ZOH joined, and the ask for their feedback.
    const material = requestText(1);
    expect(material).toContain("I'm a nurse, 12-hour shifts.");
    expect(material).toContain("Texting ZOH felt like a friend.");
    expect(material).toContain("honestly texting you is fun");
    expect(model.requests[1]!.system[0]!.text).toBe(CARD_INSTRUCTIONS);
    expect(CARD_INSTRUCTIONS).toContain("Their feedback: what they said about ZOH and about the onboarding itself");
    const html = await page();
    expect(html).toContain("After the call");
    expect(html).toContain("Approve: onboarding complete");
  });

  it("a card that can't be made leaves recording 2 ready, says so, and can be made again", async () => {
    await afterCall();
    model.script("Summary of the rest.", new Error("Claude is down"));
    await uploadRecording2();
    expect(await call()).toMatchObject({ rec2Status: "ready", rec2Summary: "Summary of the rest.", card: null });
    const html = await page();
    expect(html).toContain("Couldn't make the summary card");
    expect(html).not.toContain("No recording 2");
    model.script("");
    await form("card/make");
    expect(await page()).toContain("The card came back empty");
    model.script(CARD);
    await form("card/make");
    expect((await call()).card).toBe(CARD);
    expect(await page()).not.toContain("Couldn't make the summary card");
  });

  it("once the card is approved, recordings and the card can't be changed (a stale page)", async () => {
    await afterCall();
    model.script(CARD);
    await form("card/make");
    await form("card", { card: CARD, approve: "1" });
    expect((await uploadRecording2()).statusCode).toBe(409);
    expect((await form("retry2")).statusCode).toBe(409);
    expect((await form("card/make")).statusCode).toBe(409);
    expect(await call()).toMatchObject({ rec2Key: null, card: CARD });
  });

  it("no recording 2: the card is made from recording 1 and the texts, and always ends with the Not true heading", async () => {
    await afterCall();
    model.script("Summary: fine.\nWhat we learned:\nNurse.\nTheir feedback: none given\nThe plan: daily.");
    await form("card/make");
    const row = await call();
    expect(row.card).toBe(`Summary: fine.\nWhat we learned:\nNurse.\nTheir feedback: none given\nThe plan: daily.\n\n${NOT_TRUE}`);
    expect(requestText(0)).toContain("(none: the founders said nothing useful happened off the texts)");
    expect(requestText(0)).toContain("12-hour shifts");
  });

  it("an edited card is kept, and Make it again asks before replacing it", async () => {
    await afterCall();
    await form("card/make");
    await form("card", { card: CARD.replace("12-hour", "10-hour") });
    expect(await call()).toMatchObject({ cardEdited: true, card: CARD.replace("12-hour", "10-hour") });
    expect(await page()).toContain("confirm('Make the card again? Your edits will be replaced.')");
  });

  it("approving completes onboarding: the panel goes away, the call moves to the Artifacts tab, and nothing is filed yet", async () => {
    const tester = await afterCall();
    // A photo sent after the call: newest first, so it comes before the call (#324 follow-up: no pinning).
    const photoAt = async (time: string) =>
      (await t.db.insert(messages).values({ contactNumber: ME, direction: "inbound", mediaUrl: "https://cdn.example/cube.jpg", mediaKey: "media/cube.jpg", mediaContentType: "image/jpeg", createdAt: zonedTime("2026-11-10", time, TZ) }).returning())[0]!;
    const newer = await photoAt("19:00");
    const older = await photoAt("17:00");
    await uploadRecording2();
    const sends = t.sendblue.sends.length;
    await form("card", { card: CARD, approve: "1" });
    expect(await call()).toMatchObject({ cardApprovedBy: "Yanni", filedAt: null, piecesFiled: 0 });
    // The Onboarding tab is gone: asking for it opens the Console tab, and no tab links to it.
    const after = await page();
    expect(after).not.toContain('id="onboarding"');
    expect(after).toContain('data-tab="console"');
    expect(after).not.toContain("?tab=onboarding");
    // #324: the call's home is Artifacts, in date order, with both recordings, the notes, the card and its search text.
    const artifacts = await page("artifacts");
    const item = artifacts.slice(artifacts.indexOf('<section class="artifacts"'));
    const order = [`data-id="${newer.id}"`, "call-item", `data-id="${older.id}"`].map((m) => item.indexOf(m));
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(item).toContain("Onboarding call");
    expect(item).toContain("I&#39;m a nurse, 12-hour shifts.");
    expect(item).toContain("Texting ZOH felt like a friend.");
    expect(item).toContain("<summary>Call notes</summary>");
    expect(item).toContain("the Rubik&#39;s cube, to surprise their nephew Leo.");
    // Folded like the recordings and notes, so the grid opens evenly.
    expect(item).toContain("<details><summary>Summary card</summary>");
    expect(item).toContain("Filed into memory tonight");
    expect(item).toMatch(/call-item" data-search="[^"]*the cube, for my nephew leo\./);
    expect(item).toContain(`src="/console/testers/${tester.id}/onboarding/recording/1"`);
    expect(item).toContain(`src="/console/testers/${tester.id}/onboarding/recording/2"`);
    // …and no longer the Memory tab.
    expect(await page("memory")).not.toContain("Onboarding call");
    // #465 N12: accountability entries (commitment, rhythm) exist from the commitment seed,
    // but no call-filed entries (sourceCallId would be set by the nightly pass).
    const entries = await t.db.select().from(memoryEntries);
    expect(entries.filter((e) => e.sourceCallId !== null)).toHaveLength(0);
    // Nothing reaches the tester.
    expect(t.sendblue.sends.length).toBe(sends);
  });
});

describe("filing the call into memory overnight", () => {
  /** Approves a card (as given) with recording 2 in, and returns the root page's ref the writer files to. */
  async function approved(card = CARD): Promise<{ tester: Tester; root: string; ref: string }> {
    const tester = await afterCall({ withCommitment: false });
    await t.db.update(onboardingCalls).set({ rec2Key: "console/rec2", rec2Status: "ready", rec2Transcript: REC2, card, cardApprovedAt: now, cardApprovedBy: "Yanni" }).where(eq(onboardingCalls.testerId, tester.id));
    const { root } = await ensureRequiredPages(t.db, tester, now);
    return { tester, root: pageRef(root.id), ref: callRef((await call()).id) };
  }
  const keeper = (writer: FakeClaudeModel, at = () => now) =>
    createMemoryKeeper({ db: t.db, log: silent, model: writer, checker: new FakeClaudeModel("SAFE"), allowedNumbers: [ME], now: at });
  /** One pass: open the root, add one entry citing the call, then stop. */
  const pass = (root: string, ref: string, text: string): FakeStep[] => [{ tools: [{ name: "open_pages", input: { pages: [root] } }] }, { tools: [{ name: "add_entry", input: { page: root, type: "fact", text, source: ref } }] }, "Done"];
  const firstLines = (w: FakeClaudeModel) => w.requests.filter((r) => r.messages.length === 1).map((r) => String(r.messages[0]!.content).split("\n")[0]);

  it("files nothing from the call before the card is approved", async () => {
    await afterCall({ withCommitment: false });
    await t.db.update(onboardingCalls).set({ card: CARD }).where(eq(onboardingCalls.id, (await call()).id));
    const writer = new FakeClaudeModel("Done");
    now = zonedTime("2026-11-12", "03:30", TZ);
    await keeper(writer).tick();
    expect(writer.requests).toHaveLength(0);
    expect((await call()).filedAt).toBeNull();
  });

  it("#423: files all transcript pieces in one pass with the approved card; entries cite the call, and ZOH stops reading the notes", async () => {
    const { root, ref, tester } = await approved();
    const writer = new FakeClaudeModel("Done");
    // #423: compare step (returns []), then one writer run that files 3 entries
    writer.script(
      "[]", // compare step
      { tools: [{ name: "open_pages", input: { pages: [root] } }] },
      { tools: [{ name: "add_entry", input: { page: root, type: "fact", text: "Nurse on 12-hour shifts", source: ref } }] },
      { tools: [{ name: "add_entry", input: { page: root, type: "fact", text: "Wants to surprise nephew Leo", source: ref } }] },
      { tools: [{ name: "add_entry", input: { page: root, type: "fact", text: "Texting ZOH feels like a friend", source: ref } }] },
      "Done",
    );
    now = zonedTime("2026-11-12", "03:30", TZ);
    expect(await memoryBlock(t.db, tester)).toContain(NOTES);
    await keeper(writer).tick();
    // The writer run sees all transcript pieces in one message
    const writerMsg = String(writer.requests[1]!.messages[0]!.content);
    expect(writerMsg).toContain("ONBOARDING CALL: Recording 1 (before ZOH joined), part 1 of 2");
    expect(writerMsg).toContain("ONBOARDING CALL: Recording 2 (after ZOH joined)");
    expect(writerMsg).toContain("THE APPROVED CARD\n" + CARD);
    expect(writer.requests.flatMap((r) => r.tools.map((x) => x.name))).not.toContain("write_daily_summary");
    const entries = await t.db.select().from(memoryEntries);
    expect(entries.map((e) => e.text).sort()).toEqual(["Nurse on 12-hour shifts", "Texting ZOH feels like a friend", "Wants to surprise nephew Leo"]);
    const callId = (await call()).id;
    expect(entries.every((e) => e.sourceCallId === callId && e.sourceMessageId === null)).toBe(true);
    expect(await call()).toMatchObject({ piecesFiled: 3, filedAt: now });
    expect(await memoryBlock(t.db, (await t.db.select().from(testers).where(eq(testers.id, tester.id)))[0]!)).not.toContain(NOTES);
    // A second night files nothing more, and the Artifacts tab says it's filed (#324).
    const again = new FakeClaudeModel("Done");
    now = zonedTime("2026-11-13", "03:30", TZ);
    await keeper(again).tick();
    expect(again.requests).toHaveLength(0);
    expect(await page("artifacts")).toContain("Filed into memory");
    expect(await page("artifacts")).not.toContain("Filed into memory tonight");
  });

  it("#506 test 18: the call's recording, an audio file with no text behind it, is still found by search_memory", async () => {
    const { tester } = await approved();
    now = zonedTime("2026-11-12", "03:30", TZ);
    await keeper(new FakeClaudeModel("Done")).tick();
    const [file] = await t.db.select().from(files).where(eq(files.testerId, tester.id));
    expect(file).toMatchObject({ kind: "audio", messageId: null });
    expect((await searchMemory(t.db, tester, "nephew", 8)).map((h) => h.ref)).toEqual([`f:${file!.id.slice(0, 8)}`]);
  });

  it("a filing that leaves nothing from the call in memory tells the founders", async () => {
    const { tester } = await approved();
    now = zonedTime("2026-11-12", "03:30", TZ);
    await keeper(new FakeClaudeModel("Done")).tick();
    expect((await call()).filedAt).toEqual(now);
    const alerts = await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.topic, "failure")));
    expect(alerts.map((a) => a.body)).toEqual([expect.stringContaining("nothing from their onboarding call")]);
  });

  it("#423: a failure retries the whole call an hour later", async () => {
    const { root, ref } = await approved();
    const failing = new FakeClaudeModel("Done");
    // #423: compare step returns [], then the writer run fails
    failing.script("[]", new Error("Claude is down"));
    now = zonedTime("2026-11-12", "03:30", TZ);
    const k = keeper(failing, () => now);
    await k.tick();
    expect(await call()).toMatchObject({ piecesFiled: 0, filedAt: null });
    // Within the hour: nothing. After it: retries the whole call.
    now = zonedTime("2026-11-12", "04:00", TZ);
    await k.tick();
    const next = new FakeClaudeModel("Done");
    next.script("[]", ...pass(root, ref, "Nurse on 12-hour shifts"), ...pass(root, ref, "Wants to surprise nephew Leo"), ...pass(root, ref, "Texting ZOH feels like a friend"));
    const k2 = createMemoryKeeper({ db: t.db, log: silent, model: next, checker: new FakeClaudeModel("SAFE"), allowedNumbers: [ME], now: () => now });
    now = zonedTime("2026-11-12", "04:31", TZ);
    await k2.tick();
    expect(await call()).toMatchObject({ piecesFiled: 3, filedAt: now });
  });

  it("the founders' edits: an edited line is what's filed, a deleted line leaves memory alone, and Not true deletes it from memory", async () => {
    const tester = await afterCall({ withCommitment: false });
    // From their texts: a fact the founders mark Not true, and one they just leave off the card.
    const [text] = await t.db.insert(messages).values({ contactNumber: ME, direction: "inbound", content: "I work nights and I have a dog", createdAt: now }).returning();
    const { root: rootPage } = await ensureRequiredPages(t.db, tester, now);
    const [wrong] = await t.db.insert(memoryEntries).values({ pageId: rootPage.id, testerId: tester.id, type: "fact", status: "current", text: "Works nights", sourceMessageId: text!.id }).returning();
    await t.db.insert(memoryEntries).values({ pageId: rootPage.id, testerId: tester.id, type: "fact", status: "current", text: "Has a dog", sourceMessageId: text!.id });
    const edited = CARD.replace("She's a nurse on 12-hour shifts.", "She's a nurse on 10-hour shifts.").replace(NOT_TRUE, `${NOT_TRUE}\nWorks nights`);
    await t.db.update(onboardingCalls).set({ card: edited, cardEdited: true, cardApprovedAt: now, cardApprovedBy: "Yanni" }).where(eq(onboardingCalls.testerId, tester.id));
    const root = pageRef(rootPage.id);
    const writer = new FakeClaudeModel("Done");
    // #423: compare step returns [] (no atoms), then the writer run opens pages and deletes the "Not true" entry
    writer.script("[]", { tools: [{ name: "open_pages", input: { pages: [root] } }] }, { tools: [{ name: "delete_entry", input: { entry: `e:${wrong!.id.slice(0, 8)}`, why: "Works nights" } }] }, "Done");
    now = zonedTime("2026-11-12", "03:30", TZ);
    await keeper(writer).tick();
    // The writer run sees the edited card: 10-hour shifts, not 12.
    const writerReq = writer.requests[1]!; // request 0 is the compare step
    expect(String(writerReq.messages[0]!.content)).toContain("10-hour shifts");
    expect(String(writerReq.messages[0]!.content)).not.toContain("She's a nurse on 12-hour shifts.");
    // The writer's tools include delete_entry for "Not true" lines.
    expect(writerReq.tools.map((x) => x.name)).toContain("delete_entry");
    expect((await t.db.select().from(memoryEntries)).map((e) => e.text)).toEqual(["Has a dog"]);
    expect(await t.db.select().from(memoryForgotten).where(eq(memoryForgotten.messageId, text!.id))).toHaveLength(1);
    // The transcripts are never changed.
    expect((await call()).transcript).toBe(REC1);
  });

  it("a card never approved changes nothing for the tester: ZOH keeps the notes, their plan stands, nothing is sent", async () => {
    const tester = await afterCall({ withCommitment: false });
    await t.db.insert(plans).values({ testerId: tester.id, goalSlug: "fun_skill", status: "locked", version: 1, step: "The white cross", stepTime: "20:00", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "video", reason: "call", startDate: "2026-11-10", lockedAt: now });
    await form("card/make");
    const writer = new FakeClaudeModel("Done");
    now = zonedTime("2026-11-14", "03:30", TZ);
    await keeper(writer).tick();
    expect(writer.requests).toHaveLength(0);
    expect(await memoryBlock(t.db, tester)).toContain(NOTES);
    expect(await t.db.select().from(plans)).toMatchObject([{ step: "The white cross", version: 1 }]);
    expect(t.sendblue.sends).toHaveLength(0);
  });
});
