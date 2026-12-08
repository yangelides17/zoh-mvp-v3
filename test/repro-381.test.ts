/**
 * #381 reproduction (not a fix): a deploy that lands while a reply is being written loses the reply.
 *
 * It plays the Dec 7 staging timeline with the real webhook and pipeline:
 * the text is stored and answered 200, the coach is still writing, the old app shuts down the way
 * `src/index.ts` does (close the server, wait a capped time for in-flight replies, exit), and a new app
 * starts on the same database. These tests PASS today, and each passing assertion is the bug.
 */
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { messages } from "../src/db/schema.js";
import { buildApp } from "../src/app.js";
import { DEV, FakeMedia, FakeReplier, FakeSendblue, FakeTranscriber, ME, SECRET, WESTERN, fakeFetchMedia, inboundEvent, makeApp, postWebhook } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The same steps as `shutdown` in `src/index.ts`, with the 20 s cap shortened. Returns whether the reply finished in time. */
async function shutDownLikeIndex(t: Awaited<ReturnType<typeof makeApp>>, capMs: number): Promise<"drained" | "cut off"> {
  await t.app.close();
  return Promise.race([t.queue.idle().then(() => "drained" as const), sleep(capMs).then(() => "cut off" as const)]);
}

describe("#381 reproduction: a reply in flight at a deploy", () => {
  it("is lost when the reply takes longer than the shutdown wait, and the new app never picks the text up", async () => {
    // The old container: a text arrives and the coach starts writing.
    const old = await makeApp();
    const writing = old.replier.pause();
    const res = await postWebhook(old, inboundEvent({ content: "Could you show me that version before I commit?" }));
    expect(res.statusCode).toBe(200); // Sendblue was told "got it", so it will never send this text again
    await writing.reached; // the coach is mid-reply

    // The deploy: SIGTERM, and the reply is still being written when the wait runs out.
    expect(await shutDownLikeIndex(old, 50)).toBe("cut off");
    // (the process exits here; `writing` is never released, as when the container is killed)

    // The new container starts on the same database and runs for a while.
    // (built directly, with its own fakes: `makeApp` would empty the shared test database)
    const fresh = { sendblue: new FakeSendblue(), replier: new FakeReplier() };
    const built = await buildApp({
      pipeline: {
        db: old.db,
        allowedNumbers: [ME, DEV, WESTERN],
        devNumbers: [DEV],
        typingIndicator: true,
        sendblue: fresh.sendblue,
        replier: fresh.replier,
        media: new FakeMedia(),
        transcriber: new FakeTranscriber(),
        fetchMedia: fakeFetchMedia,
        retryDelaysMs: [0, 0],
      },
      webhookSecret: SECRET,
      missingSettings: () => [],
    });
    await sleep(100);
    await built.queue.idle();

    // The text is in the database...
    const inbound = await old.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "inbound")));
    expect(inbound).toHaveLength(1);
    // ...and nobody ever answers it: not the old app, not the new one.
    expect(old.sendblue.sends).toHaveLength(0);
    expect(fresh.sendblue.sends).toHaveLength(0);
    expect(fresh.replier.received).toHaveLength(0); // the new app never even tried
    const outbound = await old.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "outbound")));
    expect(outbound).toHaveLength(0);

    await built.app.close();
  });

  it("survives when the reply finishes inside the shutdown wait (why most deploys lose nothing)", async () => {
    const old = await makeApp();
    const writing = old.replier.pause();
    await postWebhook(old, inboundEvent({ content: "Quick one" }));
    await writing.reached;

    const down = shutDownLikeIndex(old, 2000);
    writing.release(); // the coach finishes while the app is draining
    expect(await down).toBe("drained");
    expect(old.sendblue.sends).toHaveLength(1);
  });
});
