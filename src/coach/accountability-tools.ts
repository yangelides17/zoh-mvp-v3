/**
 * #443: New accountability tools for the coach.
 *
 * make_commitment, change_commitment, make_rhythm, change_rhythm,
 * pause, resume, add_log, judge_step, accept_goal_proposal, decline_goal_proposal.
 *
 * Each returns { ok, message/error } like the existing tools.
 * The caller (runTool in tools.ts) handles validation and the schedule hook.
 */

import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  goalProposals,
  memoryEntries,
  memoryEntryAccountability,
  messages,
  type MemoryEntry,
  type Tester,
} from "../db/schema.js";
import {
  addEntry,
  addAccountabilityDetail,
  replaceEntry,
  writeJudgment,
  entryRef,
  pageRef,
  addEntrySource,
  getForgetTopics,
  type ChangelogCtx,
  type ScheduleHook,
} from "../memory/store.js";
import { accountabilitySensitiveCheck } from "../memory/writer.js";
import { alertOnJudgment } from "../memory/judgment-alerts.js";
import { verifyQuotedYes, verifySourceMessage, findProposalMessage, findQuotedYes, type VerifyResult } from "../planning/verify.js";
import { findMessageForSource } from "../memory/store.js";
import type { ClaudeModel } from "../claude/replier.js";

/** When no source_message is given, use the person's latest inbound message. */
async function resolveLatestInbound(db: Db, tester: Tester, now: Date): Promise<VerifyResult> {
  const id = await findMessageForSource(db, tester);
  if (!id) return { ok: false, error: "NOT SAVED — no recent inbound message found" };
  return { ok: true, messageId: id };
}

// ─── Helpers ──────────────────────────────────────────────────────────

const REF_LENGTH = 8;

async function resolveEntryRef(db: Db, testerId: string, ref: string): Promise<string | null> {
  const prefix = ref.replace(/^e:/, "").slice(0, REF_LENGTH).toLowerCase();
  const rows = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, testerId), sql`${memoryEntries.id}::text LIKE ${prefix + "%"}`))
    .limit(1);
  return rows[0]?.id ?? null;
}

async function resolvePageRef(db: Db, testerId: string, ref: string): Promise<string | null> {
  const { findPage } = await import("../memory/store.js");
  const prefix = ref.replace(/^p:/, "").slice(0, REF_LENGTH);
  const page = await findPage(db, testerId, prefix);
  return page?.id ?? null;
}

/** Resolve an f: ref (or full UUID) to a file ID, scoped to this tester. */
async function resolveFileRef(db: Db, testerId: string, ref: string): Promise<string | null> {
  const { files } = await import("../db/schema.js");
  const prefix = ref.replace(/^f:/, "").slice(0, 36).toLowerCase();
  const rows = await db
    .select({ id: files.id })
    .from(files)
    .where(and(eq(files.testerId, testerId), sql`${files.id}::text LIKE ${prefix + "%"}`))
    .limit(1);
  return rows[0]?.id ?? null;
}

type ToolResult = { ok: true; message: string } | { ok: false; error: string };

/** #444: raise a founder-console alert for a new commitment or rhythm version. Deduped by entry ID. Never fails the caller. */
async function alertAccountabilityVersion(db: Db, testerId: string, type: "commitment" | "rhythm", entryId: string, text: string, at: Date): Promise<void> {
  try {
    const { raiseAlert } = await import("../console/alerts.js");
    await raiseAlert(db, { testerId, topic: "accountability_review", key: `${type}:${entryId}`, body: `New ${type}: "${text.slice(0, 150)}"`, at });
  } catch (err) {
    console.error("alertAccountabilityVersion failed", { testerId, type, entryId, error: err instanceof Error ? err.message : String(err) });
  }
}

// ─── make_commitment ──────────────────────────────────────────────────

export async function makeCommitment(
  db: Db, tester: Tester, input: {
    goal_page_id?: string; goal_title?: string; goal_area?: string; text: string; quoted_yes: string; source_message?: string;
  }, now: Date, scheduleHook?: ScheduleHook,
): Promise<ToolResult> {
  // F1 (DEC-12): when no source_message is given, search all inbound messages automatically.
  const yesCheck = input.source_message
    ? await verifyQuotedYes(db, tester, input.quoted_yes, input.source_message, now)
    : await findQuotedYes(db, tester, input.quoted_yes, now);
  if (!yesCheck.ok) return { ok: false, error: yesCheck.error };

  // N8 (DEC-16): refuse duplicates BEFORE creating a goal page (5a: no empty leftovers).
  // Check 1: same normalized text, still open.
  const normText = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const openCommitments = await db.select({ id: memoryEntries.id, text: memoryEntries.text, pageId: memoryEntries.pageId })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
  if (openCommitments.some((e) => normText(e.text) === normText(input.text))) {
    return { ok: false, error: "NOT SAVED — a commitment with the same text is already open" };
  }
  // Check 2: same quote from the same message under the same goal (even if reworded).
  // Different quotes from the same message are fine (two things agreed in one text).
  const sameQuoteMsg = await db.select({ id: memoryEntries.id, pageId: memoryEntries.pageId })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open"),
      eq(memoryEntryAccountability.quoteMessageId, yesCheck.messageId),
      eq(memoryEntryAccountability.quotedYes, input.quoted_yes),
    ));

  let goalPageId: string | undefined;
  if (input.goal_page_id) {
    goalPageId = (await resolvePageRef(db, tester.id, input.goal_page_id)) ?? undefined;
    if (!goalPageId) return { ok: false, error: `Goal page not found: ${input.goal_page_id}` };
    if (sameQuoteMsg.some((e) => e.pageId === goalPageId)) {
      return { ok: false, error: "NOT SAVED — a commitment from that yes already exists under this goal" };
    }
  } else {
    // #445: a first commitment toward a goal that has no page yet (a new person after their call, or a new goal):
    // the goal page is made with it, under its area, so their yes creates both.
    if (!input.goal_title || !input.goal_area) return { ok: false, error: "Give goal_page_id for a goal they already have, or goal_title (the outcome) and goal_area (the part of their life it belongs to) for a new one." };
    const made = await newGoalPage(db, tester, input.goal_title, input.goal_area, now);
    if (!made.ok) return made;
    goalPageId = made.pageId;
    if (sameQuoteMsg.some((e) => e.pageId === goalPageId)) {
      return { ok: false, error: "NOT SAVED — a commitment from that yes already exists under this goal" };
    }
  }

  // N10 (DEC-13): store ZOH's proposal message so a bare "yes" records what it answered.
  const proposalMessageId = await findProposalMessage(db, tester, yesCheck.messageId);

  // #465: entry and detail in one transaction (N8 guard + N10 proposal).
  const entry = await db.transaction(async (tx) => {
    const e = await addEntry(tx, {
      pageId: goalPageId, testerId: tester.id, type: "commitment",
      text: input.text, sourceMessageId: yesCheck.messageId,
    }, now);
    await addAccountabilityDetail(tx, e.id, tester.id, {
      quotedYes: input.quoted_yes, quoteMessageId: yesCheck.messageId, routeVersion: 0,
      proposalMessageId: proposalMessageId ?? null,
    });
    return e;
  });
  // #443: the first commitment moves the tester to active (replaces choose_goal → lock_plan flow).
  if (tester.phase !== "active") {
    const { updateTester } = await import("../testers/testers.js");
    await updateTester(db, tester.id, { phase: "active" });
  }
  // #445: their yes after the onboarding call is what lock_plan's was: it lifts the call's hold, so ZOH's own texts
  // and the planning pass start (nothing else lifts it).
  const { callHold, endHold } = await import("../onboarding/call.js");
  if (await callHold(db, tester.id)) await endHold(db, tester.id, now);

  await scheduleHook?.onAccountabilityChange?.(db, tester.id, now);
  await alertAccountabilityVersion(db, tester.id, "commitment", entry.id, input.text, now);
  return { ok: true, message: `Commitment created: ${entryRef(entry.id)} "${input.text}" on goal page ${pageRef(goalPageId)}` };
}

/** A new goal page under its area (the area made if they have none by that name); the nightly pass checks its placement. */
async function newGoalPage(db: Db, tester: Tester, title: string, areaTitle: string, now: Date): Promise<{ ok: true; pageId: string } | { ok: false; error: string }> {
  const { createPage, ensureRequiredPages, getPages } = await import("../memory/store.js");
  const { root } = await ensureRequiredPages(db, tester, now);
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const pages = await getPages(db, tester.id);
  const existing = pages.find((p) => p.kind === "goal" && same(p.title, title));
  if (existing) return { ok: true, pageId: existing.id };
  let area = pages.find((p) => p.kind === "area" && same(p.title, areaTitle));
  if (!area) {
    const made = await createPage(db, tester.id, { kind: "area", title: areaTitle.trim(), parentId: root.id }, now);
    if (!made.ok) return { ok: false, error: made.error };
    area = made.value;
  }
  const goal = await createPage(db, tester.id, { kind: "goal", title: title.trim(), parentId: area.id }, now);
  return goal.ok ? { ok: true, pageId: goal.value.id } : { ok: false, error: goal.error };
}

// ─── change_commitment ────────────────────────────────────────────────

export async function changeCommitment(
  db: Db, tester: Tester, input: {
    commitment_id: string; text: string; quoted_yes: string; source_message?: string;
  }, now: Date, scheduleHook?: ScheduleHook,
): Promise<ToolResult> {
  const yesCheck = input.source_message
    ? await verifyQuotedYes(db, tester, input.quoted_yes, input.source_message, now)
    : await findQuotedYes(db, tester, input.quoted_yes, now);
  if (!yesCheck.ok) return { ok: false, error: yesCheck.error };

  const commitmentId = await resolveEntryRef(db, tester.id, input.commitment_id);
  if (!commitmentId) return { ok: false, error: `Commitment not found: ${input.commitment_id}` };

  const [oldEntry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitmentId)).limit(1);
  if (!oldEntry) return { ok: false, error: "Commitment entry not found" };

  // Get the old detail's route_version before replace
  const [oldDetail] = await db.select({ routeVersion: memoryEntryAccountability.routeVersion })
    .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, commitmentId)).limit(1);

  // N10 (DEC-13): store ZOH's proposal message.
  const proposalMessageId = await findProposalMessage(db, tester, yesCheck.messageId);

  // #443 fix: replaceEntry, the detail row and the reference moves in one transaction.
  const newEntry = await db.transaction(async (tx) => {
    const entry = await replaceEntry(tx, oldEntry, {
      pageId: oldEntry.pageId, testerId: tester.id, type: "commitment",
      text: input.text, sourceMessageId: yesCheck.messageId,
    }, now, undefined, scheduleHook, { allowAccountability: true });
    await addAccountabilityDetail(tx, entry.id, tester.id, {
      quotedYes: input.quoted_yes, quoteMessageId: yesCheck.messageId,
      routeVersion: oldDetail?.routeVersion ?? 0,
      proposalMessageId: proposalMessageId ?? null,
    });
    return entry;
  });

  await alertAccountabilityVersion(db, tester.id, "commitment", newEntry.id, input.text, now);
  return { ok: true, message: `Commitment updated: ${entryRef(oldEntry.id)} → ${entryRef(newEntry.id)} "${input.text}"` };
}

// ─── make_rhythm ──────────────────────────────────────────────────────

export async function makeRhythm(
  db: Db, tester: Tester, input: {
    goal_page_id: string; text: string; serves_commitments: string[];
    quoted_yes: string; source_message?: string; until?: string; streak_choice?: string;
  }, now: Date, scheduleHook?: ScheduleHook,
): Promise<ToolResult> {
  // F1 (DEC-12): when no source_message is given, search all inbound messages automatically.
  const yesCheck = input.source_message
    ? await verifyQuotedYes(db, tester, input.quoted_yes, input.source_message, now)
    : await findQuotedYes(db, tester, input.quoted_yes, now);
  if (!yesCheck.ok) return { ok: false, error: yesCheck.error };

  const goalPageId = await resolvePageRef(db, tester.id, input.goal_page_id);
  if (!goalPageId) return { ok: false, error: `Goal page not found: ${input.goal_page_id}` };

  // 5c: refuse a duplicate rhythm — same normalized text, same goal, still open.
  const normRhythm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const openRhythms = await db.select({ id: memoryEntries.id, text: memoryEntries.text }).from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open"), eq(memoryEntries.pageId, goalPageId)));
  if (openRhythms.some((e) => normRhythm(e.text) === normRhythm(input.text))) {
    return { ok: false, error: "NOT SAVED — a rhythm with the same text is already open under this goal" };
  }

  const commitmentIds: string[] = [];
  for (const ref of input.serves_commitments) {
    const id = await resolveEntryRef(db, tester.id, ref);
    if (!id) return { ok: false, error: `Commitment not found: ${ref}` };
    commitmentIds.push(id);
  }

  // N10 (DEC-13): store ZOH's proposal message.
  const proposalMessageId = await findProposalMessage(db, tester);

  // #465: entry and detail in one transaction.
  const entry = await db.transaction(async (tx) => {
    const e = await addEntry(tx, {
      pageId: goalPageId, testerId: tester.id, type: "rhythm",
      text: input.text, sourceMessageId: yesCheck.messageId,
    }, now);
    await addAccountabilityDetail(tx, e.id, tester.id, {
      servesCommitments: commitmentIds,
      quotedYes: input.quoted_yes, quoteMessageId: yesCheck.messageId,
      untilDate: input.until ?? null,
      streakChoice: input.streak_choice as "carry" | "restart" | null ?? null,
      proposalMessageId: proposalMessageId ?? null,
    });
    return e;
  });

  await scheduleHook?.onAccountabilityChange?.(db, tester.id, now);
  await alertAccountabilityVersion(db, tester.id, "rhythm", entry.id, input.text, now);
  return { ok: true, message: `Rhythm created: ${entryRef(entry.id)} "${input.text}"` };
}

// ─── change_rhythm ────────────────────────────────────────────────────

export async function changeRhythm(
  db: Db, tester: Tester, input: {
    rhythm_id: string; text: string; serves_commitments?: string[];
    quoted_yes: string; source_message?: string; until?: string;
    streak_choice?: string; streak_reason?: string;
  }, now: Date, scheduleHook?: ScheduleHook,
): Promise<ToolResult> {
  const yesCheck = input.source_message
    ? await verifyQuotedYes(db, tester, input.quoted_yes, input.source_message, now)
    : await findQuotedYes(db, tester, input.quoted_yes, now);
  if (!yesCheck.ok) return { ok: false, error: yesCheck.error };

  const rhythmId = await resolveEntryRef(db, tester.id, input.rhythm_id);
  if (!rhythmId) return { ok: false, error: `Rhythm not found: ${input.rhythm_id}` };

  const [oldEntry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, rhythmId)).limit(1);
  if (!oldEntry) return { ok: false, error: "Rhythm entry not found" };

  const commitmentIds: string[] = [];
  if (input.serves_commitments) {
    for (const ref of input.serves_commitments) {
      const id = await resolveEntryRef(db, tester.id, ref);
      if (!id) return { ok: false, error: `Commitment not found: ${ref}` };
      commitmentIds.push(id);
    }
  } else {
    // Carry over from old version
    const [oldDetail] = await db.select({ serves: memoryEntryAccountability.servesCommitments })
      .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, rhythmId)).limit(1);
    if (oldDetail?.serves) commitmentIds.push(...oldDetail.serves);
  }

  // #443 fix: replaceEntry, the detail row and the reference moves in one transaction.
  const newEntry = await db.transaction(async (tx) => {
    const entry = await replaceEntry(tx, oldEntry, {
      pageId: oldEntry.pageId, testerId: tester.id, type: "rhythm",
      text: input.text, sourceMessageId: yesCheck.messageId,
    }, now, undefined, scheduleHook, { allowAccountability: true });
    await addAccountabilityDetail(tx, entry.id, tester.id, {
      servesCommitments: commitmentIds,
      quotedYes: input.quoted_yes, quoteMessageId: yesCheck.messageId,
      untilDate: input.until ?? null,
      streakChoice: input.streak_choice as "carry" | "restart" | null ?? null,
      streakChoiceReason: input.streak_reason ?? null,
    });
    return entry;
  });

  await alertAccountabilityVersion(db, tester.id, "rhythm", newEntry.id, input.text, now);
  // #444: streak restart gets its own alert
  if (input.streak_choice === "restart" && input.streak_reason) {
    const { raiseAlert } = await import("../console/alerts.js");
    await raiseAlert(db, { testerId: tester.id, topic: "accountability_review", key: `streak_restart:${newEntry.id}`, body: `Rhythm changed with streak restart: ${input.streak_reason.slice(0, 200)}`, at: now });
  }
  return { ok: true, message: `Rhythm updated: ${entryRef(oldEntry.id)} → ${entryRef(newEntry.id)} "${input.text}"` };
}

// ─── pause / resume ───────────────────────────────────────────────────

export async function pauseEntry(
  db: Db, tester: Tester, input: { target: string; source_message?: string; reason?: string },
  now: Date,
): Promise<ToolResult> {
  const sourceCheck = input.source_message
    ? await verifySourceMessage(db, tester, input.source_message, now)
    : await resolveLatestInbound(db, tester, now);
  if (!sourceCheck.ok) return { ok: false, error: sourceCheck.error };

  const targetId = await resolveEntryRef(db, tester.id, input.target);
  if (!targetId) return { ok: false, error: `Entry not found: ${input.target}` };

  const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, targetId)).limit(1);
  if (!entry) return { ok: false, error: "Entry not found" };
  if (!["commitment", "rhythm"].includes(entry.type)) return { ok: false, error: "Only commitments and rhythms can be paused" };
  if (entry.status !== "open") return { ok: false, error: `Entry is ${entry.status}, not open` };

  // #465 F11: pausing stops steps, texts, needs, and judging.
  // Commitment: drop all its open steps and cancel all its pending texts.
  // Rhythm: only drop steps whose rhythm_version_id is this rhythm (not another rhythm's steps
  // on the same commitment), and only cancel texts linked to those steps.
  await db.update(memoryEntries).set({ status: "paused", updatedAt: now }).where(eq(memoryEntries.id, targetId));

  const { scheduleEntries: se, schedulePointers: sp } = await import("../db/schema.js");
  const { cancelEntry } = await import("../schedule/store.js");

  if (entry.type === "commitment") {
    // Drop all open steps for this commitment
    const stepsToClose = await db.select({ id: memoryEntries.id })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(
        eq(memoryEntries.testerId, tester.id),
        eq(memoryEntries.type, "step"),
        eq(memoryEntries.status, "open"),
        eq(memoryEntryAccountability.commitmentId, targetId),
      ));
    for (const s of stepsToClose) {
      await db.update(memoryEntries).set({ status: "dropped", updatedAt: now }).where(eq(memoryEntries.id, s.id));
    }
    // Cancel pending texts linked to this commitment
    const prefix = targetId.slice(0, 8);
    const linked = await db.select({ id: se.id }).from(se)
      .innerJoin(sp, eq(se.id, sp.entryId))
      .where(and(eq(se.testerId, tester.id), eq(se.status, "pending"), eq(sp.kind, "memory_entry"), eq(sp.ref, prefix)));
    for (const e of linked) {
      await cancelEntry(db, e.id, `paused: ${input.reason ?? "commitment paused"}`, "system", now);
    }
  } else {
    // Rhythm: only drop steps whose rhythm_version_id is this rhythm
    const stepsToClose = await db.select({ id: memoryEntries.id })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(
        eq(memoryEntries.testerId, tester.id),
        eq(memoryEntries.type, "step"),
        eq(memoryEntries.status, "open"),
        eq(memoryEntryAccountability.rhythmVersionId, targetId),
      ));
    for (const s of stepsToClose) {
      // Cancel pending texts linked to this step
      const stepPrefix = s.id.slice(0, 8);
      const stepLinked = await db.select({ id: se.id }).from(se)
        .innerJoin(sp, eq(se.id, sp.entryId))
        .where(and(eq(se.testerId, tester.id), eq(se.status, "pending"), eq(sp.kind, "memory_entry"), eq(sp.ref, stepPrefix)));
      for (const e of stepLinked) {
        await cancelEntry(db, e.id, `paused: ${input.reason ?? "rhythm paused"}`, "system", now);
      }
      await db.update(memoryEntries).set({ status: "dropped", updatedAt: now }).where(eq(memoryEntries.id, s.id));
    }
  }

  return { ok: true, message: `Paused: ${entryRef(targetId)}${input.reason ? ` — ${input.reason}` : ""}` };
}

export async function resumeEntry(
  db: Db, tester: Tester, input: { target: string; source_message?: string },
  now: Date, scheduleHook?: ScheduleHook,
): Promise<ToolResult> {
  const sourceCheck = input.source_message
    ? await verifySourceMessage(db, tester, input.source_message, now)
    : await resolveLatestInbound(db, tester, now);
  if (!sourceCheck.ok) return { ok: false, error: sourceCheck.error };

  const targetId = await resolveEntryRef(db, tester.id, input.target);
  if (!targetId) return { ok: false, error: `Entry not found: ${input.target}` };

  const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, targetId)).limit(1);
  if (!entry) return { ok: false, error: "Entry not found" };
  if (entry.status !== "paused") return { ok: false, error: `Entry is ${entry.status}, not paused` };

  await db.update(memoryEntries).set({ status: "open", updatedAt: now }).where(eq(memoryEntries.id, targetId));
  await scheduleHook?.onAccountabilityChange?.(db, tester.id, now);
  return { ok: true, message: `Resumed: ${entryRef(targetId)}` };
}

// ─── add_log ──────────────────────────────────────────────────────────

export async function addLog(
  db: Db, tester: Tester, input: {
    source_message?: string; step?: string; milestone?: string;
    amount_value?: string; amount_label?: string; as_of?: string;
    proof_file?: string;
  }, now: Date,
): Promise<ToolResult> {
  const sourceCheck = input.source_message
    ? await verifySourceMessage(db, tester, input.source_message, now)
    : await resolveLatestInbound(db, tester, now);
  if (!sourceCheck.ok) return { ok: false, error: sourceCheck.error };

  let stepId: string | undefined;
  let milestoneId: string | undefined;
  let commitmentId: string | undefined;
  let goalPageId: string | undefined;

  if (input.step) {
    stepId = (await resolveEntryRef(db, tester.id, input.step)) ?? undefined;
    if (!stepId) return { ok: false, error: `Step not found: ${input.step}` };
    // Inherit milestone from step
    const [stepDetail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, stepId)).limit(1);
    milestoneId = stepDetail?.milestoneId ?? undefined;
    commitmentId = stepDetail?.commitmentId ?? undefined;
    const [stepEntry] = await db.select({ pageId: memoryEntries.pageId }).from(memoryEntries).where(eq(memoryEntries.id, stepId)).limit(1);
    goalPageId = stepEntry?.pageId;
  }

  if (input.milestone && !milestoneId) {
    milestoneId = (await resolveEntryRef(db, tester.id, input.milestone)) ?? undefined;
    if (!milestoneId) return { ok: false, error: `Milestone not found: ${input.milestone}` };
    // Find the commitment from the milestone
    const [msDetail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, milestoneId)).limit(1);
    commitmentId = msDetail?.commitmentId ?? undefined;
    const [msEntry] = await db.select({ pageId: memoryEntries.pageId }).from(memoryEntries).where(eq(memoryEntries.id, milestoneId)).limit(1);
    goalPageId = msEntry?.pageId;
  }

  if (!goalPageId) {
    // Unlinked extra: find any active goal page
    const { getActiveGoalPages } = await import("../memory/views.js");
    const { serviceDate } = await import("../time.js");
    const date = serviceDate(now, tester);
    const pages = await getActiveGoalPages(db, tester.id, date);
    goalPageId = pages[0]?.id;
    if (!goalPageId) return { ok: false, error: "No active goal page found" };
  }

  // Duplicate guard: same source_message + milestone + amount_label
  if (milestoneId && input.amount_label) {
    const [dupe] = await db.select({ id: memoryEntries.id }).from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(
        eq(memoryEntries.type, "log"),
        eq(memoryEntries.sourceMessageId, sourceCheck.messageId),
        eq(memoryEntryAccountability.logMilestoneId, milestoneId),
        eq(memoryEntryAccountability.amountLabel, input.amount_label),
      )).limit(1);
    if (dupe) return { ok: false, error: "Duplicate log: same message, milestone and amount label already recorded" };
  }

  // Log entries need a when date — use as_of if provided, otherwise today
  const { serviceDate } = await import("../time.js");
  const logDate = input.as_of ?? serviceDate(now, tester);

  // Keep the person's words in the log text; store a number only when it is one.
  const numericValue = input.amount_value != null && /^[\d.]+$/.test(input.amount_value.trim())
    ? input.amount_value.trim()
    : null;

  // #444: check over-delivery — cumulative amounts exceed the milestone's measure target
  let overDelivery = false;
  if (milestoneId && numericValue && input.amount_label) {
    const [msDetail] = await db.select({
      measureType: memoryEntryAccountability.measureType,
      measureAmount: memoryEntryAccountability.measureAmount,
      measureLabel: memoryEntryAccountability.measureLabel,
    }).from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, milestoneId)).limit(1);
    if (msDetail?.measureType === "total" && msDetail.measureAmount && msDetail.measureLabel === input.amount_label) {
      const existing = await db.select({ value: memoryEntryAccountability.amountValue })
        .from(memoryEntryAccountability)
        .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(
          eq(memoryEntryAccountability.logMilestoneId, milestoneId),
          eq(memoryEntryAccountability.amountLabel, input.amount_label),
          eq(memoryEntries.type, "log"),
        ));
      const sum = existing.reduce((acc, r) => acc + (Number(r.value) || 0), 0) + Number(numericValue);
      overDelivery = sum > Number(msDetail.measureAmount);
    }
  }

  // Entry and detail in one transaction so a failure never leaves a log without its details.
  const entry = await db.transaction(async (tx) => {
    const e = await addEntry(tx, {
      pageId: goalPageId, testerId: tester.id, type: "log",
      text: input.amount_label ? `${input.amount_value ?? ""} ${input.amount_label}` : "progress",
      sourceMessageId: sourceCheck.messageId,
      when: logDate,
      ...(input.as_of ? { asOf: input.as_of } : {}),
    }, now);
    await addAccountabilityDetail(tx, e.id, tester.id, {
      stepId: stepId ?? null,
      logMilestoneId: milestoneId ?? null,
      commitmentId: commitmentId ?? null,
      amountLabel: input.amount_label ?? null,
      amountValue: numericValue,
      logAsOf: input.as_of ?? null,
      overDelivery: overDelivery || null,
    });
    return e;
  });

  // Proof file pointer (f: ref → memory_entry_sources)
  let fileWarning = "";
  if (input.proof_file) {
    const fileId = await resolveFileRef(db, tester.id, input.proof_file);
    if (fileId) {
      try {
        await addEntrySource(db, entry.id, tester.id, "file", fileId);
      } catch (err) {
        console.error("add_log: file pointer failed", { entryId: entry.id, fileId, error: err instanceof Error ? err.message : String(err) });
        fileWarning = " (warning: the file pointer couldn't be saved)";
      }
    } else {
      fileWarning = ` (warning: file not found: ${input.proof_file})`;
    }
  }

  const overNote = overDelivery ? " (over-delivery)" : "";
  const warning = !stepId && !milestoneId ? " (warning: this log isn't linked to a step or milestone)" : "";
  return { ok: true, message: `Log recorded: ${entryRef(entry.id)}${overNote}${warning}${fileWarning}` };
}

// ─── judge_step ───────────────────────────────────────────────────────

export async function judgeStep(
  db: Db, tester: Tester, checker: ClaudeModel, input: {
    step: string; verdict: string; reason: string; log_ids?: string[];
    rhythm_quote?: string; constraint_break_notes?: string; source_message?: string;
    /** #465 N25 (DEC-8): required for missed. */
    missed_basis?: string;
  }, now: Date,
): Promise<ToolResult> {
  const stepId = await resolveEntryRef(db, tester.id, input.step);
  if (!stepId) return { ok: false, error: `Step not found: ${input.step}` };

  const [step] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, stepId)).limit(1);
  if (!step) return { ok: false, error: "Step entry not found" };

  // Tier 2 narrower check on the reason
  const forgetTopics = await getForgetTopics(db, tester.id);
  const rejection = await accountabilitySensitiveCheck(checker, input.reason, forgetTopics);
  if (rejection) return { ok: false, error: `Blocked by accountability check: ${rejection}` };

  const logIds: string[] = [];
  for (const ref of input.log_ids ?? []) {
    const id = await resolveEntryRef(db, tester.id, ref);
    if (id) logIds.push(id);
  }

  // Resolve source_message ref when present
  let resolvedSourceMsg: string | undefined;
  if (input.source_message) {
    const { findMessage } = await import("../memory/store.js");
    const msg = await findMessage(db, tester, input.source_message);
    resolvedSourceMsg = msg?.id;
  }

  // #444: writeJudgment refuses a verdict its evidence doesn't support; the coach gets the reason back.
  let entry: MemoryEntry;
  try {
    entry = await writeJudgment(db, {
      stepEntryId: stepId,
      goalPageId: step.pageId,
      testerId: tester.id,
      verdict: input.verdict,
      verdictReason: input.reason,
      verdictLogIds: logIds.length > 0 ? logIds : undefined,
      rhythmQuote: input.rhythm_quote,
      constraintBreakNotes: input.constraint_break_notes,
      sourceMessageId: resolvedSourceMsg,
      judgedBy: "coach",
      // #465 N25: pass missed basis and evidence from the coach's judge_step
      missedBasis: input.verdict === "missed" ? (input.missed_basis as "said_no" | "no_word" | undefined) : undefined,
      // #465 N25: judgeEvidence stores what code showed, not the model's narrative.
      judgeEvidence: input.verdict === "missed"
        ? `Logs: ${logIds.length > 0 ? logIds.map((id) => id.slice(0, 8)).join(", ") : "none"}. Source: ${resolvedSourceMsg?.slice(0, 8) ?? "none"}.`
        : undefined,
    }, now);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // #445: the founders hear of a streak milestone or a second miss in a row.
  await alertOnJudgment(db, tester.id, stepId, tester.timeZone, now);
  return { ok: true, message: `Judgment: ${input.verdict} for step ${entryRef(stepId)} → ${entryRef(entry.id)}` };
}

// ─── goal proposals ───────────────────────────────────────────────────

export async function acceptGoalProposal(
  db: Db, tester: Tester, input: { proposal_id: string }, now: Date,
): Promise<ToolResult> {
  const [proposal] = await db.select().from(goalProposals)
    .where(and(eq(goalProposals.id, input.proposal_id), eq(goalProposals.testerId, tester.id))).limit(1);
  if (!proposal) return { ok: false, error: "Proposal not found" };
  if (proposal.status !== "proposed") return { ok: false, error: `Proposal is already ${proposal.status}` };

  await db.update(goalProposals).set({ status: "raised" }).where(eq(goalProposals.id, proposal.id));
  return { ok: true, message: `Goal proposal raised: "${proposal.signal}". Create the goal page and commitment with quoted-yes now.` };
}

export async function declineGoalProposal(
  db: Db, tester: Tester, input: { proposal_id: string }, now: Date,
): Promise<ToolResult> {
  const [proposal] = await db.select().from(goalProposals)
    .where(and(eq(goalProposals.id, input.proposal_id), eq(goalProposals.testerId, tester.id))).limit(1);
  if (!proposal) return { ok: false, error: "Proposal not found" };
  if (proposal.status !== "proposed") return { ok: false, error: `Proposal is already ${proposal.status}` };

  await db.update(goalProposals).set({ status: "dismissed" }).where(eq(goalProposals.id, proposal.id));
  return { ok: true, message: `Goal proposal dismissed: "${proposal.signal}"` };
}

// ─── forget → commitment/rhythm end ──────────────────────────────────

/**
 * #443: when a forgotten message is a commitment's or rhythm's quote_message_id,
 * end that commitment/rhythm with ended_reason "forgotten", close its milestones
 * and open steps, cancel linked wake-ups, stop scoped rules, and clear quoted_yes
 * on all versions (privacy: the forgotten words must not be kept).
 *
 * Called from the forget tool after the schedule hook runs.
 */
export async function endForgottenCommitmentsAndRhythms(
  db: Db, testerId: string, forgottenMessageIds: string[], now: Date,
): Promise<string[]> {
  const ended: string[] = [];
  if (forgottenMessageIds.length === 0) return ended;

  // #443 fix: search EVERY status for quote_message_id — forgetting v1's message after a
  // change must still clear v1's quoted_yes even though v1 is "expired". Only end the
  // chain (close dependents, stop rules) when the current version is still active.
  const { and: andOp, eq: eqOp, inArray } = await import("drizzle-orm");
  const rows = await db.select({
    entryId: memoryEntryAccountability.entryId,
    type: memoryEntries.type,
    status: memoryEntries.status,
  })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eqOp(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(andOp(
      eqOp(memoryEntryAccountability.testerId, testerId),
      inArray(memoryEntryAccountability.quoteMessageId, forgottenMessageIds),
      inArray(memoryEntries.type, ["commitment", "rhythm"]),
    ));

  for (const { entryId, type, status } of rows) {
    const isActive = status === "open" || status === "paused";

    // Only end the commitment/rhythm if its current version is still active
    if (isActive) {
      // Use closeEntry so the cancellations, scoped-rule stops and the review hook all run.
      const [entry] = await db.select().from(memoryEntries).where(eqOp(memoryEntries.id, entryId)).limit(1);
      if (entry) {
        const { closeEntry } = await import("../memory/store.js");
        await closeEntry(db, entry, "dropped", now, undefined, undefined, { allowAccountability: true });
      }
      await db.update(memoryEntryAccountability).set({ endedReason: "forgotten" }).where(eqOp(memoryEntryAccountability.entryId, entryId));

      if (type === "commitment") {
        // Close open milestones and steps under this commitment
        const linked = await db.select({ id: memoryEntries.id, entry: memoryEntries })
          .from(memoryEntries)
          .innerJoin(memoryEntryAccountability, eqOp(memoryEntries.id, memoryEntryAccountability.entryId))
          .where(andOp(eqOp(memoryEntryAccountability.commitmentId, entryId), eqOp(memoryEntries.status, "open")));
        for (const l of linked) {
          await db.update(memoryEntries).set({ status: "dropped", updatedAt: now }).where(eqOp(memoryEntries.id, l.id));
        }
      }
      ended.push(entryRef(entryId));

      // Active commitment ended as forgotten → clear quoted_yes on ALL versions in the
      // chain (the commitment is dead; no version's words should remain).
      await clearQuotedYesChain(db, entryId);
    } else {
      // Expired/done/dropped version: clear only THIS entry's quoted_yes (its words are
      // forgotten, but newer versions with different quotes are untouched).
      await db.update(memoryEntryAccountability).set({ quotedYes: null }).where(eqOp(memoryEntryAccountability.entryId, entryId));
    }
  }
  return ended;
}

/** Walk the replace chain in both directions and clear quoted_yes on every version. */
async function clearQuotedYesChain(db: Db, entryId: string): Promise<void> {
  const visited = new Set<string>();
  const queue = [entryId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    await db.update(memoryEntryAccountability).set({ quotedYes: null }).where(eq(memoryEntryAccountability.entryId, id));
    // Forward: entries that replaced this one
    const replacing = await db.select({ id: memoryEntries.id }).from(memoryEntries)
      .where(eq(memoryEntries.replacesId, id));
    for (const r of replacing) queue.push(r.id);
    // Backward: the entry this one replaced
    const [entry] = await db.select({ replacesId: memoryEntries.replacesId }).from(memoryEntries)
      .where(eq(memoryEntries.id, id)).limit(1);
    if (entry?.replacesId) queue.push(entry.replacesId);
  }
}
