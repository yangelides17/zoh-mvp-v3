import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDocx, makePdf } from "../eval/media.js";
import { buildApp } from "../src/app.js";
import { consoleMessages, fileChunks, files, memoryDaily, memoryForgotten, messages, scheduleEntries, schedulePointers, type File } from "../src/db/schema.js";
import type { ClaudeModel } from "../src/claude/replier.js";
import { localDate } from "../src/coach/state.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { createFileReader, type FileReader } from "../src/media/reader.js";
import { deleteFilesByMessage, getFileChunks, searchFiles } from "../src/memory/files.js";
import { fileHealth } from "../src/memory/file-health.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { ensureRequiredPages, getEntriesByTester, getEntrySources, pageRef } from "../src/memory/store.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import { searchMemory } from "../src/memory/writer.js";
import { ReplyLines } from "../src/pipeline/conversation.js";
import type { Logger, PipelineDeps } from "../src/pipeline/inbound.js";
import { executeDesignerTool } from "../src/planning/tools.js";
import { buildStepNeighbourhood } from "../src/schedule/wakeup-context.js";
import { optOutWordConfirmation } from "../src/testers/commands.js";
import { getTesterByPhone } from "../src/testers/testers.js";
import { MediaTooBigError, type MediaFetcher } from "../src/media/storage.js";
import { VideoWatchError } from "../src/video/gemini.js";
import { addDays, zonedTime } from "../src/time.js";
import {
  DEV, FakeClaudeModel, FakeDescriber, FakeFileReader, FakeMedia, FakePhotoModel, FakeReplier, FakeSendblue, FakeTranscriber, FakeWatcher,
  ME, PAGE_STRIPS, PAGE_WHOLE, SECRET, WESTERN, fakeFetchMedia, fetchTallPhoto, inboundEvent, makeApp, postWebhook, seedCommitment, seedStep, type PhotoAnswer, type TestApp,
} from "./helpers.js";

/** #506 test 26: the real PDF library, except that its nth read from now fails. */
const pdf = vi.hoisted(() => ({ failOn: 0, reads: 0 }));
vi.mock("unpdf", async (original) => {
  const real = await original<typeof import("unpdf")>();
  return {
    ...real,
    extractText: ((...args: Parameters<typeof real.extractText>) => {
      if (++pdf.reads === pdf.failOn) throw new Error("bad page tree");
      return real.extractText(...args);
    }) as typeof real.extractText,
  };
});

// #481 (file pipeline stage 1): every file is read in full and saved BEFORE the reply, by one step that hands what
// it learned along. Each test sends the file through the webhook and the real pipeline; only outside services are fake.

let t: TestApp;
afterEach(async () => {
  pdf.failOn = 0;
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

/** Serves named files; anything else as the shared fake does. Each download is its own bytes, as a real one is (the PDF library takes what it's given). */
function serving(named: Record<string, { bytes: Uint8Array; contentType: string }>): MediaFetcher {
  return async (u) => {
    const found = named[u.split("/").pop()!];
    return found ? { ...found, bytes: new Uint8Array(found.bytes) } : fakeFetchMedia(u);
  };
}

const filesOf = () => t.db.select().from(files);
const chunksOf = async (file: File) => (await t.db.select().from(fileChunks).where(eq(fileChunks.fileId, file.id))).sort((a, b) => (a.pageFrom ?? 0) - (b.pageFrom ?? 0));
const inbounds = () => t.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "inbound"))).orderBy(messages.createdAt);
const sent = () => t.sendblue.sends.map((s) => s.content);
const person = async () => (await getTesterByPhone(t.db, ME))!;
const times = (text: string, part: string) => text.split(part).length - 1;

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
async function restarted(old: TestApp, reader: FileReader, overrides: Partial<PipelineDeps> = {}) {
  const sendblue = new FakeSendblue();
  const replier = new FakeReplier();
  const built = await buildApp({
    pipeline: {
      db: old.db, allowedNumbers: [ME, DEV, WESTERN], devNumbers: [DEV], typingIndicator: true, sendblue, replier,
      media: new FakeMedia(), transcriber: new FakeTranscriber(), fetchMedia: fakeFetchMedia, retryDelaysMs: [0, 0],
      fileReader: reader, describer: new FakeDescriber(), now: () => new Date(Date.now() + 3 * 60_000), ...overrides,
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
    // #506 test 22: nor does the text itself get a description, which later replies and memory would read.
    expect((await inbounds())[0]!.description).toBeNull();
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

// #506: the follow-ups to #481. The numbers are the plan's.
const PDF = "application/pdf";
const MP4 = "video/mp4";
const VOICE = "I went for a run this morning";
const COPY_FAILED = "our copy couldn't be stored when it arrived: bucket down";
const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

/** Our file storage, unreachable while `down`. */
class FlakyMedia extends FakeMedia {
  constructor(public down = true) {
    super();
  }
  override async put(key: string, bytes: Uint8Array, contentType: string) {
    if (this.down) throw new Error("bucket down");
    return super.put(key, bytes, contentType);
  }
}

const goneLink: MediaFetcher = async () => {
  throw new Error("Media download failed (HTTP 404)");
};
const tooBigNow: MediaFetcher = async () => {
  throw new MediaTooBigError("too big");
};

const fileRef = (file: File) => `f:${file.id.slice(0, 8)}`;
const textRef = (file: File) => `m:${file.messageId!.slice(0, 8)}`;
/** The last text ZOH was given to answer, as it read it. */
const lastRead = (app: TestApp) => app.replier.received.at(-1)!.filter((x) => x.role === "user").at(-1)!;

/** The file is read and saved, the app stops before its reply goes out, and a new app (with `after`) picks the text up. */
async function stoppedAfterReading(before: Parameters<typeof makeApp>[0], name: string, after: Partial<PipelineDeps>) {
  const old = await makeApp({ describer: new FakeDescriber(), fileReader: new FakeFileReader(), ...before });
  t = old;
  await hello();
  const held = old.replier.pause();
  const replies = old.replier.received.length;
  await send("here it is", name);
  await until(() => old.replier.received.length > replies);
  await old.app.close();
  const [saved] = await filesOf();
  const pieces = await chunksOf(saved!);
  const reader = new FakeFileReader();
  const fresh = await restarted(old, reader, after);
  expect(await fresh.resume()).toBe(1);
  await fresh.queue.idle();
  held.release();
  expect(fresh.sendblue.sends).toHaveLength(1);
  expect(await filesOf()).toHaveLength(1);
  const [file] = await filesOf();
  return { fresh, saved: saved!, pieces, file: file!, reader };
}

describe("#506: a file already read stays read when its second download fails", () => {
  const essay = { fetchMedia: serving({ "essay.pdf": { bytes: makePdf([ESSAY, "Page two: the storm."]), contentType: PDF } }) };
  const set = { watcher: new FakeWatcher(), fetchMedia: serving({ "set.mp4": { bytes: new Uint8Array([1, 2]), contentType: MP4 } }) };

  it("1. a PDF whose link is gone: the record and its pieces are unchanged, and ZOH gets its words", async () => {
    const { fresh, saved, pieces, file } = await stoppedAfterReading(essay, "essay.pdf", { fetchMedia: goneLink });
    expect(saved).toMatchObject({ status: "ready", summary: "An essay draft about a lighthouse", pages: 2, note: null });
    expect(file).toEqual(saved);
    expect(await chunksOf(file)).toEqual(pieces);
    expect(lastRead(fresh).text).toContain("lighthouse keeper");
  });

  it("2. a video that comes back too big: the same, and ZOH gets its saved account", async () => {
    const { fresh, saved, pieces, file } = await stoppedAfterReading(set, "set.mp4", { fetchMedia: tooBigNow });
    expect(saved).toMatchObject({ status: "ready", summary: "Three squats in a garage" });
    expect(file).toEqual(saved);
    expect(await chunksOf(file)).toEqual(pieces);
    expect(lastRead(fresh).text).toContain(new FakeWatcher().account);
    expect(lastRead(fresh).text).not.toContain("too big");
  });

  it("3. a photo whose link is gone: ZOH sees its saved description", async () => {
    const { fresh, saved, file } = await stoppedAfterReading({}, "run.jpg", { fetchMedia: goneLink });
    expect(file).toEqual(saved);
    expect(lastRead(fresh).text).toBe("[Sent a photo earlier: A photo of a page of notes]\nhere it is");
  });

  it("4. guard: a read that never finished, then a gone link, still ends as failed with its reason", async () => {
    const first = new FakeFileReader();
    const old = await makeApp({ fileReader: first, describer: new FakeDescriber() });
    t = old;
    const slow = first.pause();
    await send("my run", "run.jpg");
    await slow.reached;
    await old.app.close();
    const fresh = await restarted(old, new FakeFileReader(), { fetchMedia: goneLink });
    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();
    const [file] = await filesOf();
    expect(file!.status).toBe("failed");
    expect(file!.note).toContain("could not be received: Media download failed (HTTP 404)");
    expect(lastRead(fresh).text).toContain("[Sent a photo that couldn't be opened]");
    expect(fresh.sendblue.sends).toHaveLength(1);
    slow.release();
  });
});

describe("#506: storage is down: the file is read all the same, and the record says why there is no copy", () => {
  const down = () => ({ media: new FlakyMedia(), describer: new FakeDescriber() });

  it("5 and 8. a dense photo: read in strips and in the reply; the file tools give its words and say it can't be opened again", async () => {
    t = await makeApp({ ...down(), fileReader: createFileReader(new FakePhotoModel()), fetchMedia: fetchTallPhoto });
    await hello();
    await send("my plan", "plan.jpg");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ status: "ready", note: COPY_FAILED, summary: "A photo of a page of notes" });
    expect((await chunksOf(file!)).map((c) => c.method)).toContain("image-strips");
    expect(lastRead(t).image).toBeTruthy();
    expect((await inbounds()).at(-1)).toMatchObject({ mediaKey: null, status: "REPLIED", error: null });
    expect(sent()).toHaveLength(2); // hello's reply, and this one

    const r = await tools(file!, "peppermint");
    expect(r.opened).toMatchObject({ ok: true, message: expect.stringMatching(/can't be opened again\..*A photo of a page of notes/) });
    expect(r.read).toMatchObject({ ok: true, message: expect.stringContaining("peppermint") });
    expect(r.found).toMatchObject({ ok: true, message: expect.stringContaining(fileRef(file!)) });
  });

  it("6. a PDF: saved page by page and attached to the reply", async () => {
    t = await makeApp({ ...down(), fetchMedia: serving({ "essay.pdf": { bytes: makePdf([ESSAY, "Two"]), contentType: PDF } }) });
    await send("draft", "essay.pdf");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ status: "ready", pages: 2, note: COPY_FAILED });
    expect((await chunksOf(file!)).map((c) => c.heading)).toEqual(["Page 1", "Page 2"]);
    expect(lastRead(t).pdf).toBeTruthy();
    expect(sent()).toHaveLength(1);
  });

  it.each([
    ["voice note", "note.caf", VOICE],
    ["video", "set.mp4", new FakeWatcher().account],
  ])("7. a %s: its words are saved and in the reply", async (_, name, words) => {
    t = await makeApp({ ...down(), watcher: new FakeWatcher(), fetchMedia: serving({ "set.mp4": { bytes: new Uint8Array([1, 2]), contentType: MP4 } }) });
    await send("", name);
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ status: "ready", note: COPY_FAILED });
    expect((await chunksOf(file!)).map((c) => c.text)).toEqual([words]);
    expect(lastRead(t).text).toContain(words);
    expect(sent()).toHaveLength(1);
  });

  it("7. speech-to-text is down as well: the record gives both reasons, and the reply still goes out", async () => {
    const transcriber = new FakeTranscriber();
    transcriber.transcribe = async () => {
      throw new Error("speech down");
    };
    t = await makeApp({ ...down(), transcriber });
    await send("", "note.caf");
    await t.queue.idle();
    expect(await filesOf()).toMatchObject([{ status: "failed", note: `${COPY_FAILED}; could not be received: speech down` }]);
    expect(sent()).toHaveLength(1);
  });

  it("9. storage is back after a restart: the record is reused and the copy is stored", async () => {
    const media = new FakeMedia();
    const { saved, file, reader } = await stoppedAfterReading({ media: new FlakyMedia() }, "run.jpg", { media });
    expect(saved).toMatchObject({ status: "ready", note: COPY_FAILED });
    expect(file).toEqual(saved);
    expect(reader.calls).toHaveLength(0);
    const { mediaKey } = (await inbounds()).at(-1)!;
    expect(mediaKey).toBeTruthy();
    expect([...media.objects.keys()]).toEqual([mediaKey]);
  });

  it("9. storage is still down after a restart: the record is as it was, its reason there once, and the founders heard once", async () => {
    const { fresh, saved, file } = await stoppedAfterReading({ media: new FlakyMedia() }, "run.jpg", { media: new FlakyMedia() });
    expect(saved).toMatchObject({ status: "ready", note: COPY_FAILED });
    expect(file).toEqual(saved);
    expect(lastRead(fresh).image).toBeTruthy();
    expect(await t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "failure"))).toHaveLength(1);
  });

  it("10. the copy was stored, the app stopped mid-read, then storage is down: the copy stays, and nobody is told it's missing", async () => {
    const first = new FakeFileReader();
    const old = await makeApp({ fileReader: first, describer: new FakeDescriber() });
    t = old;
    const slow = first.pause();
    await send("my run", "run.jpg");
    await slow.reached;
    await old.app.close();
    const key = (await inbounds())[0]!.mediaKey;
    expect(key).toBeTruthy();
    const again = new FakeFileReader();
    const fresh = await restarted(old, again, { media: new FlakyMedia() });
    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();
    expect(again.calls).toEqual([{ hadOriginal: true }]);
    expect((await filesOf())[0]).toMatchObject({ status: "ready", note: "read again after a restart: the earlier read never finished" });
    expect((await inbounds())[0]!.mediaKey).toBe(key);
    expect(await t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "failure"))).toHaveLength(0);
    slow.release();
  });

  it("27. two files in a day are one alert to the founders, and a reply that fails in the same hour still gets its own", async () => {
    const now = new Date("2026-12-28T15:10:00Z");
    t = await makeApp({ ...down(), now: () => now });
    await send("", "note.caf");
    await t.queue.idle();
    await send("", "run.jpg");
    await t.queue.idle();
    const alerts = async () => (await t.db.select().from(consoleMessages).where(eq(consoleMessages.kind, "alert"))).filter((a) => a.topic === "failure").map((a) => a.body);
    expect(await alerts()).toEqual([expect.stringContaining("couldn't be saved to our storage")]);
    t.replier.fail = true;
    await send("you there?");
    await t.queue.idle();
    expect(await alerts()).toHaveLength(2);
  });
});

describe("#506: a voice note is judged once and found once", () => {
  async function voiceNote(overrides: Parameters<typeof makeApp>[0] = {}): Promise<File> {
    t = await makeApp({ describer: new FakeDescriber(), fileReader: new FakeFileReader(), ...overrides });
    await hello();
    await send("", "note.caf");
    await t.queue.idle();
    return (await filesOf())[0]!;
  }

  /** The real nightly run, at 3:30 the next morning: what the compare step was given, and what was logged and recorded. */
  async function night(...writer: Parameters<FakeClaudeModel["script"]>) {
    const zone = (await person()).timeZone;
    const model = new FakeClaudeModel();
    model.script(...writer, { tools: [{ name: "write_daily_summary", input: { text: "Sent something." } }] });
    const warnings: string[] = [];
    const log = { ...silent, warn: (_: unknown, line: string) => warnings.push(line) } as unknown as Logger;
    const keeper = createMemoryKeeper({ db: t.db, log, model, checker: new FakeClaudeModel("SAFE"), allowedNumbers: ["*"], now: () => zonedTime(addDays(localDate(new Date(), zone), 1), "03:30", zone) });
    await keeper.tick();
    const [compare] = model.requests;
    const [daily] = await t.db.select().from(memoryDaily);
    return { compare: `${compare!.system[0]!.text}\n${String(compare!.messages[0]!.content)}`, warnings, daily: daily! };
  }
  // One fact from the text itself, so the night's record (which lists unjudged files) is written.
  const atom = (file: File) => JSON.stringify([{ disposition: "held", text: "ran this morning", source: textRef(file) }]);

  it("11. the nightly pass gets its words once, and doesn't call it an unjudged file", async () => {
    const file = await voiceNote();
    const { compare, warnings, daily } = await night(atom(file));
    expect(times(compare, VOICE)).toBe(1);
    expect(warnings).not.toContain("Files with no atom from compare step");
    expect(daily.metadata).toMatchObject({ counts: { total: 1 } });
    expect(daily.metadata).not.toHaveProperty("unjudgedFiles");
  });

  it("12. a memory entry filed from it still links to its file", async () => {
    const file = await voiceNote();
    const tester = await person();
    const { root } = await ensureRequiredPages(t.db, tester, new Date());
    const page = pageRef(root.id);
    await night(
      JSON.stringify([{ disposition: "new", text: "Runs in the morning", source: textRef(file), targetPage: page }]),
      { tools: [{ name: "open_pages", input: { pages: [page] } }] },
      { tools: [{ name: "add_entry", input: { page, type: "fact", text: "Runs in the morning", source: textRef(file), items: [1] } }] },
    );
    const entry = (await getEntriesByTester(t.db, tester.id)).find((e) => e.text === "Runs in the morning")!;
    expect(await getEntrySources(t.db, entry.id)).toMatchObject([{ kind: "file", refId: file.id }]);
  });

  it("13. guard: a photo nobody judged is still flagged", async () => {
    const voice = await voiceNote();
    await send("", "run.jpg");
    await t.queue.idle();
    const photo = (await filesOf()).find((f) => f.kind === "image")!;
    const { warnings, daily } = await night(atom(voice));
    expect(warnings).toContain("Files with no atom from compare step");
    expect(daily.metadata).toMatchObject({ unjudgedFiles: [fileRef(photo)] });
  });

  /** ZOH's own search tools, as ZOH calls them. */
  const search = async (name: string, query: string) => {
    const r = await runMemoryTool(t.db, await person(), name, { query }, { at: new Date(), budget: { lookups: 0, searches: 0 }, media: t.media, checker: new FakeClaudeModel("SAFE") });
    if (!r.ok) throw new Error(r.error);
    return r.message.split("\n");
  };

  it("14. ZOH's search_memory finds it once, by the text's ref; search_files still finds the file", async () => {
    const file = await voiceNote();
    expect(await search("search_memory", "run")).toEqual([expect.stringContaining(`${textRef(file)} (their voice note`)]);
    expect((await search("search_files", "run")).join("\n")).toContain(fileRef(file));
  });

  it("15. the planner's search finds it once", async () => {
    const file = await voiceNote();
    const ctx = { db: t.db, tester: await person(), now: new Date() } as Parameters<typeof executeDesignerTool>[0];
    const found = await executeDesignerTool(ctx, "search_memory", { query: "run" });
    expect(times(found, textRef(file))).toBe(1);
    expect(found).not.toContain(fileRef(file));
  });

  it("16. a planned text's Related line has it once", async () => {
    await voiceNote();
    const tester = await person();
    const at = new Date();
    const step = await seedStep(t.db, tester, await seedCommitment(t.db, tester, at), localDate(at, tester.timeZone), [], "run this morning");
    const [entry] = await t.db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: at, tooLateAt: new Date(at.getTime() + 3_600_000),
      purpose: "kickoff", why: "step", createdBy: "planner", status: "pending", createdAt: at, updatedAt: at,
    }).returning();
    await t.db.insert(schedulePointers).values({ entryId: entry!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });
    const related = (await buildStepNeighbourhood(t.db, tester, entry!))!.split("Related: ")[1]!;
    expect(times(related, "went for a")).toBe(1);
  });

  it("17. the console's memory search and forget check list it once", async () => {
    const secret = "console-test-secret";
    const file = await voiceNote({ console: { password: "open sesame", sessionSecret: secret, names: ["Yanni"] } });
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(new Date(), "Yanni"), secret))}`;
    const id = (await person()).id;
    for (const path of ["search?q=run", "forget-check?topic=run"]) {
      const res = await t.app.inject({ method: "POST", url: `/console/testers/${id}/memory/tools/${path}`, headers: { cookie } });
      const { text } = res.json() as { text: string };
      expect(times(text, textRef(file))).toBe(1);
      expect(text).not.toContain(fileRef(file));
    }
  });

  it("28. a video is found once by search_memory too", async () => {
    t = await makeApp({ watcher: new FakeWatcher(), fetchMedia: serving({ "set.mp4": { bytes: new Uint8Array([1, 2]), contentType: MP4 } }) });
    await hello();
    await send("", "set.mp4");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(await search("search_memory", "parallel")).toEqual([expect.stringContaining(`${textRef(file!)} (their video`)]);
    expect((await search("search_files", "parallel")).join("\n")).toContain(fileRef(file!));
  });
});

describe("#506: safeguards of the file step that had no test", () => {
  it("19. a voice note is reused after a restart, not transcribed again", async () => {
    const transcriber = new FakeTranscriber();
    const { fresh, saved, file } = await stoppedAfterReading({}, "note.caf", { transcriber });
    expect(transcriber.calls).toBe(0);
    expect(file).toEqual(saved);
    expect(lastRead(fresh).text).toContain(VOICE);
  });

  it("20. a video is reused after a restart, not watched again", async () => {
    const fetchMedia = serving({ "set.mp4": { bytes: new Uint8Array([1, 2]), contentType: MP4 } });
    const watcher = new FakeWatcher();
    const { fresh, saved, file } = await stoppedAfterReading({ watcher: new FakeWatcher(), fetchMedia }, "set.mp4", { watcher, fetchMedia });
    expect(watcher.requests).toHaveLength(0);
    expect(file).toEqual(saved);
    expect(lastRead(fresh).text).toContain(watcher.account);
  });

  it("21. pieces from a reading that broke halfway are cleared before it is read again", async () => {
    const fetchMedia = serving({ "essay.pdf": { bytes: makePdf(["The harbor", "The storm"]), contentType: PDF } });
    // The database refuses the second page, so the first run saves only the first.
    const old = await makeApp({ describer: new FakeDescriber(), fetchMedia });
    t = old;
    await t.db.execute(sql`create function no_page_two() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$`);
    await t.db.execute(sql`create trigger no_page_two before insert on file_chunks for each row when (new.page_from = 2) execute function no_page_two()`);
    const held = old.replier.pause();
    await send("draft", "essay.pdf");
    await until(() => old.replier.received.length === 1);
    await old.app.close();
    const [broken] = await filesOf();
    expect(broken).toMatchObject({ status: "failed", note: expect.stringContaining("read failed: ") });
    expect((await chunksOf(broken!)).map((c) => c.heading)).toEqual(["Page 1"]);
    await t.db.execute(sql`drop trigger no_page_two on file_chunks`);

    const fresh = await restarted(old, new FakeFileReader(), { fetchMedia });
    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();
    held.release();
    const [file] = await filesOf();
    expect(file).toMatchObject({ id: broken!.id, status: "ready", note: "read again: the earlier read ended as failed" });
    expect((await chunksOf(file!)).map((c) => c.heading)).toEqual(["Page 1", "Page 2"]);
  });

  it("23. a voice note with an empty transcript is failed, with the reason", async () => {
    const transcriber = new FakeTranscriber();
    transcriber.transcribe = async () => "";
    t = await makeApp({ transcriber });
    await send("", "note.caf");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ kind: "audio", status: "failed", note: "no transcript: speech-to-text returned nothing" });
    expect(await chunksOf(file!)).toHaveLength(0);
    expect(sent()).toHaveLength(1);
  });

  it("24. a video that couldn't be watched is failed, with the reason", async () => {
    const watcher = new FakeWatcher();
    watcher.fail = new VideoWatchError("failed", "Gemini is down");
    t = await makeApp({ watcher, fetchMedia: serving({ "set.mp4": { bytes: new Uint8Array([1, 2]), contentType: MP4 } }) });
    await send("", "set.mp4");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ kind: "video", status: "failed", note: "video not watched: Gemini is down" });
    expect(await chunksOf(file!)).toHaveLength(0);
    expect(sent()).toHaveLength(1);
  });

  it("25. a first download that fails leaves a failed record that says so", async () => {
    t = await makeApp({ fetchMedia: goneLink });
    await send("my run", "run.jpg");
    await t.queue.idle();
    expect(await filesOf()).toMatchObject([{ status: "failed", note: "could not be received: Media download failed (HTTP 404)" }]);
    expect(sent()).toHaveLength(1);
  });

  it("26. a PDF that can't be read by page is saved as one block, with the reason", async () => {
    t = await makeApp({ describer: new FakeDescriber(), fetchMedia: serving({ "essay.pdf": { bytes: makePdf([ESSAY, "Two"]), contentType: PDF } }) });
    pdf.reads = 0;
    pdf.failOn = 2; // the first read is for the reply, the second for the pages
    await send("draft", "essay.pdf");
    await t.queue.idle();
    const [file] = await filesOf();
    expect(file).toMatchObject({ status: "ready", note: "PDF saved as one block: page-by-page reading failed (bad page tree)" });
    const chunks = await chunksOf(file!);
    expect(chunks.map((c) => [c.pageFrom, c.pageTo])).toEqual([[1, 2]]);
    expect(chunks[0]!.text).toContain("lighthouse keeper");
  });
});
