/**
 * #445: what the coach's status sheet reads about today, from the accountability entries (it used to read the day's
 * step-day row): today's steps with their verdicts, logs and proof files; misses in a row on each commitment; and the
 * reflection that follows a kept step. Read on every reply, never stored.
 */

import { and, asc, desc, eq, inArray, like } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryEntryAccountability, memoryEntrySources, type MemoryEntry, type Verdict } from "../db/schema.js";

const entryRef = (id: string) => `e:${id.slice(0, 8)}`;

export interface StepLog {
  ref: string;
  text: string;
  /** "2 modules", when the log carries an amount. */
  amount?: string;
  /** The proof file attached to it, as a ref to open (read_file). */
  proofFile?: string;
}

export interface TodayStep {
  id: string;
  ref: string;
  text: string;
  date: string;
  goalPageId: string;
  commitmentId: string | null;
  /** Its verdict once judged; open until then. */
  verdict?: Verdict;
  judgedAt?: Date;
  logs: StepLog[];
}

/** Their steps for one local day (a day step on it, or a week step whose week holds it), each with its verdict and logs. */
export async function loadDaySteps(db: Db, testerId: string, date: string, weekStart: string): Promise<TodayStep[]> {
  const steps = (
    await db
      .select({ entry: memoryEntries, detail: memoryEntryAccountability })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
      .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "step"), inArray(memoryEntries.when, [date, weekStart]), inArray(memoryEntries.status, ["open", "done"])))
      .orderBy(asc(memoryEntries.createdAt))
  ).filter((s) => (s.detail.period === "week" ? s.entry.when === weekStart : s.entry.when === date));
  if (steps.length === 0) return [];
  const ids = steps.map((s) => s.entry.id);
  const judgments = await db
    .select({ stepId: memoryEntryAccountability.judgmentStepId, verdict: memoryEntryAccountability.verdict, at: memoryEntries.createdAt })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
    .where(and(eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current"), inArray(memoryEntryAccountability.judgmentStepId, ids)));
  const logs = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
    .where(and(eq(memoryEntries.type, "log"), inArray(memoryEntryAccountability.stepId, ids)))
    .orderBy(asc(memoryEntries.createdAt));
  // #465 F32: proof files are saved to memory_entry_sources (kind "file"), not to the detail's proofFileId column.
  const logIds = logs.map((l) => l.entry.id);
  const fileSources = logIds.length
    ? await db.select().from(memoryEntrySources).where(and(inArray(memoryEntrySources.entryId, logIds), eq(memoryEntrySources.kind, "file")))
    : [];
  const fileByLog = new Map(fileSources.map((f) => [f.entryId, f.refId]));
  return steps.map(({ entry, detail }) => {
    const judged = judgments.find((j) => j.stepId === entry.id);
    return {
      id: entry.id,
      ref: entryRef(entry.id),
      text: entry.text,
      date: entry.when!,
      goalPageId: entry.pageId,
      commitmentId: detail.commitmentId,
      ...(judged?.verdict ? { verdict: judged.verdict as Verdict, judgedAt: judged.at } : {}),
      logs: logs
        .filter((l) => l.detail.stepId === entry.id)
        .map((l) => {
          const proofFileId = fileByLog.get(l.entry.id) ?? l.detail.proofFileId;
          return {
            ref: entryRef(l.entry.id),
            text: l.entry.text,
            ...(l.detail.amountLabel ? { amount: [l.detail.amountValue, l.detail.amountLabel].filter(Boolean).join(" ") } : {}),
            ...(proofFileId ? { proofFile: `f:${proofFileId.slice(0, 8)}` } : {}),
          };
        }),
    };
  });
}

export interface Slip {
  commitmentRef: string;
  commitment: string;
  /** Their newest judged steps on this commitment that were missed, with none kept, partly kept or excused since. */
  missesInARow: number;
}

/** Each open commitment whose most recent judged step was missed, with how many in a row. */
export async function loadSlips(db: Db, testerId: string): Promise<Slip[]> {
  const commitments = await db.select().from(memoryEntries).where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
  const slips: Slip[] = [];
  const step = alias(memoryEntries, "slip_step");
  const stepDetail = alias(memoryEntryAccountability, "slip_step_detail");
  for (const c of commitments) {
    const recent = await db
      .select({ verdict: memoryEntryAccountability.verdict })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
      .innerJoin(step, eq(step.id, memoryEntryAccountability.judgmentStepId))
      .innerJoin(stepDetail, eq(stepDetail.entryId, step.id))
      .where(and(eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current"), eq(stepDetail.commitmentId, c.id)))
      .orderBy(desc(step.when), desc(memoryEntries.createdAt))
      .limit(14);
    const other = recent.findIndex((j) => j.verdict !== "missed");
    const missesInARow = other === -1 ? recent.length : other;
    if (missesInARow > 0) slips.push({ commitmentRef: entryRef(c.id), commitment: c.text, missesInARow });
  }
  return slips;
}

/** Whether they have something they've agreed to that's still running. */
export async function hasOpenCommitment(db: Db, testerId: string): Promise<boolean> {
  const [row] = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open"))).limit(1);
  return !!row;
}

// ---- Reflections, takeaways and the week's recap: notes on the goal page (#445, in place of step-day columns) ----

/** How a reflection note opens, so the one for a step can be found again (a later save replaces it). Keyed by step ref, not date, so two steps on one day each keep their reflection. */
export const reflectionHead = (date: string, stepRef?: string) => stepRef ? `Reflection on ${date} (${stepRef})` : `Reflection on ${date}`;
/** How a takeaway note opens: "Takeaway (applied): …". */
export const TAKEAWAY_HEAD = "Takeaway (";
export const takeawayHead = (evidence: string) => `${TAKEAWAY_HEAD}${evidence}): `;
/** How the note for a week's recap opens. */
export const recapHead = (sunday: string) => `Week recap, week ending ${sunday}`;

/** The current note on a page that opens with `head`, if there is one. */
export async function noteWithHead(db: Db, pageId: string, head: string): Promise<MemoryEntry | undefined> {
  const [row] = await db
    .select()
    .from(memoryEntries)
    .where(and(eq(memoryEntries.pageId, pageId), eq(memoryEntries.type, "note"), eq(memoryEntries.status, "current"), like(memoryEntries.text, `${head}%`)))
    .orderBy(desc(memoryEntries.createdAt))
    .limit(1);
  return row;
}
