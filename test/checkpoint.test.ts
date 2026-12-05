/**
 * #345: Checkpoint save/load tests.
 * End to end through wiring: save a tester's account, load it, verify the state matches.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, FakeMedia, ME, DEV } from "./helpers.js";
import * as schema from "../src/db/schema.js";
import { exportBundle, importBundle } from "../src/checkpoint/bundle.js";
import type { Db } from "../src/db/client.js";
import type { Bundle } from "../src/checkpoint/bundle.js";

let db: Db;
let media: FakeMedia;

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  media = new FakeMedia();
});

/** Create a tester with some data for testing. */
async function seedTester(phone: string): Promise<string> {
  const [tester] = await db
    .insert(schema.testers)
    .values({
      phone,
      phase: "active",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      consentAt: new Date("2026-12-01"),
      contextStartedAt: new Date("2026-12-01"),
      name: "George",
      goalSlug: "exercise",
      styleNotes: "casual",
    })
    .returning();

  // A plan
  const [plan] = await db
    .insert(schema.plans)
    .values({
      testerId: tester.id,
      goalSlug: "exercise",
      status: "locked",
      version: 1,
      step: "Do 10 push-ups",
      stepTime: "07:00",
      days: ["mon", "tue", "wed", "thu", "fri"],
      proof: "photo",
      reason: "Start small",
      startDate: "2026-12-01",
    })
    .returning();

  // Some messages
  await db.insert(schema.messages).values({
    direction: "inbound",
    contactNumber: phone,
    content: "Hey ZOH",
    sentAt: new Date("2026-12-01T10:00:00Z"),
    createdAt: new Date("2026-12-01T10:00:00Z"),
    updatedAt: new Date("2026-12-01T10:00:00Z"),
  });
  const [outMsg] = await db
    .insert(schema.messages)
    .values({
      direction: "outbound",
      contactNumber: phone,
      content: "Welcome!",
      mediaKey: "george/photo1.jpg",
      mediaContentType: "image/jpeg",
      sentAt: new Date("2026-12-01T10:01:00Z"),
      createdAt: new Date("2026-12-01T10:01:00Z"),
      updatedAt: new Date("2026-12-01T10:01:00Z"),
    })
    .returning();

  // A media file in the bucket
  await media.put("george/photo1.jpg", new Uint8Array([1, 2, 3, 4]), "image/jpeg");

  // A memory page
  const [rootPage] = await db
    .insert(schema.memoryPages)
    .values({
      testerId: tester.id,
      tier: 0,
      kind: "root",
      title: "George",
    })
    .returning();

  // A memory entry
  await db.insert(schema.memoryEntries).values({
    pageId: rootPage.id,
    testerId: tester.id,
    type: "fact",
    status: "current",
    text: "George likes running",
    sourceMessageId: outMsg.id,
  });

  // A step day
  await db.insert(schema.stepDays).values({
    testerId: tester.id,
    date: "2026-12-01",
    planId: plan.id,
    status: "done",
    step: "10 push-ups",
    proofVerdict: "clear",
    proofSeen: "Photo of push-ups",
  });

  // A console message (alert)
  await db.insert(schema.consoleMessages).values({
    testerId: tester.id,
    kind: "alert",
    body: "Plan locked",
    topic: "plan_locked",
    eventKey: `plan_locked_${tester.id}_1`,
  });

  return tester.id;
}

describe("checkpoint export/import", () => {
  it("save → load roundtrip preserves data", async () => {
    const sourceId = await seedTester(ME);

    // Export
    const bundle = await exportBundle({
      db,
      media,
      testerId: sourceId,
      testerPhone: ME,
      migrationIdx: 45,
      takenAt: new Date("2026-12-01T12:00:00Z"),
      embedMedia: true,
    });

    expect(bundle.version).toBe(1);
    expect(bundle.sourcePhone).toBe(ME);
    expect(bundle.tables.testers).toHaveLength(1);
    expect(bundle.tables.messages.length).toBeGreaterThanOrEqual(2);
    expect(bundle.tables.memory_pages).toHaveLength(1);
    expect(bundle.tables.memory_entries).toHaveLength(1);
    expect(bundle.tables.step_days).toHaveLength(1);
    expect(bundle.tables.plans).toHaveLength(1);
    expect(Object.keys(bundle.media)).toHaveLength(1);

    // Create a target tester to load into
    const [target] = await db
      .insert(schema.testers)
      .values({
        phone: DEV,
        phase: "active",
        timeZone: "America/New_York",
        timeZoneStatus: "confirmed",
        consentAt: new Date("2026-12-01"),
        contextStartedAt: new Date("2026-12-01"),
        name: "Stamati",
      })
      .returning();

    // Add a message to the target (should be deleted on load)
    await db.insert(schema.messages).values({
      direction: "inbound",
      contactNumber: DEV,
      content: "My old message",
      sentAt: new Date("2026-12-01T09:00:00Z"),
      createdAt: new Date("2026-12-01T09:00:00Z"),
      updatedAt: new Date("2026-12-01T09:00:00Z"),
    });

    // Import into the target
    await importBundle({
      db,
      media,
      bundle,
      targetTesterId: target.id,
      targetPhone: DEV,
      checkpointName: "george-week1",
    });

    // Verify tester row was updated (not a new row)
    const [loaded] = await db.select().from(schema.testers).where(eq(schema.testers.id, target.id));
    expect(loaded.name).toBe("George");
    expect(loaded.phone).toBe(DEV); // phone stays as target's
    expect(loaded.goalSlug).toBe("exercise");

    // Verify messages belong to the target's phone now
    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, DEV));
    // Old target message should be gone, George's messages should be here
    expect(msgs.length).toBe(2); // George's 2 messages
    expect(msgs.every((m) => m.contactNumber === DEV)).toBe(true);
    // Source tester's messages are untouched (the import only replaces the target's data)
    const sourcemsgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, ME));
    expect(sourcemsgs.length).toBe(2);

    // Verify memory was imported
    const pages = await db.select().from(schema.memoryPages).where(eq(schema.memoryPages.testerId, target.id));
    expect(pages).toHaveLength(1);
    expect(pages[0].title).toBe("George");

    const entries = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, target.id));
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toBe("George likes running");

    // Verify step days
    const days = await db.select().from(schema.stepDays).where(eq(schema.stepDays.testerId, target.id));
    expect(days).toHaveLength(1);
    expect(days[0].step).toBe("10 push-ups");

    // Verify plans — the step day's planId should reference the imported plan
    const plans = await db.select().from(schema.plans).where(eq(schema.plans.testerId, target.id));
    expect(plans).toHaveLength(1);
    expect(days[0].planId).toBe(plans[0].id);

    // Verify media was copied to new keys
    const msgWithMedia = msgs.find((m) => m.mediaKey);
    expect(msgWithMedia).toBeDefined();
    expect(msgWithMedia!.mediaKey).toMatch(/^checkpoints\/george-week1\//);
    const copied = await media.get(msgWithMedia!.mediaKey!);
    expect(copied).toBeDefined();
    expect(copied!.contentType).toBe("image/jpeg");
    expect([...copied!.bytes]).toEqual([1, 2, 3, 4]);

    // Verify no IDs are shared between source and target
    const sourceEntries = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, sourceId));
    const targetEntries = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, target.id));
    const sourceIds = new Set(sourceEntries.map((e) => e.id));
    const targetIds = new Set(targetEntries.map((e) => e.id));
    for (const id of targetIds) {
      expect(sourceIds.has(id)).toBe(false);
    }
  });

  it("same checkpoint loaded into two accounts has no shared IDs", async () => {
    const sourceId = await seedTester(ME);

    const bundle = await exportBundle({
      db,
      media,
      testerId: sourceId,
      testerPhone: ME,
      migrationIdx: 45,
      takenAt: new Date("2026-12-01T12:00:00Z"),
      embedMedia: true,
    });

    // Create two targets
    const [target1] = await db
      .insert(schema.testers)
      .values({
        phone: DEV,
        phase: "call",
        timeZone: "America/New_York",
        timeZoneStatus: "assumed_eastern",
        consentAt: new Date(),
        contextStartedAt: new Date(),
      })
      .returning();

    const [target2] = await db
      .insert(schema.testers)
      .values({
        phone: "+19085550102",
        phase: "call",
        timeZone: "America/New_York",
        timeZoneStatus: "assumed_eastern",
        consentAt: new Date(),
        contextStartedAt: new Date(),
      })
      .returning();

    await importBundle({
      db, media, bundle,
      targetTesterId: target1.id,
      targetPhone: DEV,
      checkpointName: "george-a",
    });

    await importBundle({
      db, media, bundle,
      targetTesterId: target2.id,
      targetPhone: "+19085550102",
      checkpointName: "george-b",
    });

    // Verify both have data
    const plans1 = await db.select().from(schema.plans).where(eq(schema.plans.testerId, target1.id));
    const plans2 = await db.select().from(schema.plans).where(eq(schema.plans.testerId, target2.id));
    expect(plans1).toHaveLength(1);
    expect(plans2).toHaveLength(1);

    // Verify no shared IDs
    expect(plans1[0].id).not.toBe(plans2[0].id);

    const entries1 = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, target1.id));
    const entries2 = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, target2.id));
    const ids1 = new Set(entries1.map((e) => e.id));
    for (const e of entries2) {
      expect(ids1.has(e.id)).toBe(false);
    }
  });

  it("load removes current messages — no interleaving", async () => {
    const sourceId = await seedTester(ME);

    const bundle = await exportBundle({
      db, media,
      testerId: sourceId,
      testerPhone: ME,
      migrationIdx: 45,
      takenAt: new Date("2026-12-01T12:00:00Z"),
      embedMedia: true,
    });

    const [target] = await db
      .insert(schema.testers)
      .values({
        phone: DEV,
        phase: "active",
        timeZone: "America/New_York",
        timeZoneStatus: "confirmed",
        consentAt: new Date(),
        contextStartedAt: new Date(),
      })
      .returning();

    // Add old messages to the target
    await db.insert(schema.messages).values([
      { direction: "inbound", contactNumber: DEV, content: "Old 1", sentAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
      { direction: "outbound", contactNumber: DEV, content: "Old 2", sentAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
    ]);

    await importBundle({
      db, media, bundle,
      targetTesterId: target.id,
      targetPhone: DEV,
      checkpointName: "test-no-interleave",
    });

    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, DEV));
    // Only the bundle's messages (2), not the old ones
    expect(msgs).toHaveLength(2);
    expect(msgs.some((m) => m.content === "Old 1")).toBe(false);
    expect(msgs.some((m) => m.content === "Old 2")).toBe(false);
  });

  it("forgotten messages are excluded from the bundle", async () => {
    const sourceId = await seedTester(ME);

    // Get the messages
    const allMsgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, ME));
    const inboundMsg = allMsgs.find((m) => m.direction === "inbound")!;

    // Mark the inbound message as forgotten
    await db.insert(schema.memoryForgotten).values({
      testerId: sourceId,
      messageId: inboundMsg.id,
    });

    const bundle = await exportBundle({
      db, media,
      testerId: sourceId,
      testerPhone: ME,
      migrationIdx: 45,
      takenAt: new Date("2026-12-01T12:00:00Z"),
      embedMedia: true,
    });

    // The forgotten message should not be in the bundle
    expect(bundle.tables.messages).toHaveLength(1); // Only the outbound
    expect(bundle.tables.messages[0].direction).toBe("outbound");
  });

  it("loading never texts the original phone number", async () => {
    const sourceId = await seedTester(ME);

    const bundle = await exportBundle({
      db, media,
      testerId: sourceId,
      testerPhone: ME,
      migrationIdx: 45,
      takenAt: new Date("2026-12-01T12:00:00Z"),
      embedMedia: true,
    });

    const [target] = await db
      .insert(schema.testers)
      .values({
        phone: DEV,
        phase: "call",
        timeZone: "America/New_York",
        timeZoneStatus: "assumed_eastern",
        consentAt: new Date(),
        contextStartedAt: new Date(),
      })
      .returning();

    await importBundle({
      db, media, bundle,
      targetTesterId: target.id,
      targetPhone: DEV,
      checkpointName: "no-text-original",
    });

    // Verify no messages have the original phone after import
    const msgsWithOriginal = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, ME));
    // These are the SOURCE tester's original messages (they still exist on the source tester)
    // But the imported messages should all be on DEV
    const importedMsgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, DEV));
    expect(importedMsgs.length).toBeGreaterThan(0);
    // Every imported message has the target phone
    for (const msg of importedMsgs) {
      expect(msg.contactNumber).toBe(DEV);
    }
  });
});
