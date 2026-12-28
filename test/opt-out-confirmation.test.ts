/**
 * #505: when ZOH opts someone out itself, its confirmation stays in the conversation it reads, and still doesn't count as
 * asking whether they want to restart. The numbers are the plan's. Made-up text only, through the webhook and the real
 * coach with a scripted model.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makePdf } from "../eval/media.js";
import { createCoach } from "../src/coach/coach.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { messages, testers } from "../src/db/schema.js";
import { MIN_HISTORY_TEXTS } from "../src/memory/context.js";
import { STATUS_TEXTS } from "../src/pipeline/inbound.js";
import { SendblueError } from "../src/sendblue/client.js";
import { addDays, serviceDate } from "../src/time.js";
import { FakeClaudeModel, inboundEvent, makeApp, makeDb, ME, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";

const LEAVE = "please leave me alone";
/** Typed out in full on purpose: taking the START sentence out of either must fail here. */
const ZOH_CONFIRMATION = "You're unsubscribed. If that's not what you meant, text START to come back.";
const WORD_CONFIRMATION = `You're unsubscribed because you texted "Cancel", which is an opt-out word. If you meant something else, text START to come back.`;
const NOT_ASKED = "Not asked yet if they want to restart.";
const ASKED = "You've asked if they want to restart.";
const OPTS_OUT = { tools: [{ name: "opt_out", input: {} }] };

const PASSWORD = "open sesame";
const COOKIE_SECRET = "console-test-secret";

let t: TestApp;
let model: FakeClaudeModel;

async function start(options: Parameters<typeof makeApp>[0] = {}): Promise<void> {
  await t?.close();
  const { db } = await makeDb();
  model = new FakeClaudeModel("Got it.");
  t = await makeApp({
    replier: createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }),
    console: { password: PASSWORD, sessionSecret: COOKIE_SECRET, names: ["Yanni"] },
    ...options,
  });
}

beforeEach(async () => {
  await start();
  await onTextOnboarding(t.db, ME);
});
afterEach(async () => {
  await t.close();
});

async function texts(content: string, more: Record<string, unknown> = {}): Promise<void> {
  expect((await postWebhook(t, inboundEvent({ content, ...more }))).statusCode).toBe(200);
  await t.queue.idle();
}
/** They ask in their own words, and ZOH opts them out. */
async function zohOptsOut(): Promise<void> {
  model.script(OPTS_OUT);
  await texts(LEAVE);
}
const sends = () => t.sendblue.sends.map((s) => s.content);
const person = async () => (await t.db.select().from(testers).where(eq(testers.phone, ME)))[0]!;
const outbound = () => t.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "outbound"))).orderBy(asc(messages.createdAt));
/** The conversation Claude was given in its latest call: who said what, in order (app notes aside). */
const conversation = () =>
  model.requests
    .at(-1)!
    .messages.filter((m) => m.role !== "system")
    .map((m) => [m.role, typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : `(${b.type})`)).join("\n")]);

const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(new Date(), "Yanni"), COOKIE_SECRET))}`;
async function page(path: string): Promise<string> {
  const res = await t.app.inject({ method: "GET", url: `/console/testers/${(await person()).id}${path}`, headers: { cookie: cookie() } });
  expect(res.statusCode).toBe(200);
  return res.body;
}

describe("ZOH's own opt-out, when they come back", () => {
  it("1: ZOH reads their message, its confirmation, then START", async () => {
    await zohOptsOut();
    await texts("START");
    expect(conversation()).toEqual([["user", LEAVE], ["assistant", ZOH_CONFIRMATION], ["user", "START"]]);
    expect(sends()).toEqual([ZOH_CONFIRMATION, "Got it."]);
  });

  it("2: the confirmation isn't the restart question; ZOH's next reply is", async () => {
    await zohOptsOut();
    model.script("Good to hear from you! Want to pick things back up?");
    await texts("START");
    expect(model.stateOf()).toContain(NOT_ASKED);
    await texts("hmm");
    expect(model.stateOf()).toContain(ASKED);
  });

  it("3: when it was their very first exchange (a new number waiting for its call), START isn't their first text", async () => {
    await start();
    await zohOptsOut();
    expect((await person()).phase).toBe("call");
    expect(model.stateOf()).toContain("First text from this tester: yes");
    await texts("START");
    expect(model.stateOf()).toContain("First text from this tester: no");
  });

  it.each([
    { n: 4, how: "not known", error: new SendblueError("Sendblue send failed (HTTP 500)", 500, undefined, "unknown"), status: "SEND_UNKNOWN", line: "[It's not known whether this text reached them.]" },
    { n: 5, how: "refused", error: new SendblueError("Sendblue send failed (HTTP 400, OPTED_OUT)", 400, "OPTED_OUT", "refused"), status: "SEND_FAILED", line: "[This text failed to send. They never received it.]" },
  ])("$n: a confirmation whose outcome is $how is in the conversation with its line, and isn't the restart question", async ({ error, status, line }) => {
    t.sendblue.failSend = true;
    t.sendblue.failError = error;
    await zohOptsOut();
    t.sendblue.failSend = false;
    expect((await outbound()).map((m) => m.status)).toEqual([status]);
    await texts("START");
    expect(conversation()).toEqual([["user", LEAVE], ["assistant", `${line}\n"${ZOH_CONFIRMATION}"`], ["user", "START"]]);
    expect(model.stateOf()).toContain(NOT_ASKED);
  });

  it("6: an opt-out by word stays hidden on both sides, and isn't the restart question", async () => {
    await texts("Cancel");
    await texts("START");
    expect(conversation()).toEqual([["user", "START"]]);
    expect(model.stateOf()).toContain(NOT_ASKED);
  });

  it("7: an active tester with a long recent history: both sides are in the conversation", async () => {
    const who = await person();
    const now = new Date();
    const contextStartedAt = new Date(now.getTime() - 86_400_000);
    // Memory written through two days ago, so everything since is read word for word.
    await t.db.update(testers).set({ phase: "active", contextStartedAt, memoryThrough: addDays(serviceDate(now, who), -2) }).where(eq(testers.id, who.id));
    await t.db.insert(messages).values(
      Array.from({ length: MIN_HISTORY_TEXTS + 6 }, (_, i) => ({
        direction: i % 2 ? ("outbound" as const) : ("inbound" as const), contactNumber: ME, content: `earlier ${i}`, createdAt: new Date(now.getTime() - (60 - i) * 60_000),
      })),
    );
    await zohOptsOut();
    await texts("START");
    expect(conversation()[0]).toEqual(["user", "earlier 0"]);
    expect(conversation().slice(-3)).toEqual([["user", LEAVE], ["assistant", ZOH_CONFIRMATION], ["user", "START"]]);
  });
});

describe("the confirmations, word for word", () => {
  it("8: an opt-out by word names the word and how to come back", async () => {
    await texts("Cancel");
    expect(sends()).toEqual([WORD_CONFIRMATION]);
  });

  it("9: ZOH's own says how to come back", async () => {
    await zohOptsOut();
    expect(sends()).toEqual([ZOH_CONFIRMATION]);
  });
});

describe("in the console", () => {
  it("10, 12: ZOH's own opt-out is a text that opens, and its panel shows the opt-out tool", async () => {
    await zohOptsOut();
    const [row] = await outbound();
    expect(await page("?tab=texts")).toContain(`<div class="msg me" data-id="${row!.id}">`);
    const panel = await page(`/turn/${row!.id}`);
    expect(panel).toContain("Turn details");
    expect(panel).toContain("<b>opt_out</b>");
  });

  it("10: an opt-out by word is still an event line", async () => {
    await texts("Cancel");
    const [row] = await outbound();
    const tab = await page("?tab=texts");
    expect(tab).toContain(`<div class="event" data-id="${row!.id}">`);
    expect(tab).not.toContain('<div class="msg me"');
  });
});

describe("11: a status text isn't the restart question", () => {
  it("they come back with a PDF that takes a while to read", async () => {
    await start({
      holdingAfterMs: 20,
      fetchMedia: async () => {
        await new Promise((r) => setTimeout(r, 150));
        return { bytes: makePdf(["A short essay about the sea."]), contentType: "application/pdf" };
      },
    });
    await onTextOnboarding(t.db, ME);
    await zohOptsOut();
    await texts("", { media_url: "https://cdn.sendblue.test/files/essay.pdf" });
    expect(sends()).toEqual([ZOH_CONFIRMATION, STATUS_TEXTS.reading, "Got it."]);
    expect(model.stateOf()).toContain(NOT_ASKED);
  });

  it("ZOH looks something up, then opts them out in the same reply", async () => {
    model.script({ web: [{ search: "a good book", results: ["https://a.com/x"] }], ...OPTS_OUT });
    await texts("find me a book. actually, leave me alone");
    expect(sends()).toEqual([STATUS_TEXTS.search, ZOH_CONFIRMATION]);
    await texts("START");
    expect(model.stateOf()).toContain(NOT_ASKED);
  });
});
