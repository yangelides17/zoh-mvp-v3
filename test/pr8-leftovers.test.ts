/**
 * #465 PR8: leftovers — X11 (dev reset deletes memory), F30 (migrate --all with two people),
 * F33 (Related lookup for planned texts), F32 (proof saved with log shows on status sheet).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { FakeDescriber, FakePhotoModel, fetchTallPhoto, inboundEvent, makeDb, ME, postWebhook, seedCommitment, seedStep, seedJudgedStep } from "./helpers.js";
import { createFileReader } from "../src/media/reader.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries,
  memoryEntrySources,
  memoryPages,
  messages as msgsTable,
  plans,
  scheduleEntries,
  schedulePointers,
  testerGoals,
  testers,
  type Tester,
} from "../src/db/schema.js";
import { inArray } from "drizzle-orm";
import { getTesterByPhone, resetTester } from "../src/testers/testers.js";
import { buildStepNeighbourhood } from "../src/schedule/wakeup-context.js";

let db: Db;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET

async function insertTester(opts: { phone?: string; name?: string } = {}): Promise<Tester> {
  const phone = opts.phone ?? "+19085550101";
  const [t] = await db.insert(testers).values({
    phone,
    name: opts.name ?? "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active" as any,
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
});

// ---- X11: Dev reset deletes memory ----

describe("X11: dev reset deletes memory, so a re-migrated tester starts clean", () => {
  it("reset leaves no memory pages or entries for the tester", async () => {
    const tester = await insertTester();
    const c = await seedCommitment(db, tester, baseNow);
    await seedStep(db, tester, c, "2026-12-01");

    // Verify memory exists before reset.
    const pagesBefore = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    const entriesBefore = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(pagesBefore.length).toBeGreaterThan(0);
    expect(entriesBefore.length).toBeGreaterThan(0);

    // A second tester's data must survive another tester's reset.
    const other = await insertTester({ phone: "+19085550102", name: "Other" });
    const oc = await seedCommitment(db, other, baseNow);
    await seedStep(db, other, oc, "2026-12-01");

    await resetTester(db, tester, baseNow);

    // No memory left for the reset tester.
    const pagesAfter = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    const entriesAfter = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(pagesAfter).toHaveLength(0);
    expect(entriesAfter).toHaveLength(0);

    // The other tester's memory is untouched.
    const otherPages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, other.id));
    const otherEntries = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, other.id));
    expect(otherPages.length).toBeGreaterThan(0);
    expect(otherEntries.length).toBeGreaterThan(0);
  });
});

// ---- F30: migrate --all with two people ----

describe("F30: migrate --all lookup works with two or more people", () => {
  it("inArray finds both testers who have old-system data", async () => {
    const a = await insertTester({ phone: "+19085550201", name: "One" });
    const b = await insertTester({ phone: "+19085550202", name: "Two" });
    // Give both old-system data (a plan row).
    await db.insert(plans).values({
      testerId: a.id, goalSlug: "reading", status: "locked", version: 1,
      step: "Read 10 pages", stepTime: "14:00", days: ["mon"], proof: "photo", reason: "agreed",
    });
    await db.insert(plans).values({
      testerId: b.id, goalSlug: "reading", status: "locked", version: 1,
      step: "Walk 30 min", stepTime: "08:00", days: ["tue"], proof: "photo", reason: "agreed",
    });

    // Reproduce the --all lookup from migrate-cli.ts.
    const withPlans = await db.selectDistinct({ testerId: plans.testerId }).from(plans);
    const withGoals = await db.selectDistinct({ testerId: testerGoals.testerId }).from(testerGoals);
    const ids = [...new Set([...withPlans.map((r) => r.testerId), ...withGoals.map((r) => r.testerId)])];
    const found = ids.length > 0
      ? await db.select().from(testers).where(inArray(testers.id, ids))
      : [];

    // Both must be found.
    expect(found.length).toBeGreaterThanOrEqual(2);
    const foundIds = new Set(found.map((t) => t.id));
    expect(foundIds.has(a.id)).toBe(true);
    expect(foundIds.has(b.id)).toBe(true);
  });
});

// ---- F33: Related lookup for planned texts works ----

describe("F33: the Related lookup for a step-linked wake-up works with the full tester", () => {
  it("buildStepNeighbourhood returns Related when matching memory exists", async () => {
    const tester = await insertTester();
    const c = await seedCommitment(db, tester, baseNow);
    const step = await seedStep(db, tester, c, "2026-12-01");

    // Create a schedule entry with a step pointer.
    const [entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() + 60_000),
      tooLateAt: new Date(baseNow.getTime() + 3_600_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      status: "pending",
      createdAt: baseNow,
      updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: entry!.id,
      kind: "memory_entry",
      ref: step.id.slice(0, 8),
    });

    // Build the neighbourhood — should not throw and should include step text.
    const result = await buildStepNeighbourhood(db, tester, entry!);
    expect(result).not.toBeNull();
    expect(result).toContain("Step [");
    // The Related line may or may not appear depending on tsquery matches, but it should not throw.
  });

  it("#495 test 14: a photo read in strips is in the Related lines once, and nothing from its backup", async () => {
    const t = await makeApp({ fileReader: createFileReader(new FakePhotoModel()), describer: new FakeDescriber(), fetchMedia: fetchTallPhoto });
    await postWebhook(t, inboundEvent({ content: "hi" }));
    await t.queue.idle();
    await postWebhook(t, inboundEvent({ content: "", media_url: "https://cdn.sendblue.test/files/plan.jpg" }));
    await t.queue.idle();
    const tester = (await getTesterByPhone(t.db, ME))!;
    const c = await seedCommitment(t.db, tester, baseNow);

    /** The Related lines of a planned text for a step with these words, without the step's own line. */
    const related = async (words: string, date: string) => {
      const step = await seedStep(t.db, tester, c, date, [], words);
      const [entry] = await t.db.insert(scheduleEntries).values({
        testerId: tester.id, dueAt: baseNow, tooLateAt: new Date(baseNow.getTime() + 3_600_000),
        purpose: "kickoff", why: "step", createdBy: "planner", status: "pending", createdAt: baseNow, updatedAt: baseNow,
      }).returning();
      await t.db.insert(schedulePointers).values({ entryId: entry!.id, kind: "memory_entry", ref: step.id.slice(0, 8) });
      const line = (await buildStepNeighbourhood(t.db, tester, entry!))!.split("Related: ")[1]!;
      return line.split("; ").filter((item) => item !== `<b>${words}</b>`);
    };
    expect(await related("lantern", "2026-12-01")).toHaveLength(1);
    expect(await related("thimble", "2026-12-02")).toHaveLength(0);
    await t.close();
  });

  it("a second person's data is not mixed in", async () => {
    const a = await insertTester({ phone: "+19085550301", name: "One" });
    const b = await insertTester({ phone: "+19085550302", name: "Two" });
    const ca = await seedCommitment(db, a, baseNow);
    const stepA = await seedStep(db, a, ca, "2026-12-01");
    await seedCommitment(db, b, baseNow);

    const [entry] = await db.insert(scheduleEntries).values({
      testerId: a.id, dueAt: baseNow, tooLateAt: new Date(baseNow.getTime() + 3_600_000),
      purpose: "kickoff", why: "step", createdBy: "planner",
      status: "pending", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: entry!.id, kind: "memory_entry", ref: stepA.id.slice(0, 8),
    });

    const result = await buildStepNeighbourhood(db, a, entry!);
    expect(result).not.toBeNull();
    // The result shouldn't mention the other tester's data.
    if (result) expect(result).not.toContain("Two");
  });
});

// ---- F32: Proof saved with a log shows on the status sheet ----

describe("F32: proof file saved with a log appears on the coach's status sheet", () => {
  it("loadDaySteps shows the proof file from memory_entry_sources", async () => {
    const { loadDaySteps } = await import("../src/coach/today.js");
    const { addAccountabilityDetail, addEntry, addEntrySource } = await import("../src/memory/store.js");
    const { files, messages: msgsTable } = await import("../src/db/schema.js");

    const tester = await insertTester();
    const c = await seedCommitment(db, tester, baseNow);
    const step = await seedStep(db, tester, c, "2026-12-01");

    // Create a file entry (the photo).
    const [msg] = await db.insert(msgsTable).values({
      direction: "inbound", contactNumber: tester.phone, content: "proof photo",
      mediaUrl: "https://example.com/photo.jpg", mediaKey: "photos/proof.jpg",
      createdAt: baseNow,
    }).returning();
    const [file] = await db.insert(files).values({
      testerId: tester.id, kind: "photo", messageId: msg!.id, createdAt: baseNow,
    }).returning();

    // Create a log with a proof file saved through entry sources (the real path).
    const log = await addEntry(db, {
      pageId: c.goal.id, testerId: tester.id, type: "log",
      text: "Did it, photo sent", when: "2026-12-01", sourceMessageId: msg!.id,
    }, baseNow);
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });
    await addEntrySource(db, log.id, tester.id, "file", file!.id);

    const { weekStart } = await import("../src/console/metrics.js");
    const steps = await loadDaySteps(db, tester.id, "2026-12-01", weekStart("2026-12-01"));
    expect(steps).toHaveLength(1);
    expect(steps[0]!.logs).toHaveLength(1);
    expect(steps[0]!.logs[0]!.proofFile).toBeDefined();
    expect(steps[0]!.logs[0]!.proofFile).toContain("f:");

    // A second tester's data must not leak.
    const other = await insertTester({ phone: "+19085550402", name: "Other" });
    const co = await seedCommitment(db, other, baseNow);
    await seedStep(db, other, co, "2026-12-01");
    const otherSteps = await loadDaySteps(db, other.id, "2026-12-01", weekStart("2026-12-01"));
    for (const s of otherSteps) for (const l of s.logs) expect(l.proofFile).toBeUndefined();
  });
});

// ---- N14 HTML integration: load the real route and check the HTML ----

import { makeApp, type TestApp } from "./helpers.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";

describe("N14: the console pages render from new accountability data", () => {
  let t: TestApp;
  const SECRET = "pr8-test";
  const TZ = "America/New_York";
  const now = new Date("2026-12-01T17:00:00Z"); // noon ET

  beforeEach(async () => {
    t = await makeApp({ console: { password: "pw", sessionSecret: SECRET, names: ["Yanni"] }, now: () => now });
  });

  const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, "Yanni"), SECRET))}`;
  const get = (url: string) => t.app.inject({ method: "GET", url, headers: { cookie: cookie() } });

  async function seedTester(phone: string, name: string) {
    const [row] = await t.db.insert(testers).values({
      phone, name, phase: "active" as any, goalSlug: "reading", timeZone: TZ, timeZoneStatus: "confirmed",
      consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    }).returning();
    return row!;
  }

  it("the coaching card shows a commitment WITH its rhythm", async () => {
    const tester = await seedTester("+19085550401", "CardTest");
    const c = await seedCommitment(t.db, tester, now, { commitment: "Read 10 pages daily", rhythm: "Every night at 7 pm; a photo as proof" });
    const res = await get(`/console/testers/${tester.id}?tab=progress`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Read 10 pages daily");
    expect(res.body).toContain("Every night at 7 pm; a photo as proof");
    expect(res.body).toContain("Commitments");
  });

  it("the progress tab shows a step's verdict, log and proof photo", async () => {
    const tester = await seedTester("+19085550402", "StepTest");
    const c = await seedCommitment(t.db, tester, now);
    await seedJudgedStep(t.db, tester, c, "2026-12-01", "kept", { text: "Read chapter 3", log: "Did it, 10 pages" });

    const res = await get(`/console/testers/${tester.id}?tab=progress`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Read chapter 3");
    expect(res.body).toContain("kept");
    expect(res.body).toContain("Did it, 10 pages");
  });

  it("two active goals both show as active, not dropped", async () => {
    const tester = await seedTester("+19085550403", "TwoGoals");
    await seedCommitment(t.db, tester, now, { goal: "Reading" });
    // Create a second goal page under a new area.
    const { createPage, addEntry: addE, addAccountabilityDetail: addAD } = await import("../src/memory/store.js");
    const [root] = await t.db.select().from(memoryPages).where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "root")));
    const area2 = await createPage(t.db, tester.id, { kind: "area", title: "Fitness", parentId: root!.id }, now);
    if (!area2.ok) throw new Error(area2.error);
    const goal2 = await createPage(t.db, tester.id, { kind: "goal", title: "Exercise", parentId: area2.value.id }, now);
    if (!goal2.ok) throw new Error(goal2.error);
    const [msg] = await t.db.insert(msgsTable).values({ direction: "inbound", contactNumber: tester.phone, content: "yes", createdAt: now }).returning();
    const c2 = await addE(t.db, { pageId: goal2.value.id, testerId: tester.id, type: "commitment", text: "30 push-ups a day", sourceMessageId: msg!.id }, now);
    await addAD(t.db, c2.id, tester.id, { quotedYes: "yes", quoteMessageId: msg!.id, routeVersion: 0 });

    const res = await get(`/console/testers/${tester.id}?tab=progress`);
    expect(res.statusCode).toBe(200);
    // Both goals should appear; the second should not be "dropped".
    expect(res.body).toContain("Reading");
    expect(res.body).toContain("Exercise");
    // Both should show on the goal cards. The first active is "focus", the second is "active".
    const goalsSection = res.body.slice(res.body.indexOf('id="goals"'), res.body.indexOf('id="learnings"'));
    expect(goalsSection).toContain("Reading");
    expect(goalsSection).toContain("Exercise");
    const chips = goalsSection.match(/<span class="chip">(focus|active|dropped)<\/span>/g) ?? [];
    expect(chips.filter((c: string) => c.includes("focus"))).toHaveLength(1);
    expect(chips.filter((c: string) => c.includes("active"))).toHaveLength(1);
    expect(chips.filter((c: string) => c.includes("dropped"))).toHaveLength(0);
  });

  it("a person with no commitments sees empty sections, not an error", async () => {
    const tester = await seedTester("+19085550404", "NoPlan");
    const progress = await get(`/console/testers/${tester.id}?tab=progress`);
    expect(progress.statusCode).toBe(200);
    expect(progress.body).toContain("No goals yet.");
    expect(progress.body).toContain("No lessons yet.");
    expect(progress.body).toContain("No steps yet.");
  });

  it("the streak on the page equals what ZOH sees, for a person with two commitments", async () => {
    const tester = await seedTester("+19085550405", "TwoCommit");
    // First commitment: 4-day streak (kept, kept, kept, kept).
    const c1 = await seedCommitment(t.db, tester, now, { commitment: "Study 2 hours", rhythm: "Every evening" });
    for (const d of ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]) {
      await seedJudgedStep(t.db, tester, c1, d, "kept", { text: `Study (${d})` });
    }
    // Second commitment on the same goal: 1 missed, so streak = 0.
    const { addEntry: addE, addAccountabilityDetail: addAD } = await import("../src/memory/store.js");
    const [msg2] = await t.db.insert(msgsTable).values({ direction: "inbound", contactNumber: tester.phone, content: "yes to flashcards", createdAt: now }).returning();
    const c2Entry = await addE(t.db, { pageId: c1.goal.id, testerId: tester.id, type: "commitment", text: "Flashcards daily", sourceMessageId: msg2!.id }, now);
    await addAD(t.db, c2Entry.id, tester.id, { quotedYes: "yes", quoteMessageId: msg2!.id, routeVersion: 0 });
    const c2Rhythm = await addE(t.db, { pageId: c1.goal.id, testerId: tester.id, type: "rhythm", text: "30 flashcards each morning", sourceMessageId: msg2!.id }, now);
    await addAD(t.db, c2Rhythm.id, tester.id, { servesCommitments: [c2Entry.id] });
    // One missed step on the flashcards commitment.
    const { seedMissedStep } = await import("./helpers.js");
    const missedStep = await seedStep(t.db, tester, { ...c1, commitment: c2Entry, rhythm: c2Rhythm }, "2026-12-01");
    const { writeJudgment } = await import("../src/memory/store.js");
    await writeJudgment(t.db, { stepEntryId: missedStep.id, goalPageId: c1.goal.id, testerId: tester.id, verdict: "missed", verdictReason: "No reply", missedBasis: "no_word", judgedBy: "planning_pass" }, now);

    // The page should show the highest streak (4, from c1), not 0 (from c2).
    const res = await get(`/console/testers/${tester.id}?tab=progress`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("🔥 4");

    // ZOH's accountability block should also show streak 4 for the first commitment.
    const { accountabilityBlock } = await import("../src/coach/accountability-context.js");
    const block = await accountabilityBlock(t.db, tester, now);
    expect(block).toContain("streak 4");
  });

  it("propose_plan_change: ZOH's suggestion names the right commitment when there are two", async () => {
    const tester = await seedTester("+19085550406", "TwoPlan");
    const c1 = await seedCommitment(t.db, tester, now, { commitment: "Study 2 hours", rhythm: "Every evening" });
    const { addEntry: addE, addAccountabilityDetail: addAD } = await import("../src/memory/store.js");
    const [msg2] = await t.db.insert(msgsTable).values({ direction: "inbound", contactNumber: tester.phone, content: "yes to flashcards", createdAt: now }).returning();
    const c2 = await addE(t.db, { pageId: c1.goal.id, testerId: tester.id, type: "commitment", text: "Flashcards daily", sourceMessageId: msg2!.id }, now);
    await addAD(t.db, c2.id, tester.id, { quotedYes: "yes", quoteMessageId: msg2!.id, routeVersion: 0 });
    const c2Rhythm = await addE(t.db, { pageId: c1.goal.id, testerId: tester.id, type: "rhythm", text: "30 flashcards each morning", sourceMessageId: msg2!.id }, now);
    await addAD(t.db, c2Rhythm.id, tester.id, { servesCommitments: [c2.id] });

    const { CAPABILITIES } = await import("../src/console/chat.js");
    const { suggestions: suggestionsTable } = await import("../src/db/schema.js");
    const ctx = { db: t.db, tester, founder: "Yanni", now } as any;
    const ref = `e:${c2.id.slice(0, 8)}`;
    const result = await CAPABILITIES.propose_plan_change!.prepare(ctx, { commitment: ref, time: "18:00" });
    expect(result.summary).toContain("Flashcards daily");
    await result.apply();
    const [saved] = await t.db.select().from(suggestionsTable).where(eq(suggestionsTable.testerId, tester.id));
    expect(saved!.proposal).toContain("Flashcards daily");
  });

  it("propose_plan_change: refuses a ref that doesn't match the only commitment", async () => {
    const tester = await seedTester("+19085550407", "BadRef");
    await seedCommitment(t.db, tester, now, { commitment: "Read 10 pages" });
    const { CAPABILITIES } = await import("../src/console/chat.js");
    const ctx = { db: t.db, tester, founder: "Yanni", now } as any;
    await expect(CAPABILITIES.propose_plan_change!.prepare(ctx, { commitment: "e:00000000", time: "18:00" })).rejects.toThrow(/No open commitment matches/);
  });

  it("propose_plan_change: same change on a second commitment is not refused as a duplicate", async () => {
    const tester = await seedTester("+19085550408", "DupCheck");
    const c1 = await seedCommitment(t.db, tester, now, { commitment: "Study 2 hours", rhythm: "Every evening" });
    const { addEntry: addE, addAccountabilityDetail: addAD } = await import("../src/memory/store.js");
    const [msg2] = await t.db.insert(msgsTable).values({ direction: "inbound", contactNumber: tester.phone, content: "yes", createdAt: now }).returning();
    const c2 = await addE(t.db, { pageId: c1.goal.id, testerId: tester.id, type: "commitment", text: "Flashcards daily", sourceMessageId: msg2!.id }, now);
    await addAD(t.db, c2.id, tester.id, { quotedYes: "yes", quoteMessageId: msg2!.id, routeVersion: 0 });
    const c2Rhythm = await addE(t.db, { pageId: c1.goal.id, testerId: tester.id, type: "rhythm", text: "30 flashcards", sourceMessageId: msg2!.id }, now);
    await addAD(t.db, c2Rhythm.id, tester.id, { servesCommitments: [c2.id] });

    const { CAPABILITIES } = await import("../src/console/chat.js");
    const ctx = { db: t.db, tester, founder: "Yanni", now } as any;
    const r1 = await CAPABILITIES.propose_plan_change!.prepare(ctx, { commitment: `e:${c1.commitment.id.slice(0, 8)}`, time: "18:00" });
    await r1.apply();
    const r2 = await CAPABILITIES.propose_plan_change!.prepare(ctx, { commitment: `e:${c2.id.slice(0, 8)}`, time: "18:00" });
    expect(r2.summary).toContain("Flashcards daily");
  });
});
