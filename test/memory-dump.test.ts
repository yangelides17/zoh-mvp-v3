import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import { messages, testers, type Message, type Tester } from "../src/db/schema.js";
import { addEntry, ensureRequiredPages, replaceEntry, entryRef, messageRef } from "../src/memory/store.js";
import { renderMemory } from "../src/memory/writer.js";
import { zonedTime } from "../src/time.js";
import { makeDb } from "./helpers.js";

const TZ = "America/New_York";
const PHONE = "+19085550100";
const at = zonedTime("2025-10-07", "03:00", TZ);

let db: Db;
let tester: Tester;
let msgId: string;

async function makeTester(): Promise<Tester> {
  const [t] = await db
    .insert(testers)
    .values({
      phone: PHONE, name: "Sam", phase: "active", timeZone: TZ,
      timeZoneStatus: "confirmed", consentAt: at, contextStartedAt: at,
    })
    .returning();
  return t!;
}

async function say(content: string): Promise<Message> {
  const [m] = await db
    .insert(messages)
    .values({ direction: "inbound", contactNumber: PHONE, content, sentAt: at, createdAt: at })
    .returning();
  return m!;
}

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  tester = await makeTester();
  const m = await say("Hello world");
  msgId = m.id;
});

describe("memory:dump rendering (#409)", () => {
  it("shows source refs on entries in dump mode", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Works at a hospital", sourceMessageId: msgId,
    }, at);

    const dump = await renderMemory(db, tester, { dump: true });
    // Dump includes source ref on the entry
    expect(dump).toContain("[source: " + messageRef(msgId) + "]");
    expect(dump).toContain("Works at a hospital");
  });

  it("shows full history with sources in dump mode", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const original = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Lives in Brooklyn", sourceMessageId: msgId,
    }, at);
    const m2 = await say("Moved to Queens");
    await replaceEntry(db, original, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Lives in Queens", sourceMessageId: m2.id,
    }, at);

    const dump = await renderMemory(db, tester, { dump: true });
    // History section shows the full old entry text and source, not truncated
    expect(dump).toContain("History:");
    expect(dump).toContain("Lives in Brooklyn");
    expect(dump).toContain("[source: " + messageRef(msgId) + "]");
    // The current entry shows its source
    expect(dump).toContain("Lives in Queens");
    expect(dump).toContain("[source: " + messageRef(m2.id) + "]");
  });

  it("non-dump mode does not show sources and truncates history", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const original = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "A very long fact that describes something in great detail about the tester's life circumstances",
      sourceMessageId: msgId,
    }, at);
    const m2 = await say("update");
    await replaceEntry(db, original, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Updated fact", sourceMessageId: m2.id,
    }, at);

    const normal = await renderMemory(db, tester);
    // No [source: ...] in normal mode
    expect(normal).not.toContain("[source:");
    // History is on one line, truncated
    expect(normal).toContain("History (1 entries):");
    expect(normal).not.toContain("History:");
  });

  it("works on a tester with no memory (old-code data)", async () => {
    // A tester with no pages or entries — dump should still work
    const dump = await renderMemory(db, tester, { dump: true });
    // Should produce some output (even if just empty sections)
    expect(typeof dump).toBe("string");
  });

  it("shows call source when entry cites an onboarding call", async () => {
    const { onboardingCalls } = await import("../src/db/schema.js");
    const [call] = await db.insert(onboardingCalls).values({
      testerId: tester.id,
    }).returning();

    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Wants to run a 5K", sourceCallId: call!.id,
    }, at);

    const dump = await renderMemory(db, tester, { dump: true });
    expect(dump).toContain("[source: call:" + call!.id.slice(0, 8) + "]");
  });
});
