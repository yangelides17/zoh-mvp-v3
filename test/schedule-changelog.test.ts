import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { memoryChanges, memoryEntries, memoryPages, messages, testers } from "../src/db/schema.js";
import { addEntry, closeEntry, correctEntry, createPage, replaceEntry, ensureRequiredPages } from "../src/memory/store.js";
import { eq } from "drizzle-orm";

let db: Db;
let testerId: string;
let rootPageId: string;
let messageId: string;
const TZ = "America/New_York";
const now = new Date("2026-12-01T10:00:00Z");

beforeEach(async () => {
  ({ db } = await makeDb());
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    timeZone: TZ,
    timeZoneStatus: "confirmed",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  testerId = t!.id;

  const { root } = await ensureRequiredPages(db, t!, now);
  rootPageId = root.id;

  const [msg] = await db.insert(messages).values({
    direction: "inbound",
    contactNumber: "+19085550100",
    content: "hello",
    createdAt: now,
    updatedAt: now,
  }).returning();
  messageId = msg!.id;
});

describe("memory_changes from store writes", () => {
  it("records 'added' when addEntry is called with changelog", async () => {
    await addEntry(db, {
      pageId: rootPageId,
      testerId,
      type: "fact",
      text: "He works at a startup",
      sourceMessageId: messageId,
    }, now, { timeZone: TZ });

    const changes = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changes.length).toBe(1);
    expect(changes[0]!.kind).toBe("added");
    expect(changes[0]!.summary).toContain("startup");
  });

  it("records 'replaced' when replaceEntry is called with changelog", async () => {
    const entry = await addEntry(db, {
      pageId: rootPageId,
      testerId,
      type: "fact",
      text: "He works at a startup",
      sourceMessageId: messageId,
    }, now);

    await replaceEntry(db, entry, {
      pageId: rootPageId,
      testerId,
      type: "fact",
      text: "He works at Google now",
      sourceMessageId: messageId,
    }, now, { timeZone: TZ });

    const changes = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changes.length).toBe(1); // only the replace, not the add (no changelog on first add)
    expect(changes[0]!.kind).toBe("replaced");
    expect(changes[0]!.summary).toContain("Google");
  });

  it("records 'closed' when closeEntry is called with changelog", async () => {
    const entry = await addEntry(db, {
      pageId: rootPageId,
      testerId,
      type: "todo",
      text: "Buy running shoes",
      when: "2026-12-05",
      sourceMessageId: messageId,
    }, now);

    const result = await closeEntry(db, entry, "done", now, { timeZone: TZ });
    expect(result.ok).toBe(true);

    const changes = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changes.length).toBe(1);
    expect(changes[0]!.kind).toBe("closed");
    expect(changes[0]!.summary).toContain("done");
  });

  it("records 'corrected' when correctEntry is called with changelog", async () => {
    const entry = await addEntry(db, {
      pageId: rootPageId,
      testerId,
      type: "fact",
      text: "Her name is Ana",
      sourceMessageId: messageId,
    }, now);

    await correctEntry(db, entry, { text: "Her name is Anna" }, now, { timeZone: TZ });

    const changes = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changes.length).toBe(1);
    expect(changes[0]!.kind).toBe("corrected");
    expect(changes[0]!.summary).toContain("Anna");
  });

  it("records 'page_created' when createPage is called with changelog", async () => {
    const result = await createPage(db, testerId, {
      kind: "person",
      title: "Ana (his sister)",
      parentId: (await db.select().from(memoryPages).where(eq(memoryPages.kind, "people")))[0]!.id,
    }, now, { timeZone: TZ });
    expect(result.ok).toBe(true);

    const changes = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changes.length).toBe(1);
    expect(changes[0]!.kind).toBe("page_created");
    expect(changes[0]!.summary).toContain("Ana");
  });

  it("records no changelog when called without the changelog parameter", async () => {
    await addEntry(db, {
      pageId: rootPageId,
      testerId,
      type: "fact",
      text: "No changelog for this one",
      sourceMessageId: messageId,
    }, now); // no changelog parameter

    const changes = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changes.length).toBe(0);
  });
});
