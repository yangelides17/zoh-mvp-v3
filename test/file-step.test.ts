import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { makeDocx, makePdf } from "../eval/media.js";
import { buildApp } from "../src/app.js";
import { fileChunks, files, memoryForgotten, messages, type File } from "../src/db/schema.js";
import type { ClaudeModel } from "../src/claude/replier.js";
import { localDate } from "../src/coach/state.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { createFileReader, type FileReader } from "../src/media/reader.js";
import { deleteFilesByMessage, getFileChunks, searchFiles } from "../src/memory/files.js";
import { fileHealth } from "../src/memory/file-health.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import { searchMemory } from "../src/memory/writer.js";
import { ReplyLines } from "../src/pipeline/conversation.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { executeDesignerTool } from "../src/planning/tools.js";
import { optOutWordConfirmation } from "../src/testers/commands.js";
import { getTesterByPhone } from "../src/testers/testers.js";
import { MediaTooBigError, type MediaFetcher } from "../src/media/storage.js";
import { addDays, zonedTime } from "../src/time.js";
import {
  DEV, FakeClaudeModel, FakeDescriber, FakeFileReader, FakeMedia, FakePhotoModel, FakeReplier, FakeSendblue, FakeTranscriber, FakeWatcher,
  ME, PAGE_STRIPS, PAGE_WHOLE, SECRET, WESTERN, fakeFetchMedia, fetchTallPhoto, inboundEvent, makeApp, postWebhook, type PhotoAnswer, type TestApp,
} from "./helpers.js";

// #481 (file pipeline stage 1): every file is read in full and saved BEFORE the reply, by one step that hands what
// it learned along. Each test sends the file through the webhook and the real pipeline; only outside services are fake.

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

const ESSAY = "The lighthouse keeper woke before dawn and counted the ships.";
const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const url = (name: string) => `https://cdn.sendblue.test/files/${name}`;

/** Serves named files; anything else as the shared fake does. */
function serving(named: Record<string, { bytes: Uint8Array; contentType: string }>): MediaFetcher {
  return async (u) => named[u.split("/").pop()!] ?? fakeFetchMedia(u);
}

const filesOf = () => t.db.select().from(files);
const chunksOf = async (file: File) => (await t.db.select().from(fileChunks).where(eq(fileChunks.fileId, file.id))).sort((a, b) => (a.pageFrom ?? 0) - (b.pageFrom ?? 0));
const inbounds = () => t.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "inbound"))).orderBy(messages.createdAt);
const sent = () => t.sendblue.sends.map((s) => s.content);

/** A first text, so the person exists before the file arrives (memory only reads texts sent after they began). */
async function hello() {
  await send("hi");
  await t.queue.idle();
}

async function send(content: string, media?: string) {
  const res = await postWebhook(t, inboundEvent({ content, ...(media ? { media_url: url(media) } : {}) }));
  expect(res.statusCode).toBe(200);
}

/** The three file tools on a file the step saved: open_file (by the text), read_file and search_files. */
async function tools(file: File, query: string) {
  const tester = (await getTesterByPhone(t.db, ME))!;
  const [msg] = await t.db.select().from(messages).where(eq(messages.id, file.messageId!));
  const budget: LookupBudget = { lookups: 0, searches: 0 };
  const ctx = { at: new Date(), budget, media: t.media, checker: new FakeClaudeModel("SAFE") };
  const ref = `m:${msg!.id.slice(0, 8)}`;
  const opened = await runMemoryTool(t.db, tester, "open_file", { ref }, ctx);
  const read = await runMemoryTool(t.db, tester, "read_file", { file: `f:${file.id.slice(0, 8)}` }, ctx);
  const found = await runMemoryTool(t.db, tester, "search_files", { query }, ctx);
  return { opened, read, found };
}

/** The app after a restart: the same database, its own fakes. */
async function restarted(old: TestApp, reader: FileReader, transcriber = new FakeTranscriber()) {
  const sendblue = new FakeSendblue();
  const replier = new FakeReplier();
  const built = await buildApp({
    pipeline: {
      db: old.db, allowedNumbers: [ME, DEV, WESTERN], devNumbers: [DEV], typingIndicator: true, sendblue, replier,
      media: new FakeMedia(), transcriber, fetchMedia: fakeFetchMedia, retryDelaysMs: [0, 0],
      fileReader: reader, describer: new FakeDescriber(), now: () => new Date(Date.now() + 3 * 60_000),
    },
    webhookSecret: SECRET, checker: new FakeClaudeModel("SAFE"), missingSettings: () => [],
  });
  return { ...built, db: old.db, sendblue, replier, close: () => built.app.close() } as TestApp;
}

describe("#481: one step reads and saves every file before the reply", () => {
  it("a photo: read whole, saved with its summary, from the original; the reply sees it", async () => {
    const reader = new FakeFileReader();
    t = await makeApp({ fileReader: reader, describer: new FakeDescriber() });
    await hello();
    await send("my run", "run.jpg");
    await t.queue.idle();

    const [file] = await filesOf();
    expect(await filesOf()).toHaveLength(1);
    expect(file).toMatchObject({ kind: "image", status: "ready", summary: "A photo of a page of notes", note: null });
    expect(reader.calls).toEqual([{ hadOriginal: true }]);
    const chunks = await chunksOf(file!);
    expect(chunks.map((c) => [c.heading, c.method])).toEqual([["Transcription", "image-whole"], ["Description", "image-whole"]]);
    // The text's own row keeps the short description, as before.
    expect((await inbounds()).at(-1)).toMatchObject({ description: "A photo of a page of notes", status: "REPLIED" });
    expect(t.replier.inputs.at(-1)!.turns.find((x) => x.image)?.text).toBe("[Sent a photo]\nmy run");

    const r = await tools(file!, "morning run");
    expect(r.opened.ok && r.read.ok && r.found.ok).toBe(true);
    expect(r.read).toMatchObject({ message: expect.stringContaining("Morning run 5k") });
    expect(r.found).toMatchObject({ message: expect.stringContaining("image") });
  });

  it("a dense photo is read in strips from the original, with a summary", async () => {
    const reader = new FakeFileReader();
    reader.dense = true;
    t = await makeApp({ fileReader: reader, describer: new FakeDescriber() });
    await hello();
    await send("", "plan.jpg");
    await t.queue.idle();

    const [file] = await filesOf();
    const chunks = await chunksOf(file!);
    expect(chunks.map((c) => [c.heading, c.method])).toEqual([
      ["Transcription (strips)", "image-strips"],
      ["Transcription (whole image)", "image-whole-backup"],
      ["Description", "image-whole"],
    ]);
    expect(file!.summary).toBeTruthy();
    expect(await fileHealth(t.db)).toEqual({ densePhotosNotInStrips: 0, emptySummary: 0 });
    const r = await tools(file!, "schedule line");
    expect(r.read).toMatchObject({ ok: true, message: expect.stringContaining("Schedule line 20") });
  });

  it("a PDF: page by page, from the original, and the tools find it", async () => {
    t = await makeApp({ describer: new FakeDescriber(), fetchMedia: serving({ "essay.pdf": { bytes: makePdf([ESSAY, "Page two: the storm."]), contentType: "application/pdf" } }) });
    await hello();
    await send("draft", "essay.pdf");
    await t.queue.idle();

    const [file] = await filesOf();
    expect(file).toMatchObject({ kind: "document", pages: 2, status: "ready", summary: "An essay draft about a lighthouse", note: null });
    const chunks = await chunksOf(file!);
    expect(chunks.map((c) => [c.heading, c.method])).toEqual([["Page 1", "pdf-text"], ["Page 2", "pdf-text"]]);
    expect(chunks[1]!.text).toContain("the storm");
    const r = await tools(file!, "lighthouse");
    expect(r.opened.ok && r.read.ok && r.found.ok).toBe(true);
  });

  it("a voice note: its transcript is saved and found by search", async () => {
    t = await makeApp({ describer: new FakeDescriber() });
    await hello();
    await send("", "note.caf");
    await t.queue.idle();

    const [file] = await filesOf();
    expect(file).toMatchObject({ kind: "audio", status: "ready", summary: "I went for a run this morning" });
    expect((await chunksOf(file!)).map((c) => [c.heading, c.method, c.text])).toEqual([["Transcript", "speech-to-text", "I went for a run this morning"]]);
    const r = await tools(file!, "run this morning");
    expect(r.opened.ok && r.read.ok && r.found.ok).toBe(true);
    expect(r.found).toMatchObject({ message: expect.stringContaining("audio") });
  });

  it("a document: its text is saved", async () => {
    t = await makeApp({ describer: new FakeDescriber(), fetchMedia: serving({ "essay.docx": { bytes: await makeDocx(ESSAY), contentType: WORD } }) });
    await hello();
    await send("", "essay.docx");
    await t.queue.idle();

    const [file] = await filesOf();
    expect(file).toMatchObject({ kind: "document", status: "ready" });
    expect((await chunksOf(file!)).map((c) => [c.method, c.text.includes("lighthouse keeper")])).toEqual([["document-text", true]]);
    const r = await tools(file!, "lighthouse");
    expect(r.opened.ok && r.read.ok && r.found.ok).toBe(true);
  });

  it("a video: Gemini's account is saved", async () => {
    t = await makeApp({ watcher: new FakeWatcher(), fetchMedia: serving({ "set.mp4": { bytes: new Uint8Array([1, 2]), contentType: "video/mp4" } }) });
    await hello();
    await send("last set", "set.mp4");
    await t.queue.idle();

    const [file] = await filesOf();
    expect(file).toMatchObject({ kind: "video", status: "ready", summary: "Three squats in a garage" });
    expect((await chunksOf(file!)).map((c) => [c.method, c.text])).toEqual([["video-watch", new FakeWatcher().account]]);
    const r = await tools(file!, "squats");
    expect(r.opened.ok && r.read.ok && r.found.ok).toBe(true);
  });
});

describe("#481: types corrected on arrival, fallbacks and failures leave their reason", () => {
  it("a PDF with no telling name is read by the PDF path, and saved as a document", async () => {
    t = await makeApp({ describer: new FakeDescriber(), fetchMedia: serving({ unlabeled: { bytes: makePdf(["One", "Two"]), contentType: "application/octet-stream" } }) });
    await send("", "unlabeled");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ kind: "document", pages: 2 });
    expect((await chunksOf(file!)).map((c) => c.heading)).toEqual(["Page 1", "Page 2"]);
    expect((await inbounds())[0]!.mediaContentType).toBe("application/pdf");
  });

  it("with no stored original, a dense photo is read once and the record says why", async () => {
    const reader = new FakeFileReader();
    reader.dense = true;
    t = await makeApp({ fileReader: reader, describer: new FakeDescriber(), media: undefined });
    await send("", "plan.jpg");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file!.status).toBe("ready");
    expect(file!.note).toBe("read without the original: media storage is not set up");
    expect((await chunksOf(file!)).map((c) => c.method)).toEqual(["image-whole", "image-whole"]);
    expect(reader.calls).toEqual([{ hadOriginal: false }]);
  });

  it("a PDF with no stored original is saved as one block, and says why", async () => {
    t = await makeApp({ describer: new FakeDescriber(), media: undefined, fetchMedia: serving({ "essay.pdf": { bytes: makePdf([ESSAY, "Two"]), contentType: "application/pdf" } }) });
    await send("", "essay.pdf");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file!.note).toBe("PDF saved as one block: media storage is not set up");
    expect(await chunksOf(file!)).toHaveLength(1);
  });

  it("a failed read leaves a failed record with its reason, and the reply still goes out", async () => {
    const reader = new FakeFileReader();
    reader.error = "Empty read: stop=end_turn";
    t = await makeApp({ fileReader: reader, describer: new FakeDescriber() });
    await send("", "run.jpg");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ status: "failed", note: "photo read failed: Empty read: stop=end_turn" });
    expect(await chunksOf(file!)).toHaveLength(0);
    expect(sent()).toHaveLength(1);
  });

  it("a file that can't be opened, or is too big, still gets its record", async () => {
    t = await makeApp({ describer: new FakeDescriber() });
    await send("", "mystery.bin");
    await t.queue.idle();
    expect((await filesOf())[0]).toMatchObject({ status: "failed" });
    expect((await filesOf())[0]!.note).toBeTruthy();
  });

  it("a file over the size cap gets a failed record that says so", async () => {
    const tooBig: MediaFetcher = async () => {
      throw new MediaTooBigError("too big");
    };
    t = await makeApp({ fetchMedia: tooBig });
    await send("", "huge.mov");
    await t.queue.idle();
    expect((await filesOf())[0]).toMatchObject({ status: "failed", note: "too big to open" });
  });

  it("no description leaves a reason on the record, and the empty-summary check sees it", async () => {
    const describer = new FakeDescriber();
    describer.fail = true;
    t = await makeApp({ fileReader: new FakeFileReader(), describer });
    await send("", "run.jpg");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file!.note).toBe("no description: describer down");
    expect(await fileHealth(t.db)).toMatchObject({ emptySummary: 1 });
  });
});

describe("#481: saving doesn't depend on the reply", () => {
  it('"stop" while the file is being read: the reply is dropped, the record is saved', async () => {
    const lines = new ReplyLines();
    const reader = new FakeFileReader();
    t = await makeApp({ lines, fileReader: reader, describer: new FakeDescriber() });
    const slow = reader.pause();
    await send("my run", "run.jpg");
    await slow.reached;
    await send("stop");
    await until(() => lines.line(ME).cancelled);
    slow.release();
    await t.queue.idle();

    expect(sent()).toEqual([optOutWordConfirmation("stop")]);
    const [file] = await filesOf();
    expect(file).toMatchObject({ status: "ready" });
    expect(await chunksOf(file!)).not.toHaveLength(0);
  });

  it("a second text during a long read: the read goes on once, and one reply covers both", async () => {
    const lines = new ReplyLines();
    const reader = new FakeFileReader();
    t = await makeApp({ lines, fileReader: reader, describer: new FakeDescriber() });
    const slow = reader.pause();
    await send("my run", "run.jpg");
    await slow.reached;
    await send("it was a good one");
    await until(() => lines.line(ME).pending.length === 1 || lines.line(ME).interrupted);
    slow.release();
    await t.queue.idle();

    expect(reader.calls).toHaveLength(1);
    expect(await filesOf()).toHaveLength(1);
    expect(sent()).toHaveLength(1);
    const user = t.replier.inputs.at(-1)!.turns.filter((x) => x.role === "user");
    expect(user.map((x) => x.text)).toEqual(["[Sent a photo]\nmy run", "it was a good one"]);
    expect((await filesOf())[0]!.status).toBe("ready");
  });
});

describe("#481: a text picked up again after a restart", () => {
  it("a saved record is reused: the file is not read again, and the reply still sees it", async () => {
    const first = new FakeFileReader();
    const old = await makeApp({ fileReader: first, describer: new FakeDescriber() });
    const held = old.replier.pause();
    await postWebhook(old, inboundEvent({ content: "my run", media_url: url("run.jpg") }));
    for (let i = 0; i < 200 && old.replier.received.length < 1; i++) await sleep(5);
    await old.app.close();
    t = old;
    const [before] = await old.db.select().from(files);
    expect(before!.status).toBe("ready");

    const again = new FakeFileReader();
    const fresh = await restarted(old, again);
    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();

    expect(again.calls).toHaveLength(0);
    const rows = await old.db.select().from(files);
    expect(rows).toHaveLength(1);
    expect(await old.db.select().from(fileChunks)).toHaveLength(2);
    expect(fresh.replier.received.at(-1)!.find((x) => x.image)).toBeTruthy();
    expect(fresh.sendblue.sends).toHaveLength(1);
    held.release();
  });

  it("a read that never finished is read again once, into the same record, with the reason", async () => {
    const first = new FakeFileReader();
    const old = await makeApp({ fileReader: first, describer: new FakeDescriber() });
    const slow = first.pause();
    await postWebhook(old, inboundEvent({ content: "my run", media_url: url("run.jpg") }));
    await until(() => first.calls.length === 1);
    await old.app.close();
    t = old;
    const [stuck] = await old.db.select().from(files);
    expect(stuck!.status).toBe("reading");

    const again = new FakeFileReader();
    const fresh = await restarted(old, again);
    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();

    expect(again.calls).toHaveLength(1);
    const rows = await old.db.select().from(files);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: stuck!.id, status: "ready", note: "read again after a restart: the earlier read never finished" });
    expect(await old.db.select().from(fileChunks)).toHaveLength(2);
    slow.release();
  });
});

describe("#481: a text forgotten during the read", () => {
  it("is not saved", async () => {
    const reader = new FakeFileReader();
    t = await makeApp({ fileReader: reader, describer: new FakeDescriber() });
    const slow = reader.pause();
    await send("my run", "run.jpg");
    await slow.reached;
    const tester = (await getTesterByPhone(t.db, ME))!;
    const [msg] = await inbounds();
    // What the forget tool does for a text: marks it and removes its file.
    await t.db.insert(memoryForgotten).values({ testerId: tester.id, messageId: msg!.id });
    await deleteFilesByMessage(t.db, tester.id, [msg!.id]);
    slow.release();
    await t.queue.idle();
    expect(await t.db.select().from(fileChunks)).toHaveLength(0);
    expect(await filesOf()).toHaveLength(0);
  });
});

// #495: the REAL photo reader behind a fake Claude (tests 1-8 of the fix plan), so a test can only see what the reader
// can really return. "lantern" is in every copy, "marigold" only in the middle strip and the whole image, "peppermint"
// only in the strips, "thimble" (a misreading of "timber") only in the whole image.
describe("#495: a photo read in strips counts once, and never loses text ZOH could read", () => {
  const [TOP, MIDDLE, BOTTOM] = PAGE_STRIPS;
  const GAP = "[unreadable strip]";
  const wholeCutOff: PhotoAnswer = { cut: `TRANSCRIPTION:\n${PAGE_WHOLE}` };
  const down = new Error("overloaded");

  async function photo(model: ClaudeModel, overrides: Parameters<typeof makeApp>[0] = {}): Promise<File> {
    t = await makeApp({ fileReader: createFileReader(model), describer: new FakeDescriber(), fetchMedia: fetchTallPhoto, ...overrides });
    await hello();
    await send("", "plan.jpg");
    await t.queue.idle();
    const saved = await filesOf();
    expect(saved).toHaveLength(1);
    return saved[0]!;
  }

  const person = async () => (await getTesterByPhone(t.db, ME))!;
  const times = (text: string, part: string) => text.split(part).length - 1;

  /** A memory tool's answer, as ZOH gets it. A tool that fails fails the test. */
  async function tool(name: string, input: Record<string, unknown>): Promise<string> {
    const ctx = { at: new Date(), budget: { lookups: 0, searches: 0 }, media: t.media, checker: new FakeClaudeModel("SAFE") };
    const r = await runMemoryTool(t.db, await person(), name, input, ctx);
    if (!r.ok) throw new Error(`${name}: ${r.error}`);
    return r.message;
  }
  const read = (file: File) => tool("read_file", { file: `f:${file.id.slice(0, 8)}` });

  /** How many times search_files and search_memory each list the photo. */
  async function hits(file: File, query: string): Promise<[number, number]> {
    const ref = `f:${file.id.slice(0, 8)}`;
    return [times(await tool("search_files", { query }), ref), times(await tool("search_memory", { query }), ref)];
  }

  const pieces = async (file: File) => (await chunksOf(file)).map((c) => `${c.heading}: ${c.method}`).sort();
  const COMPLETE = ["Description: image-whole", "Transcription (strips): image-strips", "Transcription (whole image): image-whole-backup"];
  const WITH_GAP = ["Description: image-whole", "Transcription (strips): image-strips", "Transcription (whole image): image-whole"];
  const ONE_COPY = ["Description: image-whole", "Transcription: image-whole"];

  it("every strip read: found once, read_file leaves the backup out, and the backup is still saved", async () => {
    const file = await photo(new FakePhotoModel());
    expect(file).toMatchObject({ status: "ready", note: null });
    expect(await pieces(file)).toEqual(COMPLETE);
    expect(await hits(file, "lantern")).toEqual([1, 1]);
    const text = await read(file);
    expect(times(text, "lantern")).toBe(1);
    expect(text).toContain("peppermint");
    expect(text).toContain("A printed page");
  });

  it("an untiled photo still returns its one transcription", async () => {
    const file = await photo(new FakePhotoModel([], "TRANSCRIPTION:\nMorning run 5k\n\nDESCRIPTION:\nA running app screen"));
    expect(await pieces(file)).toEqual(ONE_COPY);
    expect(await read(file)).toContain("Morning run 5k");
    expect(await hits(file, "morning")).toEqual([1, 1]);
  });

  it.each<[string, PhotoAnswer, string]>([
    ["errors", down, "3 strip(s) could not be read"],
    ["is blank", "(no readable text)", "reading in strips found no text"],
    ["is blank, written differently", "(No readable text).", "reading in strips found no text"],
    ["has no text block", { noText: true }, "3 strip(s) could not be read"],
    ["is only [unreadable]", "[unreadable]", "3 strip(s) could not be read"],
  ])("1. every strip %s: the whole-image reading is the one copy, and the record says why", async (_, strip, why) => {
    const file = await photo(new FakePhotoModel([strip]));
    expect(file).toMatchObject({ status: "ready", note: why });
    expect(await pieces(file)).toEqual(ONE_COPY);
    expect(await hits(file, "marigold")).toEqual([1, 1]);
    const text = await read(file);
    expect(times(text, "marigold")).toBe(1);
    for (const placeholder of [GAP, "readable text)", "[no text block"]) expect(text).not.toContain(placeholder);
  });

  it.each<[string, PhotoAnswer]>([
    ["2. the middle strip errors", down],
    ["3. the middle strip has no text block", { noText: true }],
    ["3. the middle strip is cut off", { cut: "Week two\nMonday: mar" }],
    ["3. the middle strip is only [unreadable]", "[unreadable]"],
  ])("%s: its words are still found, once, and read_file has both copies", async (_, middle) => {
    const file = await photo(new FakePhotoModel([TOP, middle, BOTTOM]));
    expect(file).toMatchObject({ status: "ready", note: "1 strip(s) could not be read" });
    expect(await pieces(file)).toEqual(WITH_GAP);
    expect(await hits(file, "marigold")).toEqual([1, 1]); // only in the failed strip
    expect(await hits(file, "lantern")).toEqual([1, 1]); // in both copies

    // Several words, one in neither copy: the copy that matches best, whichever it is.
    for (const name of ["search_files", "search_memory"]) {
      const whole = await tool(name, { query: "lantern marigold zeppelin" });
      expect(times(whole, `f:${file.id.slice(0, 8)}`)).toBe(1);
      expect(whole).toContain("<b>marigold</b>");
      const strips = await tool(name, { query: "lantern peppermint zeppelin" });
      expect(times(strips, `f:${file.id.slice(0, 8)}`)).toBe(1);
      expect(strips).toContain("<b>peppermint</b>");
      // Both match equally well: the strips, which read "timber" right.
      expect(await tool(name, { query: "origami" })).toContain("timber");
    }

    const text = await read(file);
    for (const part of [GAP, "peppermint", "marigold", "Transcription (strips)", "Transcription (whole image)", "A printed page"]) expect(text).toContain(part);
  });

  it("3. a strip that is cut off keeps what it did read", async () => {
    const file = await photo(new FakePhotoModel([TOP, { cut: "Week two\nMonday: walnut" }, BOTTOM]));
    const strips = (await chunksOf(file)).find((c) => c.method === "image-strips")!;
    expect(strips.text).toContain(`Monday: walnut\n${GAP}\nWeek three`);
  });

  it("2. a photo with two copies doesn't push another photo out of a short search, and a tie shows the strips", async () => {
    // Both of the first photo's copies rank above the second photo's one.
    const twice = `${TOP}\nlantern lantern lantern`;
    let model = new FakePhotoModel([twice, down, BOTTOM], `TRANSCRIPTION:\n${twice}\n${MIDDLE}\n${BOTTOM}\n\nDESCRIPTION:\nA printed page`);
    const file = await photo({ create: (req) => model.create(req), async check() {} });
    const strips = (await chunksOf(file)).find((c) => c.method === "image-strips")!;
    model = new FakePhotoModel([], "TRANSCRIPTION:\nA lantern\n\nDESCRIPTION:\nA sign");
    await send("", "other.jpg");
    await t.queue.idle();
    const other = (await filesOf()).find((f) => f.id !== file.id)!;

    const found = await searchFiles(t.db, await person(), "lantern", 2);
    expect(found.map((h) => h.fileId)).toEqual([file.id, other.id]);
    expect(found[0]!.chunkId).toBe(strips.id);
    expect((await searchMemory(t.db, await person(), "lantern", 2)).map((h) => h.ref)).toEqual([`f:${file.id.slice(0, 8)}`, `f:${other.id.slice(0, 8)}`]);
  });

  it("4. the whole-image reading is cut off: found once, read once, and the description never holds the page", async () => {
    const model = new FakePhotoModel(PAGE_STRIPS, wholeCutOff);
    const file = await photo(model);
    expect(file).toMatchObject({ status: "ready", note: null });
    expect(await pieces(file)).toEqual(COMPLETE.slice(1));
    expect(await hits(file, "lantern")).toEqual([1, 1]);
    expect(times(await read(file), "lantern")).toBe(1);
    expect(model.wholeReads).toBe(1);
  });

  /** The photo is saved, the app stops before its reply goes out, and a new app picks the text up. */
  async function savedThenRestarted(model: FakePhotoModel, fetchMedia: MediaFetcher) {
    const old = await makeApp({ fileReader: createFileReader(model), describer: new FakeDescriber(), fetchMedia });
    t = old;
    await hello();
    const held = old.replier.pause();
    const before = old.replier.received.length;
    await send("my plan", "plan.jpg");
    await until(() => old.replier.received.length > before);
    await old.app.close();
    const [file] = await filesOf();
    const saved = await chunksOf(file!);

    const again = new FakePhotoModel();
    const fresh = await restarted(old, createFileReader(again));
    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();
    held.release();
    expect(again.wholeReads + again.stripReads).toBe(0);
    expect(fresh.sendblue.sends).toHaveLength(1);
    expect(await filesOf()).toHaveLength(1);
    expect(await chunksOf(file!)).toEqual(saved);
    return file!;
  }

  it("5. reading in strips crashes: the whole-image text is kept with the reason, and a restart doesn't read it again", async () => {
    // Wider than a JPEG can be (65,535), so cutting a strip out of it throws.
    const wide = await sharp({ create: { width: 65_600, height: 60, channels: 3, background: "#fff" } }).png().toBuffer();
    const file = await savedThenRestarted(new FakePhotoModel(), async () => ({ bytes: new Uint8Array(wide), contentType: "image/png" }));
    expect(file.status).toBe("ready");
    expect(file.note).toMatch(/^reading in strips failed: \S/);
    expect(await pieces(file)).toEqual(ONE_COPY);
    expect(await hits(file, "marigold")).toEqual([1, 1]);
  });

  it("6. two photos at once through one reader: the first one's failed strip is still counted", async () => {
    const first = new FakePhotoModel([TOP, down, BOTTOM]);
    const second = new FakePhotoModel();
    let secondBegan = () => {};
    const began = new Promise<void>((r) => { secondBegan = r; });
    const both: ClaudeModel = {
      async create(req) {
        if (JSON.stringify(req.messages).includes("Their caption: second")) {
          secondBegan();
          return second.create(req);
        }
        // The first photo's last strip waits until the second photo is being read.
        if (first.stripReads === 2) await began;
        return first.create(req);
      },
      async check() {},
    };
    t = await makeApp({ fileReader: createFileReader(both), describer: new FakeDescriber(), fetchMedia: fetchTallPhoto });
    await hello();
    await send("first", "plan.jpg");
    await until(() => first.stripReads === 2);
    await postWebhook(t, inboundEvent({ content: "second", media_url: url("other.jpg"), from_number: WESTERN, number: WESTERN }));
    await t.queue.idle();

    const all = await filesOf();
    expect(all).toHaveLength(2);
    const id = (await person()).id;
    const mine = all.find((f) => f.testerId === id)!;
    const theirs = all.find((f) => f.testerId !== id)!;
    expect(mine.note).toBe("1 strip(s) could not be read");
    expect(await pieces(mine)).toEqual(WITH_GAP);
    expect(theirs.note).toBeNull();
    expect(await pieces(theirs)).toEqual(COMPLETE);
  });

  it("7. the whole-image reading is cut off and every strip fails: what was read is saved, marked incomplete, and not read twice", async () => {
    const model = new FakePhotoModel([down], wholeCutOff);
    const file = await photo(model);
    expect(file).toMatchObject({ status: "ready", note: "the reading was cut off and is incomplete; 3 strip(s) could not be read" });
    expect(await pieces(file)).toEqual(["Transcription: image-whole"]);
    expect(await hits(file, "marigold")).toEqual([1, 1]);
    expect(model.wholeReads).toBe(1);
  });

  it.each([
    ["with its stored original", {}],
    ["with no stored original", { media: undefined }],
  ])("7. nothing read at all, %s: failed", async (_, overrides) => {
    const file = await photo(new FakePhotoModel([down], { cut: "TRANSCRIPTION:\n" }), overrides);
    expect(file.status).toBe("failed");
    expect(file.note).toContain("photo read failed: Empty read");
    expect(await chunksOf(file)).toHaveLength(0);
  });

  describe.each([["no method", null], ["the old method", "image-whole" as const]])("8. old rows with %s", (_, method) => {
    /** As saved before #495: the whole-image copy says nothing about being a backup. */
    async function old(model: FakePhotoModel, stripsText?: string): Promise<File> {
      const file = await photo(model);
      await t.db.update(fileChunks).set({ method }).where(eq(fileChunks.fileId, file.id));
      // The new reader can't make these any more, so what an old strips piece held is written by hand.
      if (stripsText) await t.db.update(fileChunks).set({ text: stripsText }).where(and(eq(fileChunks.fileId, file.id), eq(fileChunks.heading, "Transcription (strips)")));
      return file;
    }

    it("a complete strips reading hides the whole-image copy", async () => {
      const file = await old(new FakePhotoModel());
      expect(await hits(file, "lantern")).toEqual([1, 1]);
      expect(await hits(file, "thimble")).toEqual([0, 0]);
      expect(await read(file)).not.toContain("Transcription (whole image)");
    });

    it("a strips reading with a gap doesn't", async () => {
      const file = await old(new FakePhotoModel([TOP, down, BOTTOM]));
      expect(await hits(file, "marigold")).toEqual([1, 1]);
      expect(await hits(file, "lantern")).toEqual([1, 1]);
      expect(await read(file)).toContain("marigold");
    });

    it.each([
      `${TOP}\n[no text block: stop=max_tokens, blocks=none]\n${BOTTOM}`,
      GAP, "(no readable text)", "(No readable text).", "(could not read image dimensions)", "[unreadable]", "[unreadable]\n(no readable text)",
      "[no text block: stop=end_turn, blocks=thinking]",
    ])("nor does a strips piece saved as %j", async (stripsText) => {
      const file = await old(new FakePhotoModel(), stripsText);
      expect(await hits(file, "marigold")).toEqual([1, 1]);
      expect(await read(file)).toContain("marigold");
    });
  });

  it("9. the backup's own mark hides it, whatever its heading, and getFileChunks still returns it", async () => {
    const file = await photo(new FakePhotoModel());
    await t.db.update(fileChunks).set({ heading: "Another heading" }).where(and(eq(fileChunks.fileId, file.id), eq(fileChunks.heading, "Transcription (whole image)")));
    expect(await hits(file, "lantern")).toEqual([1, 1]);
    expect(await hits(file, "thimble")).toEqual([0, 0]);
    expect(await read(file)).not.toContain("Another heading");
    expect((await getFileChunks(t.db, file.id)).map((c) => c.method)).toContain("image-whole-backup");
  });

  it.each([
    ["every strip read: the strips and no backup", PAGE_STRIPS, ["Transcription (strips)"]],
    ["a strip failed: both copies", [TOP, down, BOTTOM], ["Transcription (strips)", "Transcription (whole image)"]],
  ])("10. the nightly pass, %s", async (_, strips, headings) => {
    await photo(new FakePhotoModel(strips));
    const zone = (await person()).timeZone;
    const model = new FakeClaudeModel();
    model.script("[]", { tools: [{ name: "write_daily_summary", input: { text: "Sent a plan." } }] });
    const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
    const keeper = createMemoryKeeper({ db: t.db, log, model, checker: new FakeClaudeModel("SAFE"), allowedNumbers: ["*"], now: () => zonedTime(addDays(localDate(new Date(), zone), 1), "03:30", zone) });
    await keeper.tick();
    const compare = model.requests.map((r) => r.system[0]!.text).find((s) => s.includes("NEW FILE CHUNKS TODAY"))!;
    expect((compare.match(/\[Transcription[^\]]*\]/g) ?? []).sort()).toEqual(headings.map((h) => `[${h}]`));
  });

  it("11. a photo read in strips and picked up again after a restart isn't read again: one text, the same pieces", async () => {
    const file = await savedThenRestarted(new FakePhotoModel(), fetchTallPhoto);
    expect(await pieces(file)).toEqual(COMPLETE);
  });

  it("12. read_file on a PDF with a page number returns from that page on", async () => {
    t = await makeApp({ describer: new FakeDescriber(), fetchMedia: serving({ "essay.pdf": { bytes: makePdf(["The harbor", "The storm", "The rescue"]), contentType: "application/pdf" } }) });
    await hello();
    await send("draft", "essay.pdf");
    await t.queue.idle();
    const [file] = await filesOf();
    const text = await tool("read_file", { file: `f:${file!.id.slice(0, 8)}`, page: 2 });
    expect(text).not.toContain("The harbor");
    expect(text).toContain("The storm");
    expect(text).toContain("The rescue");
  });

  it("13. the planner's search_memory finds a photo read in strips once, and nothing from the backup", async () => {
    const file = await photo(new FakePhotoModel());
    const ctx = { db: t.db, tester: await person(), now: new Date() };
    const search = (query: string) => executeDesignerTool(ctx as Parameters<typeof executeDesignerTool>[0], "search_memory", { query });
    expect(times(await search("lantern"), `f:${file.id.slice(0, 8)}`)).toBe(1);
    expect(await search("thimble")).toBe("No results.");
  });

  it("15. the console's memory search and forget check list it once, and nothing from the backup", async () => {
    const secret = "console-test-secret";
    const file = await photo(new FakePhotoModel(), { console: { password: "open sesame", sessionSecret: secret, names: ["Yanni"] } });
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(new Date(), "Yanni"), secret))}`;
    const id = (await person()).id;
    const ask = async (path: string) => {
      const res = await t.app.inject({ method: "POST", url: `/console/testers/${id}/memory/tools/${path}`, headers: { cookie } });
      expect(res.statusCode).toBe(200);
      return (res.json() as { text: string }).text;
    };
    expect(times(await ask("search?q=lantern"), `f:${file.id.slice(0, 8)}`)).toBe(1);
    expect(times(await ask("forget-check?topic=lantern"), `f:${file.id.slice(0, 8)}`)).toBe(1);
    expect(await ask("search?q=thimble")).toBe("No results.");
    expect(await ask("forget-check?topic=thimble")).toContain("Clear.");
  });

  it.each<[string, readonly PhotoAnswer[], number]>([
    ["every strip read counts 0", PAGE_STRIPS, 0],
    ["every strip failed counts 1", [down], 1],
  ])("16. file-health, a dense photo with %s", async (_, strips, count) => {
    await photo(new FakePhotoModel(strips));
    expect(await fileHealth(t.db)).toEqual({ densePhotosNotInStrips: count, emptySummary: 0 });
  });
});
