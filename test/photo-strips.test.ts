import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDocx } from "../eval/media.js";
import { createClaudeModel, type ClaudeModel, type ModelRequest } from "../src/claude/replier.js";
import { fileChunks, files, messages, type File } from "../src/db/schema.js";
import type { ClaudeImage } from "../src/media/images.js";
import { createFileReader } from "../src/media/reader.js";
import { createMediaDescriber, type MediaDescriber } from "../src/memory/describe.js";
import {
  FakeDescriber, ME, WESTERN, inboundEvent, makeApp, photoPart, photoResponse, postWebhook, tallPhoto, testPhoto, type PhotoAnswer, type TestApp,
} from "./helpers.js";

/** The real image library, except that cutting the strip at `failAt` fails. Notes where each strip was cut. */
const cutting = vi.hoisted(() => ({ failAt: -1, cuts: [] as number[] }));
vi.mock("sharp", async (original) => {
  const real = (await original<typeof import("sharp")>()).default;
  const wrapped = (...args: Parameters<typeof real>) => {
    const image = real(...args);
    const extract = image.extract.bind(image);
    image.extract = (region) => {
      if (region.top % 750 === 0) {
        if (region.top === cutting.failAt) throw new Error("bad strip");
        cutting.cuts.push(region.top);
      }
      return extract(region);
    };
    return image;
  };
  return { default: Object.assign(wrapped, real) };
});

// #524: a photo's strips are read side by side, at most 8 photo calls in the whole app, each stopped after 5 minutes.
// Each test sends the photo through the webhook and the real reader (5 and 6 use the reader itself); Claude is scripted.

let t: TestApp;
afterEach(async () => {
  vi.useRealTimers();
  cutting.failAt = -1;
  cutting.cuts = [];
  await t?.close();
});

const CAP = 8;
/** A limit short enough to wait for in a test, and long enough for the calls around it to finish. */
const LIMIT = 600;
const STOPPED = "stopped after 0.01 minutes";
const GAP = "[unreadable strip]";
const down = new Error("overloaded");
const never = new Promise<never>(() => {});
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

type Part = number | "whole";
interface Call { photo: string; part: Part; retry: boolean; signal?: AbortSignal }

/** Claude under the real reader: answers each call by what it shows, however long that takes, and counts what runs at once. */
class Photos implements ClaudeModel {
  running = 0;
  most = 0;
  calls: Call[] = [];
  constructor(private answer: (call: Call) => PhotoAnswer | Promise<PhotoAnswer>) {}
  async create(req: ModelRequest) {
    this.running++;
    this.most = Math.max(this.most, this.running);
    try {
      const call = { ...(await photoPart(req)), signal: req.signal };
      this.calls.push(call);
      return photoResponse(await this.answer(call));
    } finally {
      this.running--;
    }
  }
  async check() {}
}

/** As the Claude client behaves when a call is cut off: nothing until then, then its own error. */
const stall = (signal?: AbortSignal) =>
  new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Request was aborted.")), { once: true }));

const WHOLE_LINES = Array.from({ length: 16 }, (_, i) => `whole line ${i + 1}`).join("\n");
const whole = (photo = "") => `TRANSCRIPTION:\n${photo}\n${WHOLE_LINES}\n\nDESCRIPTION:\nA printed page ${photo}`;
const strip = (part: Part, photo = "") => `${photo} strip ${part} top\n${photo} strip ${part} bottom`;
/** The answers for a normal page. */
const normal = ({ photo, part }: Call) => (part === "whole" ? whole(photo) : strip(part, photo));

/** Serves "strips-<n>.png" as a photo read in n strips, and anything else as a small photo. */
const fetchMedia = async (url: string) => {
  const n = Number(/strips-(\d+)/.exec(url)?.[1] ?? 0);
  return { bytes: n ? await tallPhoto(n) : await testPhoto(), contentType: "image/png" };
};

async function start(model: ClaudeModel, o: { describer?: MediaDescriber; limitMs?: number; log?: Record<string, unknown>[] } = {}) {
  const stream = { write: (line: string) => void o.log?.push(JSON.parse(line)) };
  t = await makeApp({
    fileReader: createFileReader(model, o.limitMs), describer: o.describer ?? new FakeDescriber(), fetchMedia,
    ...(o.log ? { logger: { level: "info", stream } } : {}),
  });
}
async function send(content: string, name: string, from = ME) {
  const res = await postWebhook(t, inboundEvent({ content, media_url: `https://cdn.sendblue.test/files/${name}`, from_number: from, number: from }));
  expect(res.statusCode).toBe(200);
}

/** The file saved for the text with these words: its record, its pieces by heading, and its text's timings. */
async function saved(content = "") {
  const [row] = await t.db.select({ file: files, message: messages }).from(files).innerJoin(messages, eq(messages.id, files.messageId)).where(and(isNotNull(messages.mediaUrl), eq(messages.content, content)));
  const chunks = await t.db.select().from(fileChunks).where(eq(fileChunks.fileId, row!.file.id));
  const pieces = Object.fromEntries(chunks.map((c) => [c.heading, [c.method, c.text]]));
  return { file: row!.file as File, pieces, chunks: chunks.length, timings: row!.message.timings as Record<string, number>, message: row!.message };
}
const stripsOf = (s: Awaited<ReturnType<typeof saved>>) => s.pieces["Transcription (strips)"]?.[1];

const small: ClaudeImage = { mediaType: "image/jpeg", data: "x", format: "jpeg" };
/** How many photo calls can run right now: 12 plain photos at once, held until no more of them start. */
async function freeTurns(): Promise<number> {
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const model = new Photos(async () => (await held, "DESCRIPTION:\nA mug"));
  const reads = Array.from({ length: 12 }, () => createFileReader(model).readPhoto(small));
  await sleep(50);
  const free = model.running;
  release();
  await Promise.all(reads);
  return free;
}

describe("#524: a photo's strips are read side by side", () => {
  it("1. strips that finish in reverse save exactly what strips finishing in order do", async () => {
    const answers: PhotoAnswer[] = [
      "Week one\nMonday: rowing\nTuesday: chess",
      "Monday: rowing\nTuesday: chess\nWeek two\nFriday: tea", // repeats the end of the strip above
      "(no readable text)",
      down,
      { cut: "Week four\nMonday: wal" },
      "Week five\nMonday: archery",
    ];
    async function run(neighbour: (strip: number) => number) {
      const done = answers.map(() => { let finish = () => {}; return { wait: new Promise<void>((r) => { finish = r; }), finish: () => finish() }; });
      const order: number[] = [];
      const model = new Photos(async ({ part }) => {
        if (part === "whole") return whole();
        const before = done[neighbour(part)];
        if (before) await Promise.race([before.wait, sleep(3000).then(() => { throw new Error("the strips aren't read side by side"); })]);
        order.push(part);
        setTimeout(done[part]!.finish, 5);
        return answers[part]!;
      });
      await start(model);
      await send("", "strips-6.png");
      await t.queue.idle();
      const { pieces, file } = await saved();
      return { order, pieces, note: file.note, status: file.status };
    }
    const inOrder = await run((i) => i - 1);
    await t.close();
    const reversed = await run((i) => i + 1);

    expect(inOrder.order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(reversed.order).toEqual([5, 4, 3, 2, 1, 0]);
    expect(reversed.pieces).toEqual(inOrder.pieces);
    expect([reversed.note, reversed.status]).toEqual([inOrder.note, inOrder.status]);
    expect(reversed.note).toBe("2 strip(s) could not be read");
    expect(reversed.pieces["Transcription (strips)"]).toEqual([
      "image-strips",
      `Week one\nMonday: rowing\nTuesday: chess\nWeek two\nFriday: tea\n${GAP}\nWeek four\nMonday: wal\n${GAP}\nWeek five\nMonday: archery`,
    ]);
  });

  it("2. a middle strip that fails, last of all, leaves its gap in its place and is counted", async () => {
    let done = 0;
    const model = new Photos(async (call) => {
      if (call.part === 1) {
        await until(() => done === 2);
        throw down;
      }
      if (call.part !== "whole") done++;
      return normal(call);
    });
    await start(model);
    await send("p", "strips-3.png");
    await t.queue.idle();
    const s = await saved("p");
    expect(stripsOf(s)).toBe([strip(0, "p"), GAP, strip(2, "p")].join("\n"));
    expect(s.file).toMatchObject({ status: "ready", note: "1 strip(s) could not be read" });
    expect(s.pieces["Transcription (whole image)"]![0]).toBe("image-whole");
  });

  it("3. a strip with no text is asked for again while the others run, and the answer lands in its own place", async () => {
    let asked = false;
    const model = new Photos(async (call) => {
      if (call.part === 1 && !call.retry) return { noText: true };
      if (call.part === 1) asked = true;
      else if (call.part !== "whole") await until(() => asked);
      return normal(call);
    });
    await start(model);
    await send("p", "strips-3.png");
    await t.queue.idle();
    const s = await saved("p");
    expect(stripsOf(s)).toBe([0, 1, 2].map((i) => strip(i, "p")).join("\n"));
    expect(s.file.note).toBeNull();
    expect(model.calls).toHaveLength(5);
  });

  it("4. five dense photos at once from two people: never more than 8 calls, and each photo gets its own text and count", async () => {
    const log: Record<string, unknown>[] = [];
    const photos = [["a", 3], ["b", 4], ["c", 5], ["d", 6], ["e", 7]] as const;
    const model: Photos = new Photos(async (call) => {
      // Every photo is in before any goes on to its strips.
      if (call.part === "whole") await until(() => model.calls.length >= photos.length);
      // No strip finishes until as many run as may, and then a moment later, so one too many would show.
      else await until(() => model.most >= CAP);
      await sleep(25);
      return normal(call);
    });
    await start(model, { log });
    for (const [i, [name, n]] of photos.entries()) {
      await send(name, `strips-${n}.png`, i < 3 ? ME : WESTERN);
      await until(() => model.calls.length === i + 1);
    }
    await t.queue.idle();

    expect(model.most).toBe(CAP);
    for (const [name, n] of photos) {
      const s = await saved(name);
      expect(stripsOf(s)).toBe(Array.from({ length: n }, (_, i) => strip(i, name)).join("\n"));
      expect(s.pieces["Transcription (whole image)"]![1]).toBe(`${name}\n${WHOLE_LINES}`);
      expect(s.pieces.Description![1]).toBe(`A printed page ${name}`);
      expect(s.file).toMatchObject({ status: "ready", note: null });
      expect(log.find((l) => l.msg === "photo.read" && l.messageId === s.message.id)).toMatchObject({ calls: n + 1, tiled: true });
    }
  });

  it("5. two readers share the one cap", async () => {
    let running = 0;
    let most = 0;
    const reader = () => createFileReader(new Photos(async (call) => {
      most = Math.max(most, ++running);
      if (call.part !== "whole") await until(() => most >= CAP);
      await sleep(25);
      running--;
      return normal(call);
    }));
    const page = await tallPhoto(7);
    const all = await Promise.all([reader(), reader()].map((r) => r.readPhoto(small, "x", page)));
    expect(all.map((r) => [r.calls, r.error, r.stripErrors])).toEqual([[8, undefined, undefined], [8, undefined, undefined]]);
    expect(most).toBe(CAP);
  });

  it("6. every turn comes back: after failed strips, a failed whole-image reading, cutting that fails and a stalled call", async () => {
    const page = await tallPhoto(4);
    const read = (answer: (call: Call) => PhotoAnswer | Promise<PhotoAnswer>) => createFileReader(new Photos(answer), LIMIT).readPhoto(small, "x", page);
    expect(await freeTurns()).toBe(CAP);
    expect(await read((c) => (c.part === "whole" ? whole() : down))).toMatchObject({ stripErrors: 4 });
    expect(await freeTurns()).toBe(CAP);
    expect(await read(() => down)).toMatchObject({ error: "overloaded" });
    expect(await freeTurns()).toBe(CAP);
    cutting.failAt = 1500;
    expect(await read(normal)).toMatchObject({ stripsStopped: "bad strip" });
    cutting.failAt = -1;
    expect(await freeTurns()).toBe(CAP);
    expect(await read((c) => (c.part === 2 ? stall(c.signal) : normal(c)))).toMatchObject({ stripErrors: 1 });
    expect(await freeTurns()).toBe(CAP);
  });

  it("7. cutting fails halfway: the whole-image reading is kept with the reason, and nothing is still running", async () => {
    cutting.failAt = 1500;
    const log: Record<string, unknown>[] = [];
    const model = new Photos(async (call) => {
      if (call.part !== "whole") await sleep(150);
      return normal(call);
    });
    await start(model, { log });
    let runningAtReply = -1;
    const reply = t.replier.reply.bind(t.replier);
    t.replier.reply = (input) => ((runningAtReply = model.running), reply(input));
    await send("p", "strips-4.png");
    await t.queue.idle();
    const s = await saved("p");
    expect(s.file).toMatchObject({ status: "ready", note: "reading in strips failed: bad strip" });
    expect(s.pieces).toEqual({ Transcription: ["image-whole", `p\n${WHOLE_LINES}`], Description: ["image-whole", "A printed page p"] });
    expect(log.find((l) => l.msg === "photo.read")).toMatchObject({ calls: 3 });
    expect(runningAtReply).toBe(0);
    expect(t.sendblue.sends).toHaveLength(1);
  });

  it.each([["the slowest strip", 50, 250], ["the description", 250, 50]])("8. one reply goes out, after %s", async (_, describeMs, stripMs) => {
    const sendsWhen: number[] = [];
    const described = async () => {
      await sleep(describeMs);
      sendsWhen.push(t.replier.received.length + t.sendblue.sends.length);
      return "A printed page";
    };
    const model = new Photos(async (call) => {
      if (call.part === 1) {
        await sleep(stripMs);
        sendsWhen.push(t.replier.received.length + t.sendblue.sends.length);
      }
      return normal(call);
    });
    await start(model, { describer: { describe: described, describeDocument: described } });
    await send("", "strips-3.png");
    await t.queue.idle();
    expect(sendsWhen).toEqual([0, 0]);
    expect(t.replier.received).toHaveLength(1);
    expect(t.sendblue.sends).toHaveLength(1);
    expect((await saved()).message.description).toBe("A printed page");
  });

  it("9. the description fails: the reading is still saved, and its reason comes first on the record", async () => {
    const describer = new FakeDescriber();
    describer.fail = true;
    await start(new Photos((call) => (call.part === 1 ? down : normal(call))), { describer });
    await send("", "strips-3.png");
    await t.queue.idle();
    const s = await saved();
    expect(s.file).toMatchObject({ status: "ready", note: "no description: describer down; 1 strip(s) could not be read" });
    expect(s.chunks).toBe(3);
  });

  it("9. the reading fails: the description is still saved", async () => {
    await start(new Photos(() => down));
    await send("", "strips-3.png");
    await t.queue.idle();
    const s = await saved();
    expect(s.file).toMatchObject({ status: "failed", summary: "A photo of a page of notes", note: "photo read failed: overloaded" });
    expect(s.message.description).toBe("A photo of a page of notes");
    expect(t.sendblue.sends).toHaveLength(1);
  });

  it("9. a slow description doesn't hold up the reading", async () => {
    const model = new Photos(normal);
    // It only comes back once every strip has been read.
    const describe = async () => (await until(() => model.calls.length === 4 && model.running === 0), "A printed page");
    await start(model, { describer: { describe, describeDocument: describe } });
    await send("", "strips-3.png");
    await t.queue.idle();
    expect((await saved()).file).toMatchObject({ status: "ready", summary: "A printed page", note: null });
  });

  it.each([["read", normal, "ready"], ["that fails", () => down, "failed"]] as const)("10. how long the reading took is saved with the text: a photo %s", async (_, answer, status) => {
    await start(new Photos(async (call) => (call.part === "whole" && (await sleep(200)), answer(call))));
    await send("", "strips-3.png");
    await t.queue.idle();
    const s = await saved();
    expect(s.file.status).toBe(status);
    expect(s.timings.photo_read_ms).toBeGreaterThanOrEqual(195);
    expect(s.timings.photo_read_ms).toBeLessThan(5000);
  });

  it("11. a small photo sent during a 14-strip one doesn't wait for all its strips, and strips are cut only as they can be sent, plus one", async () => {
    const held: (() => void)[] = [];
    const model = new Photos(async (call) => {
      if (call.photo === "small") return "DESCRIPTION:\nA mug";
      if (call.part !== "whole") await new Promise<void>((r) => held.push(r));
      return normal(call);
    });
    await start(model);
    await send("tall", "strips-14.png");
    await until(() => held.length === CAP);
    await sleep(100);
    expect(cutting.cuts).toHaveLength(CAP + 1);

    await send("small", "mug.png", WESTERN);
    await sleep(200);
    expect(model.calls.some((c) => c.photo === "small")).toBe(false);
    // The tall photo's waiting strip was first in line; the small photo is next.
    held.shift()!();
    held.shift()!();
    await until(() => model.calls.some((c) => c.photo === "small"));
    expect(model.calls.filter((c) => c.photo === "tall" && c.part !== "whole").length).toBeLessThanOrEqual(CAP + 2);

    const release = setInterval(() => held.shift()?.(), 2);
    await t.queue.idle();
    clearInterval(release);
    expect(stripsOf(await saved("tall"))).toBe(Array.from({ length: 14 }, (_, i) => strip(i, "tall")).join("\n"));
    expect((await saved("small")).file.status).toBe("ready");
  });

  it('12. every strip comes back as exactly "[unreadable strip]": the same result as before', async () => {
    await start(new Photos((call) => (call.part === "whole" ? whole() : GAP)));
    await send("", "strips-3.png");
    await t.queue.idle();
    const s = await saved();
    expect(s.file).toMatchObject({ status: "ready", note: null });
    expect(s.pieces["Transcription (strips)"]).toEqual(["image-strips", GAP]);
    expect(s.pieces["Transcription (whole image)"]![0]).toBe("image-whole-backup");
  });
});

describe("#524: a photo call or a description is stopped after 5 minutes", () => {
  it("13. a stalled strip: a gap in its place, the rest saved, one reply, and all 8 turns free", async () => {
    const model = new Photos((call) => (call.part === 1 ? stall(call.signal) : normal(call)));
    await start(model, { limitMs: LIMIT });
    await send("p", "strips-4.png");
    await t.queue.idle();
    const s = await saved("p");
    expect(s.file).toMatchObject({ status: "ready", note: `1 strip(s) could not be read (1 ${STOPPED})` });
    expect(stripsOf(s)).toBe([strip(0, "p"), GAP, strip(2, "p"), strip(3, "p")].join("\n"));
    expect(s.pieces["Transcription (whole image)"]).toEqual(["image-whole", `p\n${WHOLE_LINES}`]);
    expect(t.sendblue.sends).toHaveLength(1);
    expect(model.calls.find((c) => c.part === 1)!.signal!.aborted).toBe(true);
    expect(model.calls.filter((c) => c.part === 1)).toHaveLength(1); // never retried
    expect(model.running).toBe(0);
    expect(await freeTurns()).toBe(CAP);
  });

  it("13. a stopped strip is told apart from one that failed for another reason", async () => {
    await start(new Photos((call) => (call.part === 1 ? stall(call.signal) : call.part === 2 ? down : normal(call))), { limitMs: LIMIT });
    await send("", "strips-4.png");
    await t.queue.idle();
    expect((await saved()).file.note).toBe(`2 strip(s) could not be read (1 ${STOPPED})`);
  });

  it("14. a stalled whole-image reading: failed with a readable reason, and the reply still goes out with the photo", async () => {
    const model = new Photos((call) => stall(call.signal));
    await start(model, { limitMs: LIMIT });
    await send("my plan", "strips-3.png");
    await t.queue.idle();
    const s = await saved("my plan");
    expect(s.file).toMatchObject({ status: "failed", summary: "A photo of a page of notes", note: `photo read failed: ${STOPPED}` });
    expect(s.chunks).toBe(0);
    expect(model.calls).toHaveLength(1);
    expect(t.replier.received).toHaveLength(1);
    expect(t.replier.received[0]!.find((x) => x.image)?.text).toBe("[Sent a photo]\nmy plan");
    expect(t.sendblue.sends).toHaveLength(1);
    expect(await freeTurns()).toBe(CAP);
  });

  /** The real describer, on a Claude that never finishes. */
  function stalledDescriber() {
    const signals: (AbortSignal | undefined)[] = [];
    const model: ClaudeModel = { create: (req) => (signals.push(req.signal), stall(req.signal)), async check() {} };
    return { describer: createMediaDescriber(model, LIMIT), signals };
  }

  it("15. a stalled description of a photo: the reply goes out, and the reading is saved", async () => {
    const { describer, signals } = stalledDescriber();
    await start(new Photos(normal), { describer });
    await send("p", "strips-3.png");
    await t.queue.idle();
    const s = await saved("p");
    expect(s.file).toMatchObject({ status: "ready", note: `no description: ${STOPPED}` });
    expect(stripsOf(s)).toBe([0, 1, 2].map((i) => strip(i, "p")).join("\n"));
    expect(s.message.description).toBeNull();
    expect(signals.map((x) => x?.aborted)).toEqual([true]);
    expect(t.sendblue.sends).toHaveLength(1);
  });

  it("15. a stalled description of a document: the same", async () => {
    const { describer, signals } = stalledDescriber();
    const bytes = await makeDocx("The lighthouse keeper woke before dawn.");
    t = await makeApp({ describer, fetchMedia: async () => ({ bytes, contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }) });
    await send("", "essay.docx");
    await t.queue.idle();
    const s = await saved();
    expect(s.file).toMatchObject({ kind: "document", status: "ready", note: `no description: ${STOPPED}` });
    expect(s.chunks).toBe(1);
    expect(signals.map((x) => x?.aborted)).toEqual([true]);
    expect(t.sendblue.sends).toHaveLength(1);
  });

  it("16. a call that waits longer than the limit for its turn, then runs normally, is not stopped", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    const busy = new Photos(async () => (await held, "DESCRIPTION:\nA mug"));
    const others = Array.from({ length: CAP }, () => createFileReader(busy).readPhoto(small));
    await until(() => busy.running === CAP);

    const model = new Photos(normal);
    await start(model, { limitMs: LIMIT });
    await send("p", "strips-3.png");
    await sleep(LIMIT * 2);
    expect(model.calls).toHaveLength(0);
    release();
    await Promise.all(others);
    await t.queue.idle();
    const s = await saved("p");
    expect(s.file).toMatchObject({ status: "ready", note: null });
    expect(stripsOf(s)).toBe([0, 1, 2].map((i) => strip(i, "p")).join("\n"));
    // The wait for a turn is part of what the person waited for.
    expect(s.timings.photo_read_ms).toBeGreaterThanOrEqual(LIMIT);
  });

  it.each<[string, PhotoAnswer]>([["with text", "too late"], ["with no text", { noText: true }], ["as an error", down]])("17. an answer that arrives after the stop, %s, changes nothing", async (_, late) => {
    let arrive = () => {};
    const arrived = new Promise<void>((r) => { arrive = r; });
    const log: Record<string, unknown>[] = [];
    // This Claude doesn't hear the stop.
    const model = new Photos(async (call) => (call.part === 1 ? (await arrived, late) : normal(call)));
    await start(model, { limitMs: LIMIT, log });
    await send("p", "strips-3.png");
    await t.queue.idle();
    const before = await saved("p");
    expect(before.file.note).toBe(`1 strip(s) could not be read (1 ${STOPPED})`);
    expect(log.find((l) => l.msg === "photo.read")).toMatchObject({ calls: 4 });

    arrive();
    await until(() => model.running === 0);
    await sleep(50);
    expect(await saved("p")).toEqual(before);
    expect(model.calls).toHaveLength(4); // no second try either
    expect(t.sendblue.sends).toHaveLength(1);
    expect(await freeTurns()).toBe(CAP); // given back once, not twice
  });

  it("18. the limit is 5 minutes in total, the second try for an answer with no text included, and no timer is left behind", async () => {
    vi.useFakeTimers();
    const asked: boolean[] = [];
    const model = new Photos(async (call) => {
      asked.push(call.retry);
      if (call.retry) return never;
      await sleep(3 * 60_000);
      return { noText: true };
    });
    let result: unknown;
    void createFileReader(model).readPhoto(small).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(asked).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toMatchObject({ error: "stopped after 5 minutes", calls: 2 });
    expect(vi.getTimerCount()).toBe(0);

    // One that answers in time leaves none either, nor does a description; a stalled description has the same limit.
    await createFileReader(new Photos(() => "DESCRIPTION:\nA mug")).readPhoto(small);
    await createMediaDescriber({ create: async () => photoResponse("A mug"), async check() {} }).describe(small);
    expect(vi.getTimerCount()).toBe(0);
    let why = "";
    createMediaDescriber({ create: () => never, async check() {} }).describe(small).catch((err: Error) => { why = err.message; });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(why).toBe("");
    await vi.advanceTimersByTimeAsync(1);
    expect(why).toBe("stopped after 5 minutes");
  });

  it("19. the stop ends the real client's call partway through an answer, and it isn't made again", async () => {
    let requests = 0;
    let closed = 0;
    // A Claude that starts answering and then goes quiet.
    const server = createServer((req, res) => {
      requests++;
      res.on("close", () => closed++);
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      const message = { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message })}\n\n`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const client = new Anthropic({ apiKey: "test", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, maxRetries: 1 });
      const model = createClaudeModel({ apiKey: "test", model: "x", maxTokens: 10, client });
      expect(await createFileReader(model, LIMIT).readPhoto(small)).toMatchObject({ error: STOPPED, calls: 1 });
      await expect(createMediaDescriber(model, LIMIT).describe(small)).rejects.toThrow(STOPPED);
      await until(() => closed === 2);
      await sleep(1200); // longer than the client's wait before a retry
      expect(requests).toBe(2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
