import { and, eq, ilike, isNotNull, isNull, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages } from "../db/schema.js";
import { heicToJpeg, sniffImageFormat } from "./images.js";
import type { MediaStore } from "./storage.js";

/**
 * One-off: the iPhone HEIC photos testers sent before inbound kept them as JPEGs, turned into JPEGs so the console
 * can show them in Chrome. Only their own photos (inbound, under media/): a founder's file can be shared with a
 * console line. Safe to run again: a converted photo is no longer HEIC. Without `write` it only lists them.
 */
export async function convertStoredHeic(db: Db, media: MediaStore, opts: { write: boolean; log: (line: string) => void }) {
  const rows = await db
    .select({ id: messages.id, key: messages.mediaKey })
    .from(messages)
    .where(
      and(
        eq(messages.direction, "inbound"),
        isNotNull(messages.mediaKey),
        isNull(messages.mediaDeletedAt),
        ilike(messages.mediaKey, "media/%"),
        or(ilike(messages.mediaContentType, "image/hei%"), ilike(messages.mediaKey, "%.hei_")),
      ),
    );
  const done = { converted: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    const key = row.key!;
    try {
      const object = await media.get(key);
      if (!object || sniffImageFormat(object.bytes) !== "heic") {
        opts.log(`skip ${row.id}: ${object ? "not HEIC" : "not in the bucket"}`);
        done.skipped++;
        continue;
      }
      const newKey = key.replace(/\.[^./]+$/, "") + ".jpg";
      if (!opts.write) {
        opts.log(`would convert ${row.id}: ${key} -> ${newKey}`);
        continue;
      }
      await media.put(newKey, await heicToJpeg(object.bytes), "image/jpeg");
      await db.update(messages).set({ mediaKey: newKey, mediaContentType: "image/jpeg" }).where(eq(messages.id, row.id));
      // Only once the message points at the JPEG; a failed delete leaves a spare file, never a broken photo.
      if (newKey !== key) await media.delete(key);
      opts.log(`converted ${row.id}`);
      done.converted++;
    } catch (err) {
      opts.log(`failed ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
      done.failed++;
    }
  }
  opts.log(`${rows.length} found: ${done.converted} converted, ${done.skipped} skipped, ${done.failed} failed${opts.write ? "" : " (dry run: add --write to convert)"}`);
  return { found: rows.length, ...done };
}
