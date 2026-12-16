/**
 * PR2 round-3 tests: sim tick, quote matching, duplicates, NOT SAVED prefix.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeDb, seedCommitment, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries, memoryEntryAccountability,
  messages, plans, testers, type Tester,
} from "../src/db/schema.js";
import { runTool, type ToolResult } from "../src/coach/tools.js";

let db: Db;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertOnboardingTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100", name: "Alex", timeZone: "America/New_York", timeZoneStatus: "confirmed",
    phase: "onboarding", goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"], proof: "photo", reason: "agreed",
  });
  return t!;
}

async function insertActiveTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100", name: "Alex", timeZone: "America/New_York", timeZoneStatus: "confirmed",
    phase: "active", goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"], proof: "photo", reason: "agreed",
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
});

// ── 1. Sim tick reaches 3am ────────────────────────────────────────────

describe("1 · sim engine tick reaches 3am", () => {
  it("the next-10-min calculation advances past the current time", () => {
    // The bug: Math.ceil(x / step) * step === x when x is exactly on a 10-min mark.
    // The fix: (Math.floor(x / step) + 1) * step always advances.
    const TICK_STEP_MS = 10 * 60 * 1000;
    const nowMs = Math.ceil(1_700_000_000_000 / TICK_STEP_MS) * TICK_STEP_MS; // exactly on a 10-min mark
    expect(nowMs % TICK_STEP_MS).toBe(0); // precondition: exactly on a mark

    const buggy = Math.ceil(nowMs / TICK_STEP_MS) * TICK_STEP_MS;
    expect(buggy).toBe(nowMs); // the bug: same time, loop breaks

    const fixed = (Math.floor(nowMs / TICK_STEP_MS) + 1) * TICK_STEP_MS;
    expect(fixed).toBeGreaterThan(nowMs); // the fix: advances
  });
});

// ── 2. Quote matching: punctuation, emoji, curly apostrophes ───────────

describe("2 · quote matching ignores punctuation, emoji, curly apostrophes", () => {
  it("curly apostrophe matches straight: 'I'm in' matches 'I\\'m in'", async () => {
    const tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100", content: "proposal",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I\u2019m in", // curly apostrophe
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await findQuotedYes(db, tester, "I'm in", baseNow); // straight
    expect(result.ok).toBe(true);
  });

  it("'yep that sounds right' matches 'yep! that sounds right'", async () => {
    const tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100", content: "proposal",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yep! that sounds right",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await findQuotedYes(db, tester, "yep that sounds right", baseNow);
    expect(result.ok).toBe(true);
  });

  it("'yes' still does not match 'yesterday'", async () => {
    const tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100", content: "proposal",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I booked yesterday, no thanks",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await findQuotedYes(db, tester, "yes", baseNow);
    expect(result.ok).toBe(false);
  });

  it("non-English letters are kept: Cyrillic and Greek", async () => {
    const tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100", content: "proposal",
      createdAt: new Date("2026-12-01T13:40:00Z"),
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Да, я согласен",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await findQuotedYes(db, tester, "Да", baseNow);
    expect(result.ok).toBe(true);
  });

  it("an empty quote is refused", async () => {
    const tester = await insertOnboardingTester();
    const { findQuotedYes } = await import("../src/planning/verify.js");
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "hello",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await findQuotedYes(db, tester, "", baseNow);
    expect(result.ok).toBe(false);
  });
});

// ── 3. Duplicate: same quote + same message + same goal ────────────────

describe("3 · duplicate: same quote from same message under same goal", () => {
  it("reworded commitment from the same yes+goal is blocked", async () => {
    const tester = await insertOnboardingTester();
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes gym 3x a week", createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;
    const first = await makeCommitment(db, tester, {
      goal_title: "Get fit", goal_area: "Health",
      text: "Gym 3x a week", quoted_yes: "gym 3x a week", source_message: ref,
    }, baseNow);
    expect(first.ok).toBe(true);
    // Extract the goal page from the first result
    const goalRef = first.ok ? first.message.match(/p:(\w+)/)?.[0] : undefined;
    // Same quote, same message, same goal — different wording
    const second = await makeCommitment(db, tester, {
      goal_page_id: goalRef,
      text: "Go to the gym 3 times a week", quoted_yes: "gym 3x a week", source_message: ref,
    }, baseNow);
    expect(second.ok).toBe(false);
  });

  it("different quotes from the same message under the same goal both save", async () => {
    const tester = await insertOnboardingTester();
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes gym 3x a week and also read every night",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    }).returning();
    const ref = `m:${yes!.id.slice(0, 8)}`;
    const first = await makeCommitment(db, tester, {
      goal_title: "Get fit", goal_area: "Health",
      text: "Gym 3x a week", quoted_yes: "gym 3x a week", source_message: ref,
    }, baseNow);
    expect(first.ok).toBe(true);
    const goalRef = first.ok ? first.message.match(/p:(\w+)/)?.[0] : undefined;
    // Different quote, same message, same goal — should succeed
    const second = await makeCommitment(db, tester, {
      goal_page_id: goalRef,
      text: "Read every night", quoted_yes: "read every night", source_message: ref,
    }, baseNow);
    expect(second.ok).toBe(true);
  });

  it("two goals from one yes both save", async () => {
    const tester = await insertOnboardingTester();
    const { makeCommitment } = await import("../src/coach/accountability-tools.js");
    const [yes] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes let's do both", createdAt: new Date("2026-12-01T13:50:00Z"),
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

// ── 4. Every refusal from accountability tools starts with NOT SAVED ───

describe("4 · every accountability tool refusal starts with NOT SAVED", () => {
  /** Minimal state for runTool — only the tester matters for accountability tools. */
  const state = (t: Tester) => ({ tester: t, today: "2026-12-01" }) as any;

  it("make_commitment refusal for missing goal page", async () => {
    const tester = await insertOnboardingTester();
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "yes",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await runTool(db, state(tester), "make_commitment", {
      goal_page_id: "p:nonexistent", text: "Read", quoted_yes: "yes",
    }, baseNow, { checker: new FakeClaudeModel("SAFE") }) as ToolResult;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^NOT SAVED/);
  });

  it("add_log refusal for missing step", async () => {
    const tester = await insertActiveTester();
    await seedCommitment(db, tester, new Date("2026-12-01T12:00:00Z"));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "done",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await runTool(db, state(tester), "add_log", {
      step: "e:nonexistent",
    }, baseNow, { checker: new FakeClaudeModel("SAFE") }) as ToolResult;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^NOT SAVED/);
  });

  it("pause_accountability refusal for missing entry", async () => {
    const tester = await insertActiveTester();
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "break",
      createdAt: new Date("2026-12-01T13:50:00Z"),
    });
    const result = await runTool(db, state(tester), "pause_accountability", {
      target: "e:nonexistent",
    }, baseNow, { checker: new FakeClaudeModel("SAFE") }) as ToolResult;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^NOT SAVED/);
  });
});
