/**
 * G12 · Boundary tables.
 * Small table tests at the edges: ten or more items, the first day, the last day,
 * lower-is-better.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { makeDb, seedCommitment } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, testers, type Tester } from "../src/db/schema.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertTester(): Promise<Tester> {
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
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  tester = await insertTester();
});

// ── F21 · twelve milestones stay in order (PR7) ─────────────────────────

describe("G12 · milestone ordering", () => {
  it.fails("twelve milestones stay in order (F21)", async () => {
    // F21: the tenth milestone sorts second because of string ordering.
    // After the fix, order by a numeric or padded key.
    expect(false).toBe(true);
  });
});

// ── F24 · a new current milestone isn't stalled on its first day (PR7) ──

describe("G12 · stall timing", () => {
  it.fails("finish one; the next isn't stalled (F24)", async () => {
    // F24: a new current milestone can be stalled on its first day.
    expect(false).toBe(true);
  });
});

// ── F25 · threshold goals use best/latest value (PR7) ───────────────────

describe("G12 · threshold goals", () => {
  it.fails("higher-is-better and lower-is-better (F25)", async () => {
    // F25: threshold goals are added up instead of using best/latest value.
    expect(false).toBe(true);
  });
});

// ── N29 · insert after the first of two gives unique positions (PR7) ────

describe("G12 · milestone position uniqueness", () => {
  it.fails("insert after the first of two (N29)", async () => {
    // N29: adding a milestone after one that isn't last gives two milestones
    // the same position.
    expect(false).toBe(true);
  });
});

// ── N31 · changing a milestone date updates both readers (PR7) ──────────

describe("G12 · milestone date consistency", () => {
  it.fails("change the date; both readers agree (N31)", async () => {
    // N31: changing a milestone's date leaves its old date on the entry.
    expect(false).toBe(true);
  });
});
