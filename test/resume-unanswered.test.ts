/**
 * #381: a reply in flight when the app restarts (a deploy or a crash) is picked up by the new app, once.
 *
 * Each test plays the real timeline through the webhook and pipeline: the text is stored and answered 200, the
 * coach is still writing, the old app goes away (its reply is never released, as when the container is killed),
 * and a new app starts on the same database and runs its once-a-minute pick-up.
 */
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { ReplyInput } from "../src/claude/replier.js";
import { insertInboundOnce } from "../src/db/messages.js";
import { consoleMessages, messages } from "../src/db/schema.js";
import type { PipelineDeps } from "../src/pipeline/inbound.js";
import { DEV, FakeClaudeModel, FakeMedia, FakeReplier, FakeSendblue, FakeTranscriber, ME, SECRET, WESTERN, fakeFetchMedia, inboundEvent, makeApp, postWebhook, type TestApp } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MINUTES = 60_000;
const later = (ms: number) => () => new Date(Date.now() + ms);

/** The app after a restart: the same database, its own fakes (`makeApp` would empty the shared test database). */
async function restarted(old: TestApp, overrides: Partial<PipelineDeps> & { after?: number } = {}) {
  const { after = 3 * MINUTES, ...pipeline } = overrides;
  const sendblue = new FakeSendblue();
  const replier = new FakeReplier();
  const transcriber = new FakeTranscriber();
  const built = await buildApp({
    pipeline: {
      db: old.db,
      allowedNumbers: [ME, DEV, WESTERN],
      devNumbers: [DEV],
      typingIndicator: true,
      sendblue,
      replier,
      media: new FakeMedia(),
      transcriber,
      fetchMedia: fakeFetchMedia,
      retryDelaysMs: [0, 0],
      now: later(after),
      ...pipeline,
    },
    webhookSecret: SECRET,
    checker: new FakeClaudeModel("SAFE"),
    missingSettings: () => [],
  });
  return { ...built, db: old.db, sendblue, replier, transcriber, media: new FakeMedia(), close: () => built.app.close() } as TestApp;
}

/** A text arrives and the old app is cut off mid-reply. Returns the old app, its reply never released. */
async function cutOffMidReply(content = "Could you show me that version before I commit?", event: Record<string, unknown> = {}) {
  const old = await makeApp();
  old.replier.pause();
  const res = await postWebhook(old, inboundEvent({ content, ...event }));
  expect(res.statusCode).toBe(200);
  await untilAsked(old.replier, 1);
  await old.app.close();
  return old;
}

async function untilAsked(replier: FakeReplier, times: number) {
  for (let i = 0; i < 200 && replier.received.length < times; i++) await sleep(5);
  expect(replier.received.length).toBe(times);
}

const inbounds = (t: TestApp) => t.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "inbound"))).orderBy(messages.createdAt);
const failures = (t: TestApp) => t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "failure"));

describe("#381: a reply lost to a restart is picked up", () => {
  it("answers the text once, without them texting again", async () => {
    const old = await cutOffMidReply();
    const fresh = await restarted(old);

    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(1);
    expect(old.sendblue.sends).toHaveLength(0);
    expect(fresh.replier.received).toHaveLength(1);
    expect((await inbounds(fresh))[0]!.status).toBe("REPLIED");

    // The next minute's sweep finds nothing left.
    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();
    expect(fresh.sendblue.sends).toHaveLength(1);
    await fresh.close();
  });

  it("sends nothing more when the reply went out before the restart", async () => {
    const old = await makeApp();
    await postWebhook(old, inboundEvent({ content: "Quick one" }));
    await old.queue.idle();
    expect(old.sendblue.sends).toHaveLength(1);
    await old.app.close();

    const fresh = await restarted(old);
    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();
    expect(fresh.sendblue.sends).toHaveLength(0);
    await fresh.close();
  });

  it("lets a reply that finishes inside the shutdown wait go out from the old app, once", async () => {
    const old = await makeApp();
    const writing = old.replier.pause();
    await postWebhook(old, inboundEvent({ content: "Quick one" }));
    await writing.reached;

    // What `shutdown` in src/index.ts does: close the server, then wait (capped) for replies in flight.
    await old.app.close();
    const drained = Promise.race([old.queue.idle().then(() => "drained"), sleep(2000).then(() => "cut off")]);
    writing.release();
    expect(await drained).toBe("drained");
    expect(old.sendblue.sends).toHaveLength(1);

    const fresh = await restarted(old);
    expect(await fresh.resume()).toBe(0);
    expect(fresh.sendblue.sends).toHaveLength(0);
    await fresh.close();
  });

  it("tells the new reply what the interrupted one had already done", async () => {
    const old = await makeApp();
    // The coach sets a reminder, then the app goes away before it writes the reply.
    const reply = old.replier.reply.bind(old.replier);
    old.replier.reply = async (input: ReplyInput) => {
      input.onAction?.("schedule_reminder: reminder set for 7 pm");
      return reply(input);
    };
    old.replier.pause();
    await postWebhook(old, inboundEvent({ content: "remind me at 7 to stretch" }));
    await untilAsked(old.replier, 1);
    for (let i = 0; i < 200 && !(await inbounds(old))[0]!.timings.draft_actions; i++) await sleep(5);
    await old.app.close();

    const fresh = await restarted(old);
    await fresh.resume();
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(1);
    expect(fresh.replier.inputs[0]!.dropped?.actions).toEqual(["schedule_reminder: reminder set for 7 pm"]);
    await fresh.close();
  });

  it("answers two unanswered texts with one reply", async () => {
    const old = await makeApp();
    old.replier.pause();
    await postWebhook(old, inboundEvent({ content: "first thing" }));
    await untilAsked(old.replier, 1);
    // The second lands while the first reply is still being written, and waits on it.
    await postWebhook(old, inboundEvent({ content: "and a second thing" }));
    await sleep(50);
    await old.app.close();

    // One pick-up for the person: the first text's reply takes the second with it.
    const fresh = await restarted(old);
    expect(await fresh.resume()).toBe(1);
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(1);
    const heard = JSON.stringify(fresh.replier.received.at(-1));
    expect(heard).toContain("first thing");
    expect(heard).toContain("and a second thing");
    expect((await inbounds(fresh)).map((m) => m.status)).toEqual(["REPLIED", "REPLIED"]);
    await fresh.close();
  });

  it("answers once when they text again before the pick-up: the new text's reply takes the lost one with it", async () => {
    const old = await makeApp();
    // The coach sets a reminder, then the app goes away before it writes the reply.
    const reply = old.replier.reply.bind(old.replier);
    old.replier.reply = async (input: ReplyInput) => {
      input.onAction?.("schedule_reminder: reminder set for 7 pm");
      return reply(input);
    };
    old.replier.pause();
    await postWebhook(old, inboundEvent({ content: "remind me at 7 to stretch" }));
    await untilAsked(old.replier, 1);
    for (let i = 0; i < 200 && !(await inbounds(old))[0]!.timings.draft_actions; i++) await sleep(5);
    await old.app.close();

    // A minute later, inside the two-minute wait, they text again.
    const clock = { after: 1 * MINUTES };
    const fresh = await restarted(old, { now: () => new Date(Date.now() + clock.after) });
    await postWebhook(fresh, inboundEvent({ content: "hello? did you get that" }));
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(1);
    expect(fresh.replier.inputs).toHaveLength(1);
    expect(fresh.replier.inputs[0]!.dropped?.actions).toEqual(["schedule_reminder: reminder set for 7 pm"]);
    const heard = JSON.stringify(fresh.replier.received.at(-1));
    expect(heard).toContain("remind me at 7 to stretch");
    expect(heard).toContain("hello? did you get that");
    expect((await inbounds(fresh)).map((m) => m.status)).toEqual(["REPLIED", "REPLIED"]);

    // The sweep, once the lost text is old enough, has nothing to do.
    clock.after = 4 * MINUTES;
    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();
    expect(fresh.sendblue.sends).toHaveLength(1);
    await fresh.close();
  });

  it("sends nothing for a lost text when a later text of theirs was already answered", async () => {
    // Lost twice: the pick-up's own reply was cut off too, so this text is never tried a third time.
    const old = await cutOffMidReply();
    const second = await restarted(old);
    second.replier.pause();
    await second.resume();
    await untilAsked(second.replier, 1);
    await second.app.close();

    // They text again; the reply has the lost text in view.
    const third = await restarted(old, { after: 6 * MINUTES });
    await postWebhook(third, inboundEvent({ content: "anyone there?" }));
    await third.queue.idle();
    expect(third.sendblue.sends).toHaveLength(1);

    expect(await third.resume()).toBe(0);
    await third.queue.idle();
    expect(third.sendblue.sends).toHaveLength(1);
    expect(await failures(third)).toHaveLength(0);
    expect((await inbounds(third)).map((m) => m.status)).toEqual(["REPLIED", "REPLIED"]);
    await third.close();
  });

  it("picks a text up once when two sweeps overlap", async () => {
    const old = await cutOffMidReply();
    const fresh = await restarted(old);

    const picked = await Promise.all([fresh.resume(), fresh.resume()]);
    await fresh.queue.idle();

    expect(picked[0]! + picked[1]!).toBe(1);
    expect(fresh.sendblue.sends).toHaveLength(1);
    expect(fresh.replier.received).toHaveLength(1);
    expect(await failures(fresh)).toHaveLength(0);
    await fresh.close();
  });

  it("leaves a \"stop\" that was handled before the restart alone", async () => {
    const old = await makeApp();
    await postWebhook(old, inboundEvent({ content: "stop" }));
    await old.queue.idle();
    expect(old.sendblue.sends).toHaveLength(1); // the confirmation
    await old.app.close();

    const fresh = await restarted(old);
    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();
    expect(fresh.sendblue.sends).toHaveLength(0);
    expect(fresh.replier.received).toHaveLength(0);
    await fresh.close();
  });

  it("picks up a voice note with its words", async () => {
    const old = await cutOffMidReply("", { media_url: "https://cdn.sendblue.test/voice/note.caf" });
    const fresh = await restarted(old);

    await fresh.resume();
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(1);
    expect(JSON.stringify(fresh.replier.received.at(-1))).toContain("I went for a run this morning");
    await fresh.close();
  });

  it("stays quiet when they said stop after the text", async () => {
    const old = await cutOffMidReply();
    const fresh = await restarted(old);
    await postWebhook(fresh, inboundEvent({ content: "stop" }));
    await fresh.queue.idle();
    const confirmations = fresh.sendblue.sends.length; // the stop confirmation only

    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(confirmations);
    expect(fresh.replier.received).toHaveLength(0);
    expect((await inbounds(fresh))[0]!.status).toBe("REPLY_DROPPED");
    await fresh.close();
  });

  it("stays quiet for a number that isn't allowed, or that the other app owns now", async () => {
    const old = await cutOffMidReply();
    const notAllowed = await restarted(old, { allowedNumbers: [DEV] });
    await notAllowed.resume();
    await notAllowed.queue.idle();
    expect(notAllowed.sendblue.sends).toHaveLength(0);
    expect((await inbounds(notAllowed))[0]!.status).toBe("RECEIVED_NOT_ALLOWED");
    await notAllowed.close();

    const older = await cutOffMidReply("another one");
    // Staging answers only dev numbers that chose it; ME is neither.
    const otherApp = await restarted(older, { appEnv: "staging" });
    await otherApp.resume();
    await otherApp.queue.idle();
    expect(otherApp.sendblue.sends).toHaveLength(0);
    expect((await inbounds(otherApp))[0]!.status).toBe("RECEIVED_OTHER_APP");
    await otherApp.close();
  });

  it("alerts the founders, and sends nothing, for a text left more than a day", async () => {
    const old = await cutOffMidReply();
    const fresh = await restarted(old, { after: 25 * 60 * MINUTES });

    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(0);
    expect(await failures(fresh)).toHaveLength(1);
    expect((await inbounds(fresh))[0]!.status).toBe("REPLY_DROPPED");
    // Said once: the next sweep has nothing to do.
    await fresh.resume();
    expect(await failures(fresh)).toHaveLength(1);
    await fresh.close();
  });

  it("never picks up texts from before this shipped", async () => {
    const old = await makeApp();
    // A text stored the old way: no mark from the webhook, and never finished.
    await insertInboundOnce(old.db, {
      contactNumber: ME,
      content: "from last week",
      sendblueHandle: "old-handle",
      status: "RECEIVED",
      timings: { webhook_received_at: new Date(Date.now() - 10 * MINUTES).toISOString() },
    });

    expect(await old.resume()).toBe(0);
    await old.queue.idle();
    expect(old.sendblue.sends).toHaveLength(0);
    await old.close();
  });

  it("waits two minutes, so the old app still finishing can't be answered twice", async () => {
    const old = await cutOffMidReply();
    const fresh = await restarted(old, { after: 1 * MINUTES });

    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();
    expect(fresh.sendblue.sends).toHaveLength(0);
    await fresh.close();
  });

  it("leaves alone a text this app is still answering, however long it takes", async () => {
    const t = await makeApp({ now: later(3 * MINUTES) });
    const writing = t.replier.pause();
    await postWebhook(t, inboundEvent({ content: "a slow one" }));
    await writing.reached;

    expect(await t.resume()).toBe(0);
    writing.release();
    await t.queue.idle();

    expect(t.sendblue.sends).toHaveLength(1);
    expect(t.replier.received).toHaveLength(1);
    await t.close();
  });

  it("tries a text once: a second restart mid-reply alerts the founders instead", async () => {
    const old = await cutOffMidReply();
    const second = await restarted(old);
    second.replier.pause();
    await second.resume();
    await untilAsked(second.replier, 1);
    await second.app.close(); // cut off again, mid-reply

    const third = await restarted(old);
    expect(await third.resume()).toBe(0);
    await third.queue.idle();

    expect(third.sendblue.sends).toHaveLength(0);
    expect(third.replier.received).toHaveLength(0);
    expect(await failures(third)).toHaveLength(1);
    expect((await inbounds(third))[0]!.status).toBe("REPLIED_WITH_ERRORS");
    await third.close();
  });

  it("doesn't send again when the app stopped in the middle of sending", async () => {
    const old = await makeApp();
    // Sendblue takes the reply, and the app is gone before it can record that.
    let sending!: () => void;
    const reachedSend = new Promise<void>((resolve) => (sending = resolve));
    old.sendblue.sendMessage = () => {
      sending();
      return new Promise(() => {});
    };
    await postWebhook(old, inboundEvent({ content: "almost there" }));
    await reachedSend;
    await old.app.close();

    const fresh = await restarted(old);
    expect(await fresh.resume()).toBe(0);
    await fresh.queue.idle();

    expect(fresh.sendblue.sends).toHaveLength(0);
    expect(fresh.replier.received).toHaveLength(0);
    expect(await failures(fresh)).toHaveLength(0);
    expect((await inbounds(fresh))[0]!.status).toBe("REPLIED_WITH_ERRORS");
    // Settled: never looked at again.
    expect(await fresh.resume()).toBe(0);
    await fresh.close();
  });
});
