import { and, asc, eq, isNull, notInArray, or, sql } from "drizzle-orm";
import { alertFailure } from "../console/alerts.js";
import { mergeTimings, updateMessage } from "../db/messages.js";
import { messages, type Message } from "../db/schema.js";
import { getTesterByPhone } from "../testers/testers.js";
import { linesOf, maskNumber, processInbound, type PipelineDeps } from "./inbound.js";
import type { TaskQueue } from "./task-queue.js";

/**
 * #381: a text is picked up only once it's this old. A new deployment starts before the old one is told to stop,
 * and the old one may still be finishing the reply, so this must stay longer than Railway's draining time (60 s,
 * docs/reference.md): sooner, and both apps would answer.
 */
export const RESUME_AFTER_MS = 2 * 60_000;
/** #381: past this, a reply out of nowhere would read strangely: the founders hear instead. */
export const RESUME_MAX_AGE_MS = 24 * 60 * 60_000;

/** Every status that means a text's handling finished, with or without a reply. */
const FINISHED = ["REPLIED", "REPLIED_WITH_ERRORS", "REPLY_DROPPED", "RECEIVED_NOT_ALLOWED", "RECEIVED_OTHER_APP"];

/**
 * #381: finds texts the app accepted but never finished handling (the app restarted or the reply broke while it
 * was being written) and puts them back through the normal reply path, once each. Run once a minute. Returns how
 * many it picked up.
 */
export async function resumeUnanswered(deps: PipelineDeps, queue: TaskQueue): Promise<number> {
  const { db, log } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const lines = linesOf(deps);
  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.direction, "inbound"),
        // Only texts stored since this shipped: nothing from older history is ever picked up.
        sql`${messages.timings}->>'resumable' = '1'`,
        or(isNull(messages.status), notInArray(messages.status, FINISHED)),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id));

  let resumed = 0;
  for (const row of rows) {
    // Real arrival time, never the tester's clock (a dev account's may have jumped).
    const age = now.getTime() - Date.parse(String(row.timings.webhook_received_at));
    if (!(age >= RESUME_AFTER_MS)) continue;
    // This app is working on it (or on a reply that will answer it).
    if (lines.handling.has(row.id) || lines.isReplying(row.contactNumber)) continue;
    const ctx = { messageId: row.id, contact: maskNumber(row.contactNumber) };

    if (row.timings.reply_sending_at) {
      // The app stopped between sending the reply and recording it: it very likely went out, so it isn't sent again.
      log.warn(ctx, "A reply may have been sent just before a restart; not sent again");
      await updateMessage(db, row.id, { status: "REPLIED_WITH_ERRORS", error: "reply may have been sent just before a restart; not sent again" });
      continue;
    }
    if (row.timings.resumed_at) {
      // One pick-up per text, so a text that breaks the app can't loop.
      log.error(ctx, "A text picked up after a restart still wasn't answered; not tried again");
      await giveUp(deps, row, "REPLIED_WITH_ERRORS", "A text wasn't answered, even after one more try: check their messages", now);
      continue;
    }
    if (age > RESUME_MAX_AGE_MS) {
      log.error(ctx, "A text sat unanswered for over a day; not answered now");
      await giveUp(deps, row, "REPLY_DROPPED", "A text sat unanswered for over a day: check their messages", now);
      continue;
    }
    const tester = await getTesterByPhone(db, row.contactNumber);
    if (tester?.stoppedAt && tester.stoppedAt >= row.createdAt) {
      // They said stop after this text: a reply now would undo it.
      await updateMessage(db, row.id, { status: "REPLY_DROPPED", error: null });
      continue;
    }

    // Marked before it runs, so a text that takes the app down is never picked up twice.
    await mergeTimings(db, row.id, { resumed_at: now.toISOString() });
    log.info({ ...ctx, event: "reply.resumed", age_ms: age }, "reply.resumed");
    queue.run(() => processInbound(deps, row));
    resumed++;
  }
  return resumed;
}

async function giveUp(deps: PipelineDeps, row: Message, status: string, what: string, now: Date): Promise<void> {
  await updateMessage(deps.db, row.id, { status, error: what });
  const tester = await getTesterByPhone(deps.db, row.contactNumber);
  if (tester) await alertFailure(deps.db, tester.id, what, now);
}
