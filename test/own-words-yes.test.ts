/** #490: the yes check counts only the person's own words. Made-up text throughout. */
import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, testers, type Tester } from "../src/db/schema.js";
import { verifyQuotedYes, findQuotedYes, whatTheySaid } from "../src/planning/verify.js";

let db: Db;
let tester: Tester;
const now = new Date("2026-12-01T14:00:00Z");

beforeEach(async () => {
  ({ db } = await makeDb());
  const [t] = await db.insert(testers).values({
    phone: "+19085550100", name: "Alex", timeZone: "America/New_York", timeZoneStatus: "confirmed",
    phase: "onboarding", goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  tester = t!;
  await db.insert(plans).values({
    testerId: tester.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon"], proof: "photo", reason: "agreed",
  });
});

async function add(v: { content?: string | null; transcript?: string | null; mediaUrl?: string | null; mediaContentType?: string | null }) {
  const [m] = await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: v.content ?? null, transcript: v.transcript ?? null,
    mediaUrl: v.mediaUrl ?? null, mediaContentType: v.mediaContentType ?? null,
    createdAt: new Date("2026-12-01T13:50:00Z"),
  }).returning();
  return m!;
}
async function both(quote: string, id: string) {
  const v = await verifyQuotedYes(db, tester, quote, `m:${id.slice(0, 8)}`, now);
  const f = await findQuotedYes(db, tester, quote, now);
  return { v, f };
}

describe("#490 the yes check counts only their own words", () => {
  it("typed text counts", async () => {
    const m = await add({ content: "sounds good, I'm in" });
    const r = await both("I'm in", m.id);
    expect(r.v.ok).toBe(true); expect(r.f.ok).toBe(true);
  });
  it("a voice note's transcript counts", async () => {
    const m = await add({ transcript: "okay I'm in", mediaUrl: "https://x.test/a.caf", mediaContentType: "audio/x-caf" });
    const r = await both("I'm in", m.id);
    expect(r.v.ok).toBe(true); expect(r.f.ok).toBe(true);
  });
  it("a voice note with no content type counts via its extension", async () => {
    const m = await add({ transcript: "okay I'm in", mediaUrl: "https://x.test/a.m4a" });
    const r = await both("I'm in", m.id);
    expect(r.v.ok).toBe(true); expect(r.f.ok).toBe(true);
  });
  it("a transcript with no content type and no extension does not count (fails closed)", async () => {
    const m = await add({ transcript: "okay I'm in", mediaUrl: "https://x.test/blob" });
    const r = await both("I'm in", m.id);
    expect(r.v.ok).toBe(false); expect(r.f.ok).toBe(false);
  });
  it("a document's text does not count", async () => {
    const m = await add({ transcript: "agreed, I'm in", mediaUrl: "https://x.test/a.pdf", mediaContentType: "application/pdf" });
    const r = await both("I'm in", m.id);
    expect(r.v).toEqual({ ok: false, error: "NOT SAVED — that message has no text content" });
    expect(r.f).toEqual({ ok: false, error: "NOT SAVED — the quote was not found in any recent message from them" });
  });
  it("a document with no content type and a .pdf URL does not count", async () => {
    const m = await add({ transcript: "agreed, I'm in", mediaUrl: "https://x.test/a.pdf" });
    const r = await both("I'm in", m.id);
    expect(r.v.ok).toBe(false); expect(r.f.ok).toBe(false);
  });
  it("a video's account does not count", async () => {
    const m = await add({ transcript: "the person says I'm in", mediaUrl: "https://x.test/a.mp4", mediaContentType: "video/mp4" });
    const r = await both("I'm in", m.id);
    expect(r.v.ok).toBe(false); expect(r.f.ok).toBe(false);
  });
  it("typed text plus a document: the typed quote is found, the document-only quote is not", async () => {
    const m = await add({ content: "here you go, I'm in", transcript: "page one: sounds good", mediaUrl: "https://x.test/a.pdf", mediaContentType: "application/pdf" });
    const typed = await both("I'm in", m.id);
    expect(typed.v.ok).toBe(true); expect(typed.f.ok).toBe(true);
    const docOnly = await both("sounds good", m.id);
    expect(docOnly.v).toEqual({ ok: false, error: "NOT SAVED — the quote was not found in that message" });
    expect(docOnly.f.ok).toBe(false);
  });
  it("typed text plus a voice note: a quote in either part is found", async () => {
    const m = await add({ content: "listen to this", transcript: "yes let's go", mediaUrl: "https://x.test/a.caf", mediaContentType: "audio/x-caf" });
    expect((await both("listen to this", m.id)).f.ok).toBe(true);
    const r = await both("let's go", m.id);
    expect(r.v.ok).toBe(true); expect(r.f.ok).toBe(true);
  });
  it("whatTheySaid (used by the judge) still joins text and transcript for any media", () => {
    expect(whatTheySaid({ content: "look", transcript: "page one" })).toBe("look page one");
  });
});
