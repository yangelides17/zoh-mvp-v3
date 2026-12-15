/**
 * #345: Checkpoint save/load tests.
 * End to end through wiring: save a tester's account, load it, verify the state matches.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { makeDb, FakeMedia, ME, DEV } from "./helpers.js";
import * as schema from "../src/db/schema.js";
import { exportBundle, importBundle } from "../src/checkpoint/bundle.js";
import type { Db } from "../src/db/client.js";

let db: Db;
let media: FakeMedia;

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  media = new FakeMedia();
});

/** Create a tester with some data for testing. Returns the tester ID. */
async function seedTester(phone: string): Promise<string> {
  const [tester] = await db.insert(schema.testers).values({
    phone, phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed",
    consentAt: new Date("2026-12-01"), contextStartedAt: new Date("2026-12-01"),
    name: "George", goalSlug: "exercise", styleNotes: "casual",
  }).returning();
  const tid = tester!.id;

  const [plan] = await db.insert(schema.plans).values({
    testerId: tid, goalSlug: "exercise", status: "locked", version: 1,
    step: "Do 10 push-ups", stepTime: "07:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "Start small", startDate: "2026-12-01",
  }).returning();

  await db.insert(schema.messages).values({
    direction: "inbound", contactNumber: phone, content: "Hey ZOH",
    sentAt: new Date("2026-12-01T10:00:00Z"), createdAt: new Date("2026-12-01T10:00:00Z"), updatedAt: new Date("2026-12-01T10:00:00Z"),
  });
  const [outMsg] = await db.insert(schema.messages).values({
    direction: "outbound", contactNumber: phone, content: "Welcome!",
    mediaKey: "george/photo1.jpg", mediaContentType: "image/jpeg",
    sentAt: new Date("2026-12-01T10:01:00Z"), createdAt: new Date("2026-12-01T10:01:00Z"), updatedAt: new Date("2026-12-01T10:01:00Z"),
  }).returning();

  await media.put("george/photo1.jpg", new Uint8Array([1, 2, 3, 4]), "image/jpeg");

  const [rootPage] = await db.insert(schema.memoryPages).values({
    testerId: tid, tier: 0, kind: "root", title: "George",
  }).returning();

  await db.insert(schema.memoryEntries).values({
    pageId: rootPage!.id, testerId: tid, type: "fact", status: "current",
    text: "George likes running", sourceMessageId: outMsg!.id,
  });

  await db.insert(schema.stepDays).values({
    testerId: tid, date: "2026-12-01", planId: plan!.id, status: "done",
    step: "10 push-ups", proofVerdict: "clear", proofSeen: "Photo of push-ups",
  });

  await db.insert(schema.consoleMessages).values({
    testerId: tid, kind: "alert", body: "Plan locked", topic: "plan_locked",
    eventKey: `plan_locked_${tid}_1`,
  });

  return tid;
}

async function createTarget(phone: string): Promise<string> {
  const [t] = await db.insert(schema.testers).values({
    phone, phase: "call", timeZone: "America/New_York", timeZoneStatus: "assumed_eastern",
    consentAt: new Date(), contextStartedAt: new Date(),
  }).returning();
  return t!.id;
}

function makeBundle(testerId: string, phone: string) {
  return exportBundle({
    db, media, testerId, testerPhone: phone, migrationIdx: 45,
    takenAt: new Date("2026-12-01T12:00:00Z"), embedMedia: true,
  });
}

describe("checkpoint export/import", () => {
  it("save → load roundtrip preserves data", async () => {
    const sourceId = await seedTester(ME);
    const bundle = await makeBundle(sourceId, ME);

    expect(bundle.version).toBe(1);
    expect(bundle.tables.testers).toHaveLength(1);
    expect(bundle.tables.messages!.length).toBeGreaterThanOrEqual(2);
    expect(bundle.tables.memory_pages).toHaveLength(1);
    expect(Object.keys(bundle.media)).toHaveLength(1);

    const targetId = await createTarget(DEV);
    await importBundle({ db, media, bundle, targetTesterId: targetId, targetPhone: DEV, checkpointName: "george-week1" });

    // Tester row updated
    const [loaded] = await db.select().from(schema.testers).where(eq(schema.testers.id, targetId));
    expect(loaded!.name).toBe("George");
    expect(loaded!.phone).toBe(DEV);
    expect(loaded!.goalSlug).toBe("exercise");

    // Messages: target has George's, with target's phone
    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, DEV));
    expect(msgs).toHaveLength(2);
    expect(msgs.every((m) => m.contactNumber === DEV)).toBe(true);

    // Source tester's messages untouched
    const sourcemsgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, ME));
    expect(sourcemsgs).toHaveLength(2);

    // Memory
    const pages = await db.select().from(schema.memoryPages).where(eq(schema.memoryPages.testerId, targetId));
    expect(pages).toHaveLength(1);
    expect(pages[0]!.title).toBe("George");

    const entries = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, targetId));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.text).toBe("George likes running");

    // Step days + plan FK integrity
    const days = await db.select().from(schema.stepDays).where(eq(schema.stepDays.testerId, targetId));
    expect(days).toHaveLength(1);
    const plans = await db.select().from(schema.plans).where(eq(schema.plans.testerId, targetId));
    expect(plans).toHaveLength(1);
    expect(days[0]!.planId).toBe(plans[0]!.id);

    // Media copied to new keys
    const msgWithMedia = msgs.find((m) => m.mediaKey);
    expect(msgWithMedia).toBeDefined();
    expect(msgWithMedia!.mediaKey).toMatch(/^checkpoints\/george-week1\//);
    const copied = await media.get(msgWithMedia!.mediaKey!);
    expect(copied).toBeDefined();
    expect([...copied!.bytes]).toEqual([1, 2, 3, 4]);

    // No shared IDs between source and target
    const sourceEntries = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, sourceId));
    const targetEntries = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, targetId));
    const sourceIds = new Set(sourceEntries.map((e) => e.id));
    for (const e of targetEntries) expect(sourceIds.has(e.id)).toBe(false);
  });

  it("refs in briefs and entries resolve after load (ref-preserving IDs)", async () => {
    const sourceId = await seedTester(ME);

    // Get the memory page and entry IDs to build refs
    const [page] = await db.select().from(schema.memoryPages).where(eq(schema.memoryPages.testerId, sourceId));
    const [entry] = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, sourceId));
    const pageRef = `p:${page!.id.slice(0, 8)}`;
    const entryRef = `e:${entry!.id.slice(0, 8)}`;

    // Add a planner brief with refs
    await db.insert(schema.plannerBriefs).values({
      testerId: sourceId, at: new Date(), brief: `George runs daily (${entryRef}).`,
      refs: { "George runs daily": `${pageRef}, ${entryRef}` },
    });

    const bundle = await makeBundle(sourceId, ME);
    const targetId = await createTarget(DEV);
    await importBundle({ db, media, bundle, targetTesterId: targetId, targetPhone: DEV, checkpointName: "ref-test" });

    // The imported page and entry should have new IDs but the same 8-char prefix
    const [importedPage] = await db.select().from(schema.memoryPages).where(eq(schema.memoryPages.testerId, targetId));
    const [importedEntry] = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, targetId));
    expect(importedPage!.id.slice(0, 8)).toBe(page!.id.slice(0, 8));
    expect(importedEntry!.id.slice(0, 8)).toBe(entry!.id.slice(0, 8));
    // But full IDs are different
    expect(importedPage!.id).not.toBe(page!.id);
    expect(importedEntry!.id).not.toBe(entry!.id);

    // The brief's refs should still resolve through prefix lookup
    const [brief] = await db.select().from(schema.plannerBriefs).where(eq(schema.plannerBriefs.testerId, targetId));
    expect(brief).toBeDefined();
    expect(brief!.brief).toContain(entryRef);
    const briefRefs = brief!.refs as Record<string, string>;
    expect(briefRefs["George runs daily"]).toContain(pageRef);

    // Resolve the refs the way the coach does: id::text like 'prefix%'
    const pagePrefix = pageRef.replace("p:", "");
    const resolved = await db.select().from(schema.memoryPages)
      .where(sql`${schema.memoryPages.id}::text like ${`${pagePrefix}%`} and ${schema.memoryPages.testerId} = ${targetId}`);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.title).toBe("George");
  });

  it("two accounts from one checkpoint don't share full IDs despite same prefixes", async () => {
    const sourceId = await seedTester(ME);
    const bundle = await makeBundle(sourceId, ME);

    const t1 = await createTarget(DEV);
    const t2 = await createTarget("+19085550102");
    await importBundle({ db, media, bundle, targetTesterId: t1, targetPhone: DEV, checkpointName: "a" });
    await importBundle({ db, media, bundle, targetTesterId: t2, targetPhone: "+19085550102", checkpointName: "b" });

    // Same prefix but different full IDs
    const e1 = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, t1));
    const e2 = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, t2));
    expect(e1).toHaveLength(1);
    expect(e2).toHaveLength(1);
    expect(e1[0]!.id.slice(0, 8)).toBe(e2[0]!.id.slice(0, 8)); // same prefix
    expect(e1[0]!.id).not.toBe(e2[0]!.id); // different full ID
  });

  it("same checkpoint in two accounts has no shared IDs", async () => {
    const sourceId = await seedTester(ME);
    const bundle = await makeBundle(sourceId, ME);

    const t1 = await createTarget(DEV);
    const t2 = await createTarget("+19085550102");

    await importBundle({ db, media, bundle, targetTesterId: t1, targetPhone: DEV, checkpointName: "a" });
    await importBundle({ db, media, bundle, targetTesterId: t2, targetPhone: "+19085550102", checkpointName: "b" });

    const p1 = await db.select().from(schema.plans).where(eq(schema.plans.testerId, t1));
    const p2 = await db.select().from(schema.plans).where(eq(schema.plans.testerId, t2));
    expect(p1).toHaveLength(1);
    expect(p2).toHaveLength(1);
    expect(p1[0]!.id).not.toBe(p2[0]!.id);
  });

  it("load removes current messages — no interleaving", async () => {
    const sourceId = await seedTester(ME);
    const bundle = await makeBundle(sourceId, ME);
    const targetId = await createTarget(DEV);

    await db.insert(schema.messages).values([
      { direction: "inbound" as const, contactNumber: DEV, content: "Old 1", sentAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
      { direction: "outbound" as const, contactNumber: DEV, content: "Old 2", sentAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
    ]);

    await importBundle({ db, media, bundle, targetTesterId: targetId, targetPhone: DEV, checkpointName: "no-interleave" });

    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, DEV));
    expect(msgs).toHaveLength(2);
    expect(msgs.some((m) => m.content === "Old 1")).toBe(false);
  });

  it("forgotten messages excluded from bundle", async () => {
    const sourceId = await seedTester(ME);

    const allMsgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, ME));
    const inbound = allMsgs.find((m) => m.direction === "inbound")!;

    await db.insert(schema.memoryForgotten).values({ testerId: sourceId, messageId: inbound.id });

    const bundle = await makeBundle(sourceId, ME);
    expect(bundle.tables.messages).toHaveLength(1);
    expect(bundle.tables.messages![0]!.direction).toBe("outbound");
  });

  it("loading never uses the original phone number", async () => {
    const sourceId = await seedTester(ME);
    const bundle = await makeBundle(sourceId, ME);
    const targetId = await createTarget(DEV);

    await importBundle({ db, media, bundle, targetTesterId: targetId, targetPhone: DEV, checkpointName: "phone-test" });

    const imported = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, DEV));
    expect(imported.length).toBeGreaterThan(0);
    for (const msg of imported) expect(msg.contactNumber).toBe(DEV);
  });

  it("self-referencing FKs survive save → load (in_reply_to, parent pages, replaced entries)", async () => {
    // Build an account with every kind of self-reference
    const [tester] = await db.insert(schema.testers).values({
      phone: ME, phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed",
      consentAt: new Date("2026-12-01"), contextStartedAt: new Date("2026-12-01"),
      name: "SelfRef", goalSlug: "exercise", styleNotes: "casual",
    }).returning();
    const tid = tester!.id;

    // messages.in_reply_to: an inbound and an outbound that replies to it
    const [inMsg] = await db.insert(schema.messages).values({
      direction: "inbound", contactNumber: ME, content: "Hello",
      sentAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    }).returning();
    const [outMsg] = await db.insert(schema.messages).values({
      direction: "outbound", contactNumber: ME, content: "Hi back",
      inReplyTo: inMsg!.id,
      sentAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    }).returning();

    // memory_pages.parent_id: a root page and a child page under it
    const [rootPage] = await db.insert(schema.memoryPages).values({
      testerId: tid, tier: 0, kind: "root", title: "Root",
    }).returning();
    const [childPage] = await db.insert(schema.memoryPages).values({
      testerId: tid, tier: 1, kind: "person", title: "Child", parentId: rootPage!.id,
    }).returning();

    // memory_entries.replaces_id: an entry and its replacement
    const [origEntry] = await db.insert(schema.memoryEntries).values({
      pageId: rootPage!.id, testerId: tid, type: "fact", status: "expired",
      text: "Old fact", sourceMessageId: inMsg!.id,
    }).returning();
    const [newEntry] = await db.insert(schema.memoryEntries).values({
      pageId: rootPage!.id, testerId: tid, type: "fact", status: "current",
      text: "New fact", sourceMessageId: inMsg!.id, replacesId: origEntry!.id,
    }).returning();

    // Export and import into the same account
    const bundle = await exportBundle({
      db, media, testerId: tid, testerPhone: ME, migrationIdx: 46,
      takenAt: new Date(), embedMedia: true,
    });
    await importBundle({ db, media, bundle, targetTesterId: tid, targetPhone: ME, checkpointName: "selfref" });

    // Verify: in_reply_to still points within the loaded messages
    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, ME));
    const reply = msgs.find((m) => m.inReplyTo !== null);
    expect(reply).toBeDefined();
    const replyTarget = msgs.find((m) => m.id === reply!.inReplyTo);
    expect(replyTarget).toBeDefined();
    expect(replyTarget!.content).toBe("Hello");

    // Verify: parent_id still points within the loaded pages
    const pages = await db.select().from(schema.memoryPages).where(eq(schema.memoryPages.testerId, tid));
    const child = pages.find((p) => p.parentId !== null);
    expect(child).toBeDefined();
    const parent = pages.find((p) => p.id === child!.parentId);
    expect(parent).toBeDefined();
    expect(parent!.title).toBe("Root");

    // Verify: replaces_id still points within the loaded entries
    const entries = await db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, tid));
    const replacement = entries.find((e) => e.replacesId !== null);
    expect(replacement).toBeDefined();
    const replaced = entries.find((e) => e.id === replacement!.replacesId);
    expect(replaced).toBeDefined();
    expect(replaced!.text).toBe("Old fact");

    // Now import into a SECOND account — references stay internal
    const [t2] = await db.insert(schema.testers).values({
      phone: DEV, phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed",
      consentAt: new Date(), contextStartedAt: new Date(),
    }).returning();
    await importBundle({ db, media, bundle, targetTesterId: t2!.id, targetPhone: DEV, checkpointName: "selfref2" });

    const msgs2 = await db.select().from(schema.messages).where(eq(schema.messages.contactNumber, DEV));
    const reply2 = msgs2.find((m) => m.inReplyTo !== null);
    expect(reply2).toBeDefined();
    // The reference must point to a message in THIS account, not the first
    const target2 = msgs2.find((m) => m.id === reply2!.inReplyTo);
    expect(target2).toBeDefined();
    // And must not point to any message in the first account
    const firstAccountMsgIds = new Set(msgs.map((m) => m.id));
    expect(firstAccountMsgIds.has(reply2!.inReplyTo!)).toBe(false);
  });

  it("text[] columns (serves_commitments, verdict_log_ids) survive roundtrip", async () => {
    // Seed a tester "Alex" with accountability rows that have text[] columns.
    const [alex] = await db.insert(schema.testers).values({
      phone: ME, phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed",
      consentAt: new Date("2026-12-01"), contextStartedAt: new Date("2026-12-01"),
      name: "Alex",
    }).returning();
    const tid = alex!.id;

    const [rootPage] = await db.insert(schema.memoryPages).values({
      testerId: tid, tier: 0, kind: "root", title: "Alex",
    }).returning();
    const [goalPage] = await db.insert(schema.memoryPages).values({
      testerId: tid, tier: 1, kind: "goal", title: "Exercise daily", parentId: rootPage!.id,
    }).returning();

    // Rhythm entry with serves_commitments (text[]) — no commitmentId FK to avoid
    // the deferred-FK update issue on memory_entry_accountability (PK is entry_id, not id).
    const [rhythm] = await db.insert(schema.memoryEntries).values({
      pageId: goalPage!.id, testerId: tid, type: "rhythm", status: "open",
      text: "every weekday around 07:00", origin: "stated",
    }).returning();
    const fakeCommitId = "aaaa1111-0000-4000-8000-000000000001";
    await db.insert(schema.memoryEntryAccountability).values({
      entryId: rhythm!.id, testerId: tid,
      servesCommitments: [fakeCommitId],
    });

    // Judgment entry with verdict_log_ids (text[]) — same approach, no deferred FKs.
    const [judgment] = await db.insert(schema.memoryEntries).values({
      pageId: goalPage!.id, testerId: tid, type: "judgment", status: "current",
      text: "kept: ran 2.5 miles", origin: "stated",
    }).returning();
    const fakeLogId = "bbbb2222-0000-4000-8000-000000000002";
    await db.insert(schema.memoryEntryAccountability).values({
      entryId: judgment!.id, testerId: tid,
      verdict: "kept", verdictReason: "ran 2.5 miles",
      verdictLogIds: [fakeLogId], judgedBy: "coach",
    });

    // Export
    const bundle = await exportBundle({
      db, media, testerId: tid, testerPhone: ME, migrationIdx: 50,
      takenAt: new Date("2026-12-10T12:00:00Z"), embedMedia: true,
    });

    // Import into a fresh tester
    const targetId = await createTarget(DEV);
    await importBundle({ db, media, bundle, targetTesterId: targetId, targetPhone: DEV, checkpointName: "text-arr" });

    // Verify: rhythm's serves_commitments is a real array, not null
    const importedRhythms = await db.select().from(schema.memoryEntries)
      .where(and(eq(schema.memoryEntries.testerId, targetId), eq(schema.memoryEntries.type, "rhythm")));
    expect(importedRhythms).toHaveLength(1);
    const [rhythmDetail] = await db.select().from(schema.memoryEntryAccountability)
      .where(eq(schema.memoryEntryAccountability.entryId, importedRhythms[0]!.id));
    expect(rhythmDetail!.servesCommitments).toBeInstanceOf(Array);
    expect(rhythmDetail!.servesCommitments).toHaveLength(1);

    // Verify: judgment's verdict_log_ids is a real array, not null
    const importedJudgments = await db.select().from(schema.memoryEntries)
      .where(and(eq(schema.memoryEntries.testerId, targetId), eq(schema.memoryEntries.type, "judgment")));
    expect(importedJudgments).toHaveLength(1);
    const [judgmentDetail] = await db.select().from(schema.memoryEntryAccountability)
      .where(eq(schema.memoryEntryAccountability.entryId, importedJudgments[0]!.id));
    expect(judgmentDetail!.verdictLogIds).toBeInstanceOf(Array);
    expect(judgmentDetail!.verdictLogIds).toHaveLength(1);
  });
});
