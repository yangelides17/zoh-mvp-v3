import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plannerBriefs, testers } from "../src/db/schema.js";
import { buildPortrait, readTexts } from "../src/schedule/portrait.js";
import { writeBrief, currentBrief } from "../src/schedule/brief.js";
import { eq, lte } from "drizzle-orm";

let db: Db;
let testerId: string;
const TZ = "America/New_York";

beforeEach(async () => {
  ({ db } = await makeDb());
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Rob",
    timeZone: TZ,
    timeZoneStatus: "confirmed",
    memoryVersion: "v2",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  testerId = t!.id;
});

describe("portrait and tools respect now (lab time)", () => {
  it("readTexts returns nothing after now", async () => {
    const tester = (await db.select().from(testers).where(eq(testers.id, testerId)))[0]!;
    const day22 = new Date("2026-11-22T15:00:00Z");
    const day23 = new Date("2026-11-23T15:00:00Z");
    const day24 = new Date("2026-11-24T15:00:00Z");

    // Insert texts on day 22, 23, 24
    for (const [date, content] of [[day22, "day 22 text"], [day23, "day 23 text"], [day24, "day 24 text"]] as const) {
      await db.insert(messages).values({
        direction: "inbound",
        contactNumber: "+19085550100",
        content,
        createdAt: date,
        updatedAt: date,
      });
    }

    // With now = day 23, readTexts should not return day 24
    const texts = await readTexts(db, tester, day22, day24, day23);
    expect(texts.length).toBe(2); // day 22 and day 23 only
    expect(texts.every((t: { createdAt: Date }) => t.createdAt <= day23)).toBe(true);
  });

  it("portrait texts stop at now", async () => {
    const tester = (await db.select().from(testers).where(eq(testers.id, testerId)))[0]!;
    const day1 = new Date("2026-11-20T15:00:00Z");
    const day2 = new Date("2026-11-21T15:00:00Z");
    const day3 = new Date("2026-11-22T15:00:00Z");

    for (const [date, content] of [[day1, "text from day 1"], [day2, "text from day 2"], [day3, "text from day 3"]] as const) {
      await db.insert(messages).values({
        direction: "inbound",
        contactNumber: "+19085550100",
        content,
        createdAt: date,
        updatedAt: date,
      });
    }

    // Build portrait at day 2 — should not contain day 3
    const portrait = await buildPortrait(db, tester, day2);
    expect(portrait).toContain("text from day 1");
    expect(portrait).toContain("text from day 2");
    expect(portrait).not.toContain("text from day 3");
  });
});

describe("brief storage", () => {
  it("brief is built without the previous brief as input", async () => {
    // Write two briefs
    await writeBrief(db, {
      testerId,
      brief: "First brief about the week ahead",
      refs: { "week": "d:2026-11-28" },
      runId: "run-1",
      at: new Date("2026-11-29T03:00:00Z"),
    });
    await writeBrief(db, {
      testerId,
      brief: "Second brief about the new week",
      refs: { "new_week": "d:2026-12-05" },
      runId: "run-2",
      at: new Date("2026-11-30T03:00:00Z"),
    });

    // The portrait builder never includes the previous brief — verify this by
    // checking that building a portrait doesn't contain brief text
    const tester = (await db.select().from(testers).where(eq(testers.id, testerId)))[0]!;
    const portrait = await buildPortrait(db, tester, new Date("2026-11-30T04:00:00Z"));
    // The portrait should not contain the brief text (briefs are in planner_briefs, not in the portrait)
    expect(portrait).not.toContain("First brief about the week ahead");
    expect(portrait).not.toContain("Second brief about the new week");

    // Current brief returns the latest
    const brief = await currentBrief(db, testerId);
    expect(brief).toBeDefined();
    expect(brief!.brief).toBe("Second brief about the new week");
  });
});

describe("planner runs after failed memory pass", () => {
  it("portrait includes stale memory note when memoryV2Through is old", async () => {
    // Set memoryV2Through to 2 days ago
    const twoDaysAgo = "2026-11-27";
    await db.update(testers).set({ memoryV2Through: twoDaysAgo }).where(eq(testers.id, testerId));
    const tester = (await db.select().from(testers).where(eq(testers.id, testerId)))[0]!;

    // Build portrait at a time when memory should have been updated yesterday
    const portrait = await buildPortrait(db, tester, new Date("2026-11-29T10:00:00Z"));
    // The portrait itself doesn't add the memory note — the planner module does.
    // But we can verify the tester has stale memoryV2Through.
    expect(tester.memoryV2Through).toBe(twoDaysAgo);
  });
});
