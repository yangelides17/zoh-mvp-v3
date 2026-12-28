/**
 * PR2 tests for the yes-search overhaul: F15, F1, N9, N8, N10, N32.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeDb, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries, memoryEntryAccountability,
  messages, plans, testers, type Tester,
} from "../src/db/schema.js";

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

beforeEach(async () => {
  ({ db } = await makeDb());
  tester = await insertOnboardingTester();
});

// ── F15: a spoken yes (voice transcript) must be accepted ──────────────

describe("F15 · a spoken yes by voice is accepted", () => {
  it("verifyQuotedYes finds the quote in a transcript, not just content", async () => {
    const { verifyQuotedYes } = await import("../src/planning/verify.js");
    // A voice note: content is null, transcript has the words
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: null, transcript: "Yeah I'm in, let's do it",
      mediaUrl: "https://example.test/a.caf", mediaContentType: "audio/x-caf",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();

    const result = await verifyQuotedYes(db, tester, "I'm in", `m:${msg!.id.slice(0, 8)}`, baseNow);
    expect(result.ok).toBe(true);
  });
});

// ── F1: code finds the yes message automatically (DEC-12) ──────────────

describe("F1 · code finds the source message for a quoted yes", () => {
  it("findQuotedYes searches all inbound messages since ZOH last wrote", async () => {
    const { findQuotedYes } = await import("../src/planning/verify.js");
    // ZOH's last outbound
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "So you'll read 10 pages a day — that right?",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    // Their yes
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Yeah I'll do it",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();

    const result = await findQuotedYes(db, tester, "I'll do it", baseNow);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.messageId).toBe(yes!.id);
  });

  it("a yes older than 48h is rejected", async () => {
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "proposal",
      createdAt: new Date("2026-11-29T10:00:00Z"),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes let's go",
      createdAt: new Date("2026-11-29T10:05:00Z"),
    });

    const result = await findQuotedYes(db, tester, "let's go", baseNow);
    expect(result.ok).toBe(false);
  });
});

// ── N9: all messages in a batch count, not just the latest ─────────────

describe("N9 · a yes followed by 'thanks' still saves", () => {
  it("findQuotedYes finds a quote in an earlier batch message", async () => {
    const { findQuotedYes } = await import("../src/planning/verify.js");
    // ZOH's proposal
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "So reading 10 pages a day — that right?",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    // Their yes (first message)
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Yeah that sounds right",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    // A follow-up "thanks" (second message in the batch)
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "thanks",
      createdAt: new Date("2026-12-01T13:50:05Z"),
    });

    const result = await findQuotedYes(db, tester, "that sounds right", baseNow);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.messageId).toBe(yes!.id);
  });
});

// ── N8: duplicate commitments are blocked ──────────────────────────────

describe("N8 · duplicate commitment is refused", () => {
  it("a second make_commitment with the same text is blocked", async () => {
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I'll read 10 pages a day",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;

    const first = await makeCommitment(db, tester, {
      goal_title: "Read more", goal_area: "Growth",
      text: "Read 10 pages a day", quoted_yes: "I'll read 10 pages a day", source_message: ref,
    }, baseNow);
    expect(first.ok).toBe(true);

    const second = await makeCommitment(db, tester, {
      goal_title: "Read more", goal_area: "Growth",
      text: "Read 10 pages a day", quoted_yes: "I'll read 10 pages a day", source_message: ref,
    }, baseNow);
    expect(second.ok).toBe(false);

    // Only one open commitment
    const rows = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    expect(rows).toHaveLength(1);
  });
});

// ── N10: a bare "yes" records the proposal it answered (DEC-13) ────────

describe("N10 · commitment stores the proposal message", () => {
  it("make_commitment records the last ZOH message as proposalMessageId", async () => {
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    // ZOH's proposal
    const [proposal] = await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "So you're committing to read 10 pages a day — that right?",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    }).returning();
    // Their yes
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;

    const result = await makeCommitment(db, tester, {
      goal_title: "Read more", goal_area: "Growth",
      text: "Read 10 pages a day", quoted_yes: "yes", source_message: ref,
    }, baseNow);
    expect(result.ok).toBe(true);

    // The detail row should have the proposal message ID
    const [entry] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
    const [detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, entry!.id));
    expect(detail!.proposalMessageId).toBe(proposal!.id);
  });
});

// ── Holding messages (timings.holding) are ignored in yes-search ─────────

describe("findQuotedYes skips holding outbound messages", () => {
  it("a holding text is not treated as ZOH's last message", async () => {
    const { findQuotedYes } = await import("../src/planning/verify.js");
    // ZOH's real proposal
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "So you'll read 10 pages a day — that right?",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    // Their yes
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Yeah I'll do it",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    // A holding text *after* their yes (timings.holding = 1)
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "Reading that now 📖",
      timings: { holding: 1 },
      createdAt: new Date("2026-12-01T13:51:00Z"),
    });

    // findQuotedYes should still find the yes — the holding msg shouldn't reset the "since ZOH last wrote" window.
    const result = await findQuotedYes(db, tester, "I'll do it", baseNow);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.messageId).toBe(yes!.id);
  });
});

describe("findProposalMessage skips holding outbound messages", () => {
  it("proposal is the real outbound, not the holding text", async () => {
    const { findProposalMessage } = await import("../src/planning/verify.js");
    // Real proposal
    const [proposal] = await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "Shall we try 10 pages a day?",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    }).returning();
    // A holding text after the proposal
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "Watching that now 🎥",
      timings: { holding: 1 },
      createdAt: new Date("2026-12-01T13:45:00Z"),
    });
    // Their yes
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();

    const result = await findProposalMessage(db, { phone: "+19085550100" }, yes!.id);
    expect(result).toBe(proposal!.id);
  });
});

// ── N32: a failed save must return "NOT SAVED" ─────────────────────────

describe("N32 · failed make_commitment returns NOT SAVED", () => {
  it("the error message contains NOT SAVED", async () => {
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    // No messages at all — verifyQuotedYes will fail
    const result = await makeCommitment(db, tester, {
      goal_title: "Read more", goal_area: "Growth",
      text: "Read 10 pages a day", quoted_yes: "yes", source_message: "m:00000000",
    }, baseNow);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("NOT SAVED");
  });
});
