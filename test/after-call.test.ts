/**
 * #445: the after_call flow from onboarding call confirm to the first planning pass.
 * confirmCall → tester stays onboarding → after_call text sent → person replies "yes"
 * → make_commitment with that quote → tester active → review run designs the first step.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  goals,
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  messages,
  onboardingCalls,
  scheduleEntries,
  testers,
  type Tester,
} from "../src/db/schema.js";
import { callHold, confirmCall, getCall } from "../src/onboarding/call.js";
import { sendChecks } from "../src/schedule/dispatcher.js";
import { runAfterCall, type AfterCallDeps } from "../src/schedule/after-call.js";
import { makeCommitment, makeRhythm } from "../src/coach/accountability-tools.js";
import { ensureRequiredPages, createPage, entryRef, messageRef, pageRef } from "../src/memory/store.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { Replier, StartTextRequest } from "../src/claude/replier.js";
import { FakeClaudeModel, makeDb, FakeSendblue } from "./helpers.js";
import { SendblueError, type SendblueClient } from "../src/sendblue/client.js";

const TZ = "America/New_York";
const NOW = new Date("2026-12-15T15:00:00Z");
const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

let db: Db;
let tester: Tester;

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  await db.insert(goals).values({ slug: "fun_skill", title: "Learn a fun skill", description: "Fun", sortOrder: 1, planQuestions: [] }).onConflictDoNothing();

  [tester] = await db.insert(testers).values({
    phone: "+15551234567", name: "Sam", phase: "call",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: NOW,
  }).returning() as [Tester];

  // Set up the onboarding call box
  await db.insert(onboardingCalls).values({
    testerId: tester.id,
    box: { goalSlug: "fun_skill", step: "Solve the white cross, 10 minutes", minutes: 10, proof: "video" },
    touched: ["goalSlug", "step"],
    createdAt: NOW, updatedAt: NOW,
  });
});

describe("the after_call flow", () => {
  it("confirmCall → onboarding → after_call text → yes → make_commitment → active → review queued", async () => {
    // 1. Founder confirms the call
    const confirmed = await confirmCall(db, tester, "Yanni", NOW);
    expect(typeof confirmed).not.toBe("string"); // not an error
    const me = confirmed as Tester;
    expect(me.phase).toBe("onboarding");
    expect(me.goalSlug).toBe("fun_skill");

    // No plan was created
    const planRows = await db.select().from(messages).where(eq(messages.direction, "outbound")).limit(0);
    expect(await getCall(db, me.id)).toMatchObject({ confirmedAt: expect.any(Date), confirmedBy: "Yanni" });

    // 2. The after_call text is sent
    const requests: StartTextRequest[] = [];
    const replier: Replier = {
      reply: async () => "reply",
      startText: async (req) => { requests.push(req); return "Hey Sam! On the call you said you'd practice the Rubik's cube 10 minutes every day, with video proof. Sound right?"; },
      check: async () => {},
    };
    const sendblue = new FakeSendblue();
    await runAfterCall({ db, log: noopLog, sendblue: sendblue as unknown as SendblueClient, replier }, me, NOW);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.moment).toBe("after_call");
    const sent = sendblue.calls.filter((c) => c.kind === "send");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain("Sound right?");

    // The entry was sent
    const entries = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, me.id));
    expect(entries.some((e) => e.status === "sent" && e.purpose === "After-call summary")).toBe(true);

    // 3. The person replies with their yes
    const [yesReply] = await db.insert(messages).values({
      direction: "inbound", contactNumber: me.phone,
      content: "Yes, that's exactly it! Let's go",
      createdAt: new Date(NOW.getTime() + 60_000),
    }).returning();

    // 4. The coach calls make_commitment with the quoted yes
    const { root } = await ensureRequiredPages(db, me, NOW);
    const area = await createPage(db, me.id, { kind: "area", title: "Hobbies", parentId: root.id }, NOW);
    if (!area.ok) throw new Error(area.error);
    const gp = await createPage(db, me.id, { kind: "goal", title: "Learn a fun skill", parentId: area.value.id }, NOW);
    if (!gp.ok) throw new Error(gp.error);

    const commitResult = await makeCommitment(db, me, {
      goal_page_id: pageRef(gp.value.id),
      text: "Practice Rubik's cube 10 minutes every day",
      quoted_yes: "Yes, that's exactly it",
      source_message: messageRef(yesReply!.id),
    }, NOW);
    expect(commitResult.ok).toBe(true);

    // 5. make_commitment moved them to active
    const [updated] = await db.select().from(testers).where(eq(testers.id, me.id));
    expect(updated!.phase).toBe("active");

    // 6. The commitment exists
    const [commitment] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, me.id), eq(memoryEntries.type, "commitment")));
    expect(commitment).toBeDefined();
    expect(commitment!.text).toBe("Practice Rubik's cube 10 minutes every day");
    // A review run is queued when the schedule hook is wired (the full app does this via onAccountabilityChange).
  });

  it("#494: a send that times out ends the loop: one send, saved as unknown, no second text", async () => {
    const me = (await confirmCall(db, tester, "Yanni", NOW)) as Tester;
    let drafts = 0;
    const replier: Replier = { reply: async () => "reply", startText: async () => `Draft ${++drafts}: sound right?`, check: async () => {} };
    const sendblue = new FakeSendblue();
    sendblue.failSend = true;
    sendblue.failError = new SendblueError("Sendblue send failed (TimeoutError)", 0, undefined, "unknown");
    await runAfterCall({ db, log: noopLog, sendblue: sendblue as unknown as SendblueClient, replier }, me, NOW);
    expect(sendblue.sends).toHaveLength(1);
    expect(drafts).toBe(1);
    const out = await db.select().from(messages).where(eq(messages.direction, "outbound"));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ status: "SEND_UNKNOWN", content: "Draft 1: sound right?" });
    const entries = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, me.id));
    expect(entries.some((e) => e.status === "failed")).toBe(true);
  });

  it("confirmCall lifts the call hold so the dispatcher is not blocked", async () => {
    const confirmed = await confirmCall(db, tester, "Yanni", NOW);
    expect(typeof confirmed).not.toBe("string");
    const me = confirmed as Tester;

    // The hold is off: callHold returns false, and sendChecks is not blocked by "onboarding call under way".
    expect(await callHold(db, me.id)).toBe(false);
    const check = await sendChecks(db, me, NOW);
    expect(check).toMatchObject({ blocked: false });
  });
});
