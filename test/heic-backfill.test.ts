import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { messages } from "../src/db/schema.js";
import { convertStoredHeic } from "../src/media/heic-backfill.js";
import { sniffImageFormat } from "../src/media/images.js";
import { FakeMedia, ME, makeDb } from "./helpers.js";

describe("turning stored HEIC photos into JPEGs, once", () => {
  it("converts their HEIC photos, leaves everything else, lists first, and finds nothing the second time", async () => {
    const { db } = await makeDb();
    const media = new FakeMedia();
    const heic = new Uint8Array(await readFile(new URL("./fixtures/tiny.heic", import.meta.url)));
    const photo = async (key: string, contentType: string, bytes: Uint8Array, extra: Partial<typeof messages.$inferInsert> = {}) => {
      await media.put(key, bytes, contentType);
      const [row] = await db
        .insert(messages)
        .values({ direction: "inbound", contactNumber: ME, mediaUrl: `https://cdn.example/${key}`, mediaKey: key, mediaContentType: contentType, ...extra })
        .returning();
      return row!;
    };
    const theirs = await photo("media/19085550100/a.heic", "image/heic", heic);
    const jpeg = await photo("media/19085550100/b.jpg", "image/jpeg", new Uint8Array([0xff, 0xd8, 0xff, 1]));
    // A founder's file: its key may also sit on a console line, so it's left alone.
    const ours = await photo("console/t1/c.heic", "image/heic", heic, { direction: "outbound" });
    const log: string[] = [];
    const run = (write: boolean) => convertStoredHeic(db, media, { write, log: (l) => log.push(l) });

    expect(await run(false)).toMatchObject({ found: 1, converted: 0 });
    expect(media.objects.has("media/19085550100/a.heic")).toBe(true);
    expect(log.join("\n")).toContain("would convert");

    expect(await run(true)).toMatchObject({ found: 1, converted: 1, failed: 0 });
    const [after] = await db.select().from(messages).where(eq(messages.id, theirs.id));
    expect(after).toMatchObject({ mediaKey: "media/19085550100/a.jpg", mediaContentType: "image/jpeg" });
    expect(sniffImageFormat(media.objects.get("media/19085550100/a.jpg")!.bytes)).toBe("jpeg");
    expect(media.objects.has("media/19085550100/a.heic")).toBe(false);
    for (const row of [jpeg, ours]) expect((await db.select().from(messages).where(eq(messages.id, row.id)))[0]!.mediaKey).toBe(row.mediaKey);
    expect(media.objects.has("console/t1/c.heic")).toBe(true);

    expect(await run(true)).toMatchObject({ found: 0, converted: 0 });
    // Keys hold their number: the log names messages only.
    expect(log.join("\n")).not.toContain("19085550100");
  });
});
