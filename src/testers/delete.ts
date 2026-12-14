/**
 * #432: a founder deletes a tester from the console: everything stored for the number goes (the tester and what
 * hangs off it, their texts, their files in the bucket), and the number is blocked unless the founder unticks it.
 * This is the app's own path for removing a number on production.
 */
import { and, count, eq, isNotNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkpoints, consoleMessages, messages, onboardingCalls, scheduleEntries, testers, type Tester } from "../db/schema.js";
import { BLAST_FOLDER, type MediaStore } from "../media/storage.js";
import type { ReplyLines } from "../pipeline/conversation.js";
import type { SendblueClient } from "../sendblue/client.js";
import { deleteCheckpoint, homeNameFor } from "../checkpoint/operations.js";
import { blockNumber } from "./blocked.js";
import { whileLoading } from "./clock.js";
import { getTesterByPhone } from "./testers.js";

/** How long a delete waits for a reply that's being written before giving up. */
const REPLY_WAIT_MS = 30_000;

/** A delete that didn't happen, with a line the founder can read. */
export class DeleteError extends Error {}

export interface DeleteCounts {
  textsIn: number;
  textsOut: number;
  files: number;
  scheduled: number;
}

/** Every bucket key the database holds for this tester (the registry's storage-key columns, #345). */
async function storedKeys(db: Db, tester: Tester): Promise<string[]> {
  const texts = await db.select({ key: messages.mediaKey }).from(messages).where(and(eq(messages.contactNumber, tester.phone), isNotNull(messages.mediaKey)));
  const attachments = await db.select({ key: consoleMessages.mediaKey }).from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), isNotNull(consoleMessages.mediaKey)));
  const calls = await db.select({ a: onboardingCalls.recordingKey, b: onboardingCalls.rec2Key }).from(onboardingCalls).where(eq(onboardingCalls.testerId, tester.id));
  const keys = [...texts.map((r) => r.key), ...attachments.map((r) => r.key), ...calls.flatMap((r) => [r.a, r.b])];
  // #435: a blast's file is one copy on every recipient's thread: it isn't this tester's to remove.
  return [...new Set(keys.filter((k): k is string => !!k && !k.startsWith(BLAST_FOLDER)))];
}

/** What the confirm step shows before a delete. */
export async function deleteCounts(db: Db, tester: Tester): Promise<DeleteCounts> {
  const texts = await db.select({ direction: messages.direction, n: count() }).from(messages).where(eq(messages.contactNumber, tester.phone)).groupBy(messages.direction);
  const [pending] = await db.select({ n: count() }).from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.status, "pending")));
  const of = (direction: string) => texts.find((t) => t.direction === direction)?.n ?? 0;
  return { textsIn: of("inbound"), textsOut: of("outbound"), files: (await storedKeys(db, tester)).length, scheduled: pending?.n ?? 0 };
}

/**
 * Deletes the tester. Scheduled texts skip them while it runs (the checkpoint load's pause), and a reply being
 * written is waited for; one still running after that stops the delete, so nothing is stored again after it.
 * Returns the bucket keys that couldn't be removed (the rows are gone either way).
 */
export async function deleteTester(
  db: Db,
  media: MediaStore | undefined,
  tester: Tester,
  opts: { block: boolean; by: string; at: Date; lines?: ReplyLines },
): Promise<{ filesLeft: string[] }> {
  const filesLeft: string[] = [];
  await whileLoading(tester.id, async () => {
    const line = opts.lines?.line(tester.phone);
    const start = Date.now();
    while (line?.running && Date.now() - start < REPLY_WAIT_MS) await new Promise((r) => setTimeout(r, 100));
    if (line?.running) throw new DeleteError("ZOH is still writing a reply to this number. Try again in a minute.");

    // Collected before any row goes: afterwards nothing says which files were theirs.
    const keys = await storedKeys(db, tester);
    // Checkpoints that are this number's own: its auto-saves and its home. Named ones are shared fixtures and stay.
    const own = await db.select().from(checkpoints).where(eq(checkpoints.sourcePhone, tester.phone));
    const ownCheckpoints = own.filter((c) => c.autosaveFor === tester.phone || c.name === homeNameFor(tester.phone));

    // Blocked first, so a text arriving mid-delete can't bring the tester back.
    if (opts.block) await blockNumber(db, tester.phone, opts.by, opts.at);
    await db.transaction(async (tx) => {
      // Texts are stored by number, not by tester; every tester_id foreign key cascades.
      await tx.delete(messages).where(eq(messages.contactNumber, tester.phone));
      await tx.delete(testers).where(eq(testers.id, tester.id));
    });

    if (!media) return;
    const remove = async (key: string) => {
      try {
        await media.delete(key);
      } catch {
        filesLeft.push(key);
      }
    };
    try {
      // The number's own folder too, for a file whose row never got its key.
      keys.push(...(await media.list(`media/${tester.phone.replace(/\D/g, "")}/`)));
      // Exports are named by last 4 digits: another tester's export with the same ending can be made again.
      keys.push(...(await media.list(`exports/export-${tester.phone.slice(-4)}-`)));
    } catch {
      filesLeft.push("(the number's folder couldn't be listed)");
    }
    for (const key of new Set(keys)) await remove(key);
    for (const c of ownCheckpoints) {
      try {
        await deleteCheckpoint(db, media, c.name);
      } catch {
        filesLeft.push(c.bundleKey);
      }
    }
  });
  return { filesLeft };
}

/**
 * The last gate before Sendblue: a text only goes to a number that still has a tester. A scheduled text that was
 * being written when its tester was deleted stops here, so a deleted number never gets another text.
 */
export function onlyToTesters(db: Db, sendblue: SendblueClient): SendblueClient {
  return {
    sendTypingIndicator: (number, state) => sendblue.sendTypingIndicator(number, state),
    optIn: (number) => sendblue.optIn(number),
    uploadFile: (file) => sendblue.uploadFile(file),
    async sendMessage(input) {
      if (!(await getTesterByPhone(db, input.number))) throw new Error("No tester for this number (deleted): not sent");
      return sendblue.sendMessage(input);
    },
  };
}
