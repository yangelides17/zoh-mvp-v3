/**
 * PR2 edge-case tests: items 1–6 from the review.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeDb, seedCommitment, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries, memoryEntryAccountability, memoryPages,
  messages, plans, testers, onboardingCalls, type Tester,
} from "../src/db/schema.js";
import { createCoach } from "../src/coach/coach.js";
import { extractAgreedField } from "../src/onboarding/call.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertOnboardingTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "onboarding",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  return t!;
}

async function insertActiveTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
});

// ── 1. After-call text must NOT offer make_commitment ──────────────────

describe("1 · after-call text does not offer make_commitment", () => {
  it("the after-call text's tools are limited to START_TEXT_TOOLS", async () => {
    const t = await insertOnboardingTester();
    await db.insert(onboardingCalls).values({
      testerId: t.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: "Agreed on the call:\n- What: run 3x a week\n- When: after work",
    });
    const model = new FakeClaudeModel();
    model.script({ tools: [{ name: "send_this_text", input: { text: "Welcome!" } }] });
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.startText!({
      tester: t, turns: [], now: baseNow, moment: "after_call",
      goal: "First text after the onboarding call",
    });
    const names = model.requests[0]!.tools.map((x) => x.name);
    expect(names).not.toContain("make_commitment");
    expect(names).not.toContain("make_rhythm");
  });
});

// ── 4a. Word-boundary matching ─────────────────────────────────────────

describe("4a · word-boundary matching", () => {
  it("'yes' does not match 'I booked yesterday, no thanks'", async () => {
    tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "proposal", createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I booked yesterday, no thanks",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await findQuotedYes(db, tester, "yes", baseNow);
    expect(result.ok).toBe(false);
  });
});

// ── 4b. Search both content and transcript ─────────────────────────────

describe("4b · search both content and transcript", () => {
  it("matches a quote in transcript when content is also set", async () => {
    tester = await insertOnboardingTester();
    const { verifyQuotedYes } = await import("../src/planning/verify.js");
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "photo attached", transcript: "yeah I'll do it for sure",
      mediaUrl: "https://example.test/a.caf", mediaContentType: "audio/x-caf",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const result = await verifyQuotedYes(db, tester, "I'll do it", `m:${msg!.id.slice(0, 8)}`, baseNow);
    expect(result.ok).toBe(true);
  });
});

// ── 4c. Ignore messages before contextStartedAt ────────────────────────

describe("4c · ignore messages before contextStartedAt", () => {
  it("findQuotedYes ignores a message before contextStartedAt", async () => {
    tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "proposal", createdAt: new Date("2026-10-30T13:40:00Z"),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I'll do it",
      createdAt: new Date("2026-10-30T13:50:00Z"), // before contextStartedAt (Nov 1)
    });
    const result = await findQuotedYes(db, tester, "I'll do it", baseNow);
    expect(result.ok).toBe(false);
  });
});

// ── 4d. Ignore SEND_FAILED outbound when finding ZOH's last text ───────

describe("4d · ignore SEND_FAILED when finding ZOH's last text", () => {
  it("a SEND_FAILED outbound is not counted as ZOH's last text", async () => {
    tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    // Real delivered message from ZOH
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "So running 3x a week — that right?",
      createdAt: new Date("2026-12-01T13:30:00Z"),
    });
    // Their yes
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes",
      createdAt: new Date("2026-12-01T13:35:00Z"),
    });
    // A later SEND_FAILED message (should be ignored)
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "Great!", status: "SEND_FAILED",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    const result = await findQuotedYes(db, tester, "yes", baseNow);
    // "yes" should be found because the SEND_FAILED message is ignored,
    // so "last delivered text" is the 13:30 proposal, and "yes" at 13:35 is after it.
    expect(result.ok).toBe(true);
  });
});

describe("4d2 · #494: an unknown outcome counts as delivered", () => {
  it("a SEND_UNKNOWN outbound still counts as ZOH's last text (it may have arrived)", async () => {
    tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "yes", createdAt: new Date("2026-12-01T13:20:00Z"),
    });
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100", content: "So running 3x a week, that right?",
      status: "SEND_UNKNOWN", createdAt: new Date("2026-12-01T13:30:00Z"),
    });
    // The "yes" came before ZOH's (unknown) last text, so it is not an answer to it.
    const result = await findQuotedYes(db, tester, "yes", baseNow);
    expect(result.ok).toBe(false);
  });
});

// ── 4e. Proposal is ZOH's last delivered text before the yes ────────────

describe("4e · proposal is from the message before the yes, not latest overall", () => {
  it("findProposalMessage returns the outbound before the yes, not a later one", async () => {
    tester = await insertOnboardingTester();
    const { findProposalMessage } = await import("../src/planning/verify.js");
    const [proposal] = await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "So running 3x — that right?",
      createdAt: new Date("2026-12-01T13:30:00Z"),
    }).returning();
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes",
      createdAt: new Date("2026-12-01T13:35:00Z"),
    }).returning();
    // A later outbound (the coach's reply to their yes)
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "Saved! Here's your plan.",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });

    // Proposal should be the outbound before the yes message, not the later "Saved!" message
    const proposalId = await findProposalMessage(db, tester, yes!.id);
    expect(proposalId).toBe(proposal!.id);
  });
});

// ── 3. source_message optional on change/pause/resume/add_log ──────────

describe("3 · source_message optional on all tools", () => {
  it("changeCommitment works without source_message", async () => {
    tester = await insertActiveTester();
    const committed = await seedCommitment(db, tester, new Date("2026-12-01T12:00:00Z"));
    // ZOH proposes a change
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "So reading 20 pages instead — that right?",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    // Their yes
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes 20 pages",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const tools = await import("../src/coach/accountability-tools.js");
    const result = await tools.changeCommitment(db, tester, {
      commitment_id: `e:${committed.commitment.id.slice(0, 8)}`,
      text: "Read 20 pages a day", quoted_yes: "yes 20 pages",
    }, baseNow);
    expect(result.ok).toBe(true);
  });

  it("pauseEntry works without source_message", async () => {
    tester = await insertActiveTester();
    const committed = await seedCommitment(db, tester, new Date("2026-12-01T12:00:00Z"));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "need a break",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const tools = await import("../src/coach/accountability-tools.js");
    const result = await tools.pauseEntry(db, tester, {
      target: `e:${committed.commitment.id.slice(0, 8)}`,
    }, baseNow);
    expect(result.ok).toBe(true);
  });

  it("resumeEntry works without source_message", async () => {
    tester = await insertActiveTester();
    const committed = await seedCommitment(db, tester, new Date("2026-12-01T12:00:00Z"));
    // Pause first
    await db.update(memoryEntries).set({ status: "paused" }).where(eq(memoryEntries.id, committed.commitment.id));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "back at it",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const tools = await import("../src/coach/accountability-tools.js");
    const result = await tools.resumeEntry(db, tester, {
      target: `e:${committed.commitment.id.slice(0, 8)}`,
    }, baseNow);
    expect(result.ok).toBe(true);
  });

  it("addLog works without source_message", async () => {
    tester = await insertActiveTester();
    const committed = await seedCommitment(db, tester, new Date("2026-12-01T12:00:00Z"));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "did it, here's proof",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const tools = await import("../src/coach/accountability-tools.js");
    const result = await tools.addLog(db, tester, {}, baseNow);
    expect(result.ok).toBe(true);
  });
});

// ── 5a. Duplicate check runs before goal page creation ─────────────────

describe("5a · duplicate check before goal page", () => {
  it("a refused duplicate does not leave an empty goal page behind", async () => {
    tester = await insertOnboardingTester();
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I'll read 10 pages a day",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;
    // First call succeeds
    await makeCommitment(db, tester, {
      goal_title: "Read more", goal_area: "Growth",
      text: "Read 10 pages a day", quoted_yes: "I'll read 10 pages a day", source_message: ref,
    }, baseNow);
    const pagesBefore = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    // Second call fails (duplicate)
    await makeCommitment(db, tester, {
      goal_title: "Read more v2", goal_area: "Learning",
      text: "Read 10 pages a day", quoted_yes: "I'll read 10 pages a day", source_message: ref,
    }, baseNow);
    const pagesAfter = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    // No new pages should have been created by the failed duplicate
    expect(pagesAfter.length).toBe(pagesBefore.length);
  });
});

// ── 5b. Same quote + message + goal refused even if reworded ───────────

describe("5b · duplicate by text is refused, different commitments from one yes are allowed", () => {
  it("same text is blocked even if the goal page is different", async () => {
    tester = await insertOnboardingTester();
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes gym 3x a week",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;
    const first = await makeCommitment(db, tester, {
      goal_title: "Get fit", goal_area: "Health",
      text: "Gym 3x a week", quoted_yes: "gym 3x a week", source_message: ref,
    }, baseNow);
    expect(first.ok).toBe(true);
    // Same text, different goal — still blocked
    const second = await makeCommitment(db, tester, {
      goal_title: "Cardio", goal_area: "Health",
      text: "Gym 3x a week", quoted_yes: "gym 3x a week", source_message: ref,
    }, baseNow);
    expect(second.ok).toBe(false);
  });

  it("two goals from one yes both save", async () => {
    tester = await insertOnboardingTester();
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes let's do both",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;
    const first = await makeCommitment(db, tester, {
      goal_title: "Get fit", goal_area: "Health",
      text: "Gym 3x a week", quoted_yes: "yes", source_message: ref,
    }, baseNow);
    expect(first.ok).toBe(true);
    const second = await makeCommitment(db, tester, {
      goal_title: "Read more", goal_area: "Growth",
      text: "Read 10 pages a day", quoted_yes: "let's do both", source_message: ref,
    }, baseNow);
    expect(second.ok).toBe(true);
  });
});

// ── 5c. make_rhythm duplicate check ────────────────────────────────────

describe("5c · make_rhythm duplicate is refused", () => {
  it("the same rhythm text under the same goal is refused", async () => {
    tester = await insertActiveTester();
    const committed = await seedCommitment(db, tester, new Date("2026-12-01T12:00:00Z"));
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes every day",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;
    const { makeRhythm } = await import("../src/coach/accountability-tools.js");
    const first = await makeRhythm(db, tester, {
      goal_page_id: `p:${committed.goal.id.slice(0, 8)}`,
      text: "Every day at 7pm",
      serves_commitments: [`e:${committed.commitment.id.slice(0, 8)}`],
      quoted_yes: "yes every day", source_message: ref,
    }, baseNow);
    expect(first.ok).toBe(true);
    const second = await makeRhythm(db, tester, {
      goal_page_id: `p:${committed.goal.id.slice(0, 8)}`,
      text: "Every day at 7pm",
      serves_commitments: [`e:${committed.commitment.id.slice(0, 8)}`],
      quoted_yes: "yes every day", source_message: ref,
    }, baseNow);
    expect(second.ok).toBe(false);
  });
});

// ── 6. extractAgreedField edge cases ───────────────────────────────────

describe("6 · extractAgreedField edge cases", () => {
  it("handles bold markdown: **What**: ...", () => {
    const notes = "Agreed on the call:\n- **What**: run 3 times a week";
    expect(extractAgreedField(notes, "What")).toBe("run 3 times a week");
  });

  it("handles indented lines", () => {
    const notes = "Agreed on the call:\n  - What: run 3 times a week";
    expect(extractAgreedField(notes, "What")).toBe("run 3 times a week");
  });

  it("handles 'not settled yet'", () => {
    const notes = "Agreed on the call:\n- What: not settled yet";
    expect(extractAgreedField(notes, "What")).toBe("not settled yet");
  });

  it("returns undefined for a missing field", () => {
    const notes = "Agreed on the call:\n- What: run 3x";
    expect(extractAgreedField(notes, "Proof")).toBeUndefined();
  });
});
