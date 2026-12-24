import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { makeDocx, makePdf } from "../eval/media.js";
import { buildApp } from "../src/app.js";
import { fileChunks, files, memoryForgotten, messages, type File } from "../src/db/schema.js";
import { deleteFilesByMessage } from "../src/memory/files.js";
import { fileHealth } from "../src/memory/file-health.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { ReplyLines } from "../src/pipeline/conversation.js";
import { optOutWordConfirmation } from "../src/testers/commands.js";
import { getTesterByPhone } from "../src/testers/testers.js";
import { MediaTooBigError, type MediaFetcher } from "../src/media/storage.js";
import {
  DEV, FakeClaudeModel, FakeDescriber, FakeFileReader, FakeMedia, FakeReplier, FakeSendblue, FakeTranscriber, FakeWatcher,
  ME, SECRET, WESTERN, fakeFetchMedia, inboundEvent, makeApp, postWebhook, type TestApp,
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
    if (r.read.ok) expect(r.read.message).toContain("Morning run 5k");
    if (r.found.ok) expect(r.found.message).toContain("image");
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
    if (r.read.ok) expect(r.read.message).toContain("Schedule line 20");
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
    if (r.found.ok) expect(r.found.message).toContain("audio");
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
  /** The app after a restart: the same database, its own fakes. */
  async function restarted(old: TestApp, reader: FakeFileReader, transcriber = new FakeTranscriber()) {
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

describe("#495: a photo read in strips counts once", () => {
  async function densePhoto(setup?: (r: FakeFileReader) => void) {
    const reader = new FakeFileReader();
    reader.dense = true;
    setup?.(reader);
    t = await makeApp({ fileReader: reader, describer: new FakeDescriber() });
    await hello();
    await send("", "plan.jpg");
    await t.queue.idle();
    const [file] = await filesOf();
    return file!;
  }
  const hitsFor = async (query: string) => (await import("../src/memory/files.js")).searchFiles(t.db, (await getTesterByPhone(t.db, ME))!, query, 10);

  it("search finds a tiled photo once, and read_file leaves the backup out (which is still saved)", async () => {
    const file = await densePhoto();
    const hits = await hitsFor("schedule line");
    expect(hits.filter((h) => h.fileId === file.id)).toHaveLength(1);
    const r = await tools(file, "schedule line");
    expect(r.read.ok && r.read.message).toContain("Schedule line 20");
    if (r.read.ok) {
      expect(r.read.message).toContain("A printed schedule");
      expect(r.read.message).not.toContain("Transcription (whole image)");
    }
    const { getFileChunks } = await import("../src/memory/files.js");
    expect((await getFileChunks(t.db, file.id)).map((c) => [c.heading, c.method])).toContainEqual(["Transcription (whole image)", "image-whole-backup"]);
  });

  it("search_memory finds a tiled photo once", async () => {
    const file = await densePhoto();
    const tester = (await getTesterByPhone(t.db, ME))!;
    const ctx = { at: new Date(), budget: { lookups: 0, searches: 0 }, media: t.media, checker: new FakeClaudeModel("SAFE") };
    const found = await runMemoryTool(t.db, tester, "search_memory", { query: "schedule line" }, ctx);
    expect(found.ok).toBe(true);
    if (found.ok) expect(found.message.split(`f:${file.id.slice(0, 8)}`).length - 1).toBe(1);
  });

  it("an untiled photo still returns its one transcription", async () => {
    const reader = new FakeFileReader();
    t = await makeApp({ fileReader: reader, describer: new FakeDescriber() });
    await hello();
    await send("my run", "run.jpg");
    await t.queue.idle();
    const [file] = await filesOf();
    const r = await tools(file!, "morning run");
    if (r.read.ok) expect(r.read.message).toContain("Morning run 5k");
    expect((await hitsFor("morning run")).filter((h) => h.fileId === file!.id)).toHaveLength(1);
  });

  it("tiled with no strips text: the whole-image reading is the main copy", async () => {
    const file = await densePhoto((r) => { r.stripsEmpty = true; });
    expect((await chunksOf(file)).map((c) => [c.heading, c.method])).toContainEqual(["Transcription (whole image)", "image-whole"]);
    const r = await tools(file, "schedule line");
    if (r.read.ok) expect(r.read.message).toContain("Schedule line 1 only");
    expect((await hitsFor("schedule line")).filter((h) => h.fileId === file.id)).toHaveLength(1);
  });

  it("old rows with no method are told apart by heading: one hit, backup not read", async () => {
    const file = await densePhoto();
    await t.db.update(fileChunks).set({ method: null }).where(eq(fileChunks.fileId, file.id));
    expect((await hitsFor("schedule line")).filter((h) => h.fileId === file.id)).toHaveLength(1);
    const r = await tools(file, "schedule line");
    if (r.read.ok) expect(r.read.message).not.toContain("Transcription (whole image)");
  });

  it("a restart reuses the strips transcription, not the description or the backup", async () => {
    const reader = new FakeFileReader();
    reader.dense = true;
    const old = await makeApp({ fileReader: reader, describer: new FakeDescriber() });
    t = old;
    await postWebhook(old, inboundEvent({ content: "plan", media_url: url("plan.jpg") }));
    await old.queue.idle();
    const { readFileChunks } = await import("../src/memory/files.js");
    const [file] = await old.db.select().from(files);
    const pieces = await readFileChunks(old.db, file!.testerId, file!.id);
    expect(pieces.map((p) => p.heading).sort()).toEqual(["Description", "Transcription (strips)"]);
  });
});
