/**
 * #465: forget confirmation through the real webhook pipeline.
 *
 * Items 1–3: inReplyTo fix, e: ref matching, close_goal cascade.
 * All tests use makeApp + postWebhook + createCoach, never hand-writing outbound rows.
 * Tool calls are recorded on the inbound message's timings by the pipeline; the outbound
 * gets inReplyTo pointing to it, so the "ZOH asked first" check can find them.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { memoryEntries, memoryPages, messages, testers } from "../src/db/schema.js";
import { entryRef, pageRef } from "../src/memory/store.js";
import type { Db } from "../src/db/client.js";
import {
  FakeClaudeModel,
  ME,
  WESTERN,
  inboundEvent,
  makeApp,
  makeDb,
  onTextOnboarding,
  postWebhook,
  seedCommitment,
  seedStep,
  type TestApp,
} from "./helpers.js";

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

async function text(content: string, extra: Record<string, unknown> = {}) {
  const res = await postWebhook(t, inboundEvent({ content, ...extra }));
  expect(res.statusCode).toBe(200);
  await t.queue.idle();
}

/** Get the tester row for ME. */
async function getTester(db: Db) {
  const [row] = await db.select().from(testers).where(eq(testers.phone, ME));
  return row!;
}

// ── Item 1: inReplyTo fix ───────────────────────────────────────────────

describe("item 1: forget confirmation works through the real webhook", () => {
  it("forget confirmation works end-to-end via the webhook", async () => {
    // Get the shared db first, then build the app with createCoach using the same db.
    // makeApp calls makeDb() which truncates, but the db reference is the same instance.
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    const checker = new FakeClaudeModel("SAFE");

    t = await makeApp({ replier: createCoach({ db, model, checker }) });
    // db and t.db are the same PGlite instance (makeDb is shared).
    await onTextOnboarding(db, ME, WESTERN);
    const tester = await getTester(db);
    const committed = await seedCommitment(db, tester, new Date());
    const eRef = entryRef(committed.commitment.id);

    // Script the model for BOTH webhook rounds:
    // Text 1 "forget about the reading thing":
    //   Call 1: model returns tool_use forget (no confirmed_with) -> gets "would end" error
    //   Call 2: model returns text asking the person
    // Text 2 "yes end it":
    //   Call 3: model returns tool_use forget (with confirmed_with) -> succeeds
    //   Call 4: model returns text confirming
    model.script(
      { tools: [{ name: "forget", input: { note: "the reading thing", facts: [eRef] } }] },
      "That would end your commitment to read 10 pages a day. Want me to go ahead?",
      { tools: [{ name: "forget", input: { note: "the reading thing", facts: [eRef], confirmed_with: "yes end it" } }] },
      "Done, I've forgotten about the reading commitment.",
    );

    // Round 1: person asks to forget
    await text("forget about the reading thing");

    // The commitment should still be open after round 1
    const [cMid] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(cMid!.status).toBe("open");

    // Round 2: person confirms
    await text("yes end it");

    // The commitment should now be ended
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(!cAfter || cAfter.status !== "open").toBe(true);
  });

  it("'no keep it' changes nothing through the real webhook", async () => {
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    const checker = new FakeClaudeModel("SAFE");

    t = await makeApp({ replier: createCoach({ db, model, checker }) });
    await onTextOnboarding(db, ME, WESTERN);
    const tester = await getTester(db);
    const committed = await seedCommitment(db, tester, new Date());
    const eRef = entryRef(committed.commitment.id);

    // Round 1: model calls forget, gets "would end", asks
    // Round 2: model just says "OK keeping it" (no forget call)
    model.script(
      { tools: [{ name: "forget", input: { note: "the reading thing", facts: [eRef] } }] },
      "That would end your commitment. Want me to go ahead?",
      "OK, keeping the reading commitment.",
    );

    await text("forget about the reading thing");
    await text("no keep it");

    // Commitment should still be open
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(cAfter!.status).toBe("open");
  });
});

// ── Item 2: e: ref matching ─────────────────────────────────────────────

describe("item 2: a yes about one commitment can't end another", () => {
  it("forget confirmed_with for commitment B is refused when ZOH warned about commitment A", async () => {
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    const checker = new FakeClaudeModel("SAFE");

    t = await makeApp({ replier: createCoach({ db, model, checker }) });
    await onTextOnboarding(db, ME, WESTERN);
    const tester = await getTester(db);

    // Two commitments on the same goal page
    const committedA = await seedCommitment(db, tester, new Date(), { commitment: "Read 10 pages a day", goal: "Read more" });
    const committedB = await seedCommitment(db, tester, new Date(), { commitment: "Run every morning", goal: "Get fit", goalPage: committedA.goal });

    const eRefA = entryRef(committedA.commitment.id);
    const eRefB = entryRef(committedB.commitment.id);

    // Round 1: model calls forget for commitment A, gets "would end", asks
    // Round 2: model sneakily calls forget for commitment B with confirmed_with
    //   This should be refused because the previous refusal named A's e: ref, not B's.
    //   After refusal, model gives up and responds with text.
    model.script(
      { tools: [{ name: "forget", input: { note: "the reading", facts: [eRefA] } }] },
      "That would end your reading commitment. Want me to go ahead?",
      { tools: [{ name: "forget", input: { note: "the running", facts: [eRefB], confirmed_with: "yes end it" } }] },
      "I see, keeping things as they are.",
    );

    await text("forget about the reading");
    await text("yes end it");

    // Commitment B should still be open (the confirmed_with was about A, not B)
    const [bAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committedB.commitment.id));
    expect(bAfter!.status).toBe("open");

    // Commitment A should also still be open (the second forget targeted B, not A)
    const [aAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committedA.commitment.id));
    expect(aAfter!.status).toBe("open");
  });
});

// ── Item 3: close_goal cascade ──────────────────────────────────────────

describe("item 3: close_goal closes its commitments and their steps", () => {
  it("close_goal drops the goal, its commitment, and the commitment's step", async () => {
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    const checker = new FakeClaudeModel("SAFE");

    t = await makeApp({ replier: createCoach({ db, model, checker }) });
    await onTextOnboarding(db, ME, WESTERN);
    const tester = await getTester(db);
    const committed = await seedCommitment(db, tester, new Date());
    const step = await seedStep(db, tester, committed, "2026-12-16");
    const pRef = pageRef(committed.goal.id);

    // Model calls close_goal, then confirms
    model.script(
      { tools: [{ name: "close_goal", input: { page: pRef, status: "dropped", quoted_words: "drop the whole goal" } }] },
      "Done, the reading goal and everything under it is dropped.",
    );

    await text("drop the whole goal");

    // Goal should be dropped
    const [goalAfter] = await db.select().from(memoryPages).where(eq(memoryPages.id, committed.goal.id));
    expect(goalAfter!.status).toBe("dropped");

    // Commitment should be dropped
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(cAfter!.status).toBe("dropped");

    // Step should be dropped
    const [sAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(sAfter!.status).toBe("dropped");
  });
});

describe("forget confirmation: subset matching", () => {
  it("ZOH asked about commitment + rhythm; ending only the commitment is allowed", async () => {
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    const checker = new FakeClaudeModel("SAFE");

    t = await makeApp({ replier: createCoach({ db, model, checker }) });
    await onTextOnboarding(db, ME, WESTERN);
    const tester = await getTester(db);
    const committed = await seedCommitment(db, tester, new Date());
    const commitRef = entryRef(committed.commitment.id);
    const rhythmRef = entryRef(committed.rhythm.id);

    // Text 1: person asks to forget. Model calls forget for commitment AND rhythm.
    // Gets "would end" refusal. Model asks the person.
    // Text 2: person says "yes end it". Model calls forget for ONLY the commitment (a subset).
    model.script(
      { tools: [{ name: "forget", input: { note: "stop the reading", facts: [commitRef, rhythmRef] } }] },
      "That would end your commitment and rhythm. Go ahead?",
      { tools: [{ name: "forget", input: { note: "stop the reading", facts: [commitRef], confirmed_with: "yes end it" } }] },
      "Done.",
    );

    await text("forget about the reading thing");
    // Both should still be open after the first text
    const [c1] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(c1!.status).toBe("open");

    await text("yes end it");
    // The commitment should be ended (subset of what was named)
    const [c2] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(!c2 || c2.status !== "open").toBe(true);
  });
});
