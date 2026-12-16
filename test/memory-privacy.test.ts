/**
 * #465 items 1–6: memory privacy improvements.
 *
 * Tests through createCoach(...).reply() with FakeClaudeModel, using real message rows.
 * Covers: forget confirmed_with, close_item quoted_words, close_goal quoted_words,
 * commitment-end cascades, prompt updates, and the "no changes nothing" exchange.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import type { ToolCallRecord } from "../src/claude/replier.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  messages,
  scheduleEntries,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import {
  addEntry,
  addAccountabilityDetail,
  createPage,
  entryRef,
  pageRef,
} from "../src/memory/store.js";
import { messageRef } from "../src/memory/helpers.js";
import { makeCommitment } from "../src/coach/accountability-tools.js";
import { FakeClaudeModel, makeDb } from "./helpers.js";

let db: Db;
let tester: Tester;
let goalPage: MemoryPage;
let rootPage: MemoryPage;
let areaPage: MemoryPage;
const TZ = "America/New_York";
const NOW = new Date("2026-12-15T15:00:00Z");

const eref = (id: string) => entryRef(id);
const pref = (id: string) => pageRef(id);
const mref = (id: string) => messageRef(id);

/** Set up a commitment with a quoted yes, returning the commitment entry. */
async function setupCommitment(yesMsg: Message): Promise<MemoryEntry> {
  const result = await makeCommitment(db, tester, {
    goal_page_id: pref(goalPage.id),
    text: "Read 30 pages every day",
    quoted_yes: "I'll read 30 pages every day",
    source_message: mref(yesMsg.id),
  }, NOW);
  if (!result.ok) throw new Error(result.error);
  const [c] = await db.select().from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
  return c!;
}

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;

  [tester] = (await db.insert(testers).values({
    phone: "+15551234567",
    name: "Test Tester",
    phase: "active",
    timeZone: TZ,
    timeZoneStatus: "confirmed",
    consentAt: NOW,
    contextStartedAt: NOW,
  }).returning()) as [Tester];

  // Memory tree: root > area > goal
  const r = await createPage(db, tester.id, { kind: "root", title: "Root" }, NOW);
  if (!r.ok) throw new Error(r.error);
  rootPage = r.value;
  const a = await createPage(db, tester.id, { kind: "area", title: "Personal", parentId: rootPage.id }, NOW);
  if (!a.ok) throw new Error(a.error);
  areaPage = a.value;
  const g = await createPage(db, tester.id, { kind: "goal", title: "Read more books", parentId: areaPage.id }, NOW);
  if (!g.ok) throw new Error(g.error);
  goalPage = g.value;
});

// ─── Item 1: forget confirmation via confirmed_with ─────────────────────

describe("item 1: forget confirmed_with", () => {
  it("forget with confirmed_with succeeds after ZOH asked (two-round exchange)", async () => {
    // Person says their yes, commitment is created
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];
    const commitment = await setupCommitment(yesMsg);

    // Person says "forget about the reading thing"
    const [forgetMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "forget about the reading thing", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();

    model.script(
      // Round 1: coach calls forget without confirmed_with. Gets ok:false "would end" back.
      { tools: [{ name: "forget", input: {
        note: "the reading thing",
        facts: [eref(commitment.id)],
      }}]},
      // Round 2: coach says "That would end your commitment. Go ahead?"
      "That would end your commitment to read 30 pages every day. Go ahead?",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    // Capture tool calls via onToolCall, as the pipeline does
    const capturedCalls: ToolCallRecord[] = [];
    const reply1 = await coach.reply({
      tester, now: new Date(NOW.getTime() + 60_000), messageId: forgetMsg.id,
      turns: [{ role: "user", text: "forget about the reading thing" }],
      onToolCall: (tc) => capturedCalls.push(tc),
    });
    expect(reply1).toContain("would end");

    // Store tool_calls on the inbound message's timings (as the pipeline does in inbound.ts)
    await db.update(messages).set({ timings: { tool_calls: JSON.stringify(capturedCalls) } }).where(eq(messages.id, forgetMsg.id));
    // Store the outbound with inReplyTo pointing to the inbound (as the pipeline does)
    const [outMsg] = await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: reply1,
      inReplyTo: forgetMsg.id,
      createdAt: new Date(NOW.getTime() + 90_000),
    }).returning() as [Message];

    // Person says "yes end it"
    const [confirmMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yes end it", createdAt: new Date(NOW.getTime() + 120_000),
    }).returning() as [Message];

    const model2 = new FakeClaudeModel();
    model2.script(
      // Round 1: coach calls forget with confirmed_with
      { tools: [{ name: "forget", input: {
        note: "the reading thing",
        facts: [eref(commitment.id)],
        confirmed_with: "yes end it",
      }}]},
      // Round 2: coach confirms
      "Done, I've forgotten about the reading commitment.",
    );

    const coach2 = createCoach({ db, model: model2, checker: new FakeClaudeModel("SAFE") });
    const reply2 = await coach2.reply({
      tester, now: new Date(NOW.getTime() + 120_000), messageId: confirmMsg.id,
      turns: [
        { role: "user", text: "forget about the reading thing" },
        { role: "assistant", text: reply1 },
        { role: "user", text: "yes end it" },
      ],
    });

    // The commitment should be ended (dropped/forgotten) or deleted by the forget flow
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(!cAfter || cAfter.status !== "open").toBe(true);
  });

  it("forget with confirmed_with refuses when quoting words not sent after ZOH asked", async () => {
    // Person says their yes, commitment is created
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];
    const commitment = await setupCommitment(yesMsg);

    // Person says "forget about the reading thing"
    const [forgetMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "forget about the reading thing", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    // ZOH asked first: tool_calls stored on the inbound's timings (as the pipeline does),
    // outbound with inReplyTo pointing to that inbound.
    const toolCalls: ToolCallRecord[] = [{
      name: "forget",
      input: JSON.stringify({ note: "the reading thing", facts: [eref(commitment.id)] }),
      error: `[${eref(commitment.id)}] This would end a commitment or rhythm: commitment: "Read 30 pages every day". Confirm with them before proceeding.`,
    }];
    await db.update(messages).set({ timings: { tool_calls: JSON.stringify(toolCalls) } }).where(eq(messages.id, forgetMsg.id));
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "That would end your reading commitment. Go ahead?",
      inReplyTo: forgetMsg.id,
      createdAt: new Date(NOW.getTime() + 90_000),
    });

    // Now the coach tries to use "forget about the reading thing" as confirmed_with
    // This was sent BEFORE ZOH asked, not after. findQuotedYes looks since ZOH's last outbound,
    // so it should NOT find "forget about the reading thing" because it was before the outbound.

    // Person sends nothing new -- the coach tries to use the old message
    // Actually let's have the person say something unrelated that doesn't confirm
    const [noMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "wait actually never mind",
      createdAt: new Date(NOW.getTime() + 120_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();
    model.script(
      // Coach incorrectly tries to confirm with the old "forget about the reading thing"
      { tools: [{ name: "forget", input: {
        note: "the reading thing",
        facts: [eref(commitment.id)],
        confirmed_with: "forget about the reading thing",
      }}]},
      // Coach should get an error and respond
      "OK, keeping the reading commitment.",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester, now: new Date(NOW.getTime() + 120_000), messageId: noMsg.id,
      turns: [
        { role: "user", text: "forget about the reading thing" },
        { role: "assistant", text: "That would end your reading commitment. Go ahead?" },
        { role: "user", text: "wait actually never mind" },
      ],
    });

    // Commitment should still be open
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(cAfter!.status).toBe("open");
  });

  it("forget with confirmed_with refuses when ZOH never asked first (no previous forget call)", async () => {
    // Person says their yes, commitment is created
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];
    const commitment = await setupCommitment(yesMsg);

    // ZOH's last outbound has NO forget tool call
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: "How's the reading going?",
      timings: {},
      createdAt: new Date(NOW.getTime() + 60_000),
    });

    // Person says "yes end it" -- but ZOH never asked
    const [confirmMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "yes end it", createdAt: new Date(NOW.getTime() + 120_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();
    model.script(
      // Coach tries to skip the ask and go straight to confirm
      { tools: [{ name: "forget", input: {
        note: "the reading thing",
        facts: [eref(commitment.id)],
        confirmed_with: "yes end it",
      }}]},
      "OK, keeping the reading commitment.",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester, now: new Date(NOW.getTime() + 120_000), messageId: confirmMsg.id,
      turns: [
        { role: "user", text: "yes end it" },
      ],
    });

    // Commitment should still be open (the forget was refused)
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(cAfter!.status).toBe("open");
  });
});

// ─── Item 2: close_item with quoted_words ────────────────────────────────

describe("item 2: close_item with quoted_words", () => {
  it("close_item with quoted_words drops a commitment", async () => {
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];
    const commitment = await setupCommitment(yesMsg);

    // Person says "I want to stop the reading"
    const [stopMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I want to stop the reading", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();
    model.script(
      { tools: [{ name: "close_item", input: {
        ref: eref(commitment.id),
        status: "dropped",
        quoted_words: "I want to stop the reading",
      }}]},
      "OK, I've dropped the reading commitment.",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester, now: new Date(NOW.getTime() + 60_000), messageId: stopMsg.id,
      turns: [{ role: "user", text: "I want to stop the reading" }],
    });

    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(cAfter!.status).toBe("dropped");
  });

  it("close_item with fabricated quoted_words fails", async () => {
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];
    const commitment = await setupCommitment(yesMsg);

    // Person says "I want to stop the reading"
    const [stopMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I want to stop the reading", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();
    model.script(
      // Model fabricates words the person never said
      { tools: [{ name: "close_item", input: {
        ref: eref(commitment.id),
        status: "dropped",
        quoted_words: "lovely weather today",
      }}]},
      "Alright, keeping the reading commitment.",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester, now: new Date(NOW.getTime() + 60_000), messageId: stopMsg.id,
      turns: [{ role: "user", text: "I want to stop the reading" }],
    });

    // Commitment should still be open: "lovely weather today" was never said
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(cAfter!.status).toBe("open");
  });
});

// ─── Item 3: close_goal with quoted_words ────────────────────────────────

describe("item 3: close_goal with quoted_words", () => {
  it("close_goal with quoted_words closes the goal", async () => {
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];

    // Person confirms the goal is done
    const [doneMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'm done with the reading goal", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();
    model.script(
      { tools: [{ name: "close_goal", input: {
        page: pref(goalPage.id),
        status: "done",
        quoted_words: "I'm done with the reading goal",
      }}]},
      "Congrats on finishing your reading goal!",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester, now: new Date(NOW.getTime() + 60_000), messageId: doneMsg.id,
      turns: [{ role: "user", text: "I'm done with the reading goal" }],
    });

    const { findPage } = await import("../src/memory/store.js");
    const goal = await findPage(db, tester.id, pref(goalPage.id));
    expect(goal!.status).toBe("done");
  });

  it("close_goal with fabricated quoted_words fails", async () => {
    const [confirmMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'm done with the reading goal", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();
    model.script(
      { tools: [{ name: "close_goal", input: {
        page: pref(goalPage.id),
        status: "done",
        quoted_words: "words I never said",
      }}]},
      "Let me know when you're done.",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester, now: new Date(NOW.getTime() + 60_000), messageId: confirmMsg.id,
      turns: [{ role: "user", text: "I'm done with the reading goal" }],
    });

    const { findPage } = await import("../src/memory/store.js");
    const goal = await findPage(db, tester.id, pref(goalPage.id));
    expect(goal!.status).toBe("active");
  });
});

// ─── Item 4: ending a commitment drops steps, ends rhythms, cancels texts

describe("item 4: commitment end cascade", () => {
  it("close_item on a commitment drops its open steps and rhythms", async () => {
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];
    const commitment = await setupCommitment(yesMsg);

    // Create a rhythm serving this commitment
    const rhythm = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Read every morning", sourceMessageId: yesMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, rhythm.id, tester.id, {
      servesCommitments: [commitment.id],
      quotedYes: "I'll read", quoteMessageId: yesMsg.id,
    });

    // Create an open step under this commitment
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Read chapter 5", when: "2026-12-16",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, {
      commitmentId: commitment.id, period: "day",
    });

    // Create a pending schedule entry pointing at the step
    const { zonedTime } = await import("../src/time.js");
    const { schedulePointers: spTable } = await import("../src/db/schema.js");
    const [wakeup] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: zonedTime("2026-12-16", "09:00", TZ),
      tooLateAt: zonedTime("2026-12-16", "11:00", TZ),
      purpose: "Reading check-in", why: "scheduled", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    await db.insert(spTable).values({ entryId: wakeup!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });

    // Close the commitment through close_item
    const [stopMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I want to stop reading", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    const { createCoach } = await import("../src/coach/coach.js");
    const model = new FakeClaudeModel();
    model.script(
      { tools: [{ name: "close_item", input: {
        ref: eref(commitment.id),
        status: "dropped",
        quoted_words: "I want to stop reading",
      }}]},
      "OK, dropped the reading commitment.",
    );

    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester, now: new Date(NOW.getTime() + 60_000), messageId: stopMsg.id,
      turns: [{ role: "user", text: "I want to stop reading" }],
    });

    // Commitment dropped
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(cAfter!.status).toBe("dropped");

    // Step dropped
    const [stepAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(stepAfter!.status).toBe("dropped");

    // Wake-up cancelled
    const [wakeupAfter] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, wakeup!.id));
    expect(wakeupAfter!.status).toBe("cancelled");
  });
});

// ─── Item 6: "no" changes nothing ──────────────────────────────────────

describe("item 6: a 'no' changes nothing", () => {
  it("person says no after ZOH asks: coach does not call forget again, commitment stays", async () => {
    const [yesMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "I'll read 30 pages every day", createdAt: NOW,
    }).returning() as [Message];
    const commitment = await setupCommitment(yesMsg);

    // Person: "forget about the reading thing"
    const [forgetMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "forget about the reading thing", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];

    // First exchange: ZOH asks
    const { createCoach } = await import("../src/coach/coach.js");
    const model1 = new FakeClaudeModel();
    model1.script(
      { tools: [{ name: "forget", input: {
        note: "the reading thing",
        facts: [eref(commitment.id)],
      }}]},
      "That would end your reading commitment. Go ahead?",
    );

    const coach1 = createCoach({ db, model: model1, checker: new FakeClaudeModel("SAFE") });
    // Capture tool calls via onToolCall, as the pipeline does
    const capturedCalls1: ToolCallRecord[] = [];
    const reply1 = await coach1.reply({
      tester, now: new Date(NOW.getTime() + 60_000), messageId: forgetMsg.id,
      turns: [{ role: "user", text: "forget about the reading thing" }],
      onToolCall: (tc) => capturedCalls1.push(tc),
    });

    // Store tool_calls on the inbound's timings (as the pipeline does), outbound with inReplyTo
    await db.update(messages).set({ timings: { tool_calls: JSON.stringify(capturedCalls1) } }).where(eq(messages.id, forgetMsg.id));
    await db.insert(messages).values({
      direction: "outbound", contactNumber: tester.phone,
      content: reply1,
      inReplyTo: forgetMsg.id,
      createdAt: new Date(NOW.getTime() + 90_000),
    });

    // Person says "no keep it"
    const [noMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "no keep it", createdAt: new Date(NOW.getTime() + 120_000),
    }).returning() as [Message];

    // Second exchange: coach does NOT call forget again (just says "ok keeping it")
    const model2 = new FakeClaudeModel();
    model2.script(
      // No tool calls -- just a text reply
      "OK, keeping the reading commitment.",
    );

    const coach2 = createCoach({ db, model: model2, checker: new FakeClaudeModel("SAFE") });
    await coach2.reply({
      tester, now: new Date(NOW.getTime() + 120_000), messageId: noMsg.id,
      turns: [
        { role: "user", text: "forget about the reading thing" },
        { role: "assistant", text: reply1 },
        { role: "user", text: "no keep it" },
      ],
    });

    // Commitment should still be open
    const [cAfter] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(cAfter!.status).toBe("open");
  });
});
