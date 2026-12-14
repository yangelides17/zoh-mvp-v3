/**
 * #432: the blocked list. A founder blocks a number when deleting its tester (spam); a text from it is then
 * dropped before anything is stored, so a deleted number stays deleted.
 */
import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { blockedNumbers, type BlockedNumber } from "../db/schema.js";

export async function isBlocked(db: Db, phone: string): Promise<boolean> {
  const rows = await db.select({ id: blockedNumbers.id }).from(blockedNumbers).where(eq(blockedNumbers.phone, phone)).limit(1);
  return rows.length > 0;
}

export async function blockNumber(db: Db, phone: string, by: string, at: Date): Promise<void> {
  await db.insert(blockedNumbers).values({ phone, blockedBy: by, blockedAt: at }).onConflictDoNothing({ target: blockedNumbers.phone });
}

export async function unblockNumber(db: Db, id: string): Promise<void> {
  await db.delete(blockedNumbers).where(eq(blockedNumbers.id, id));
}

export function listBlocked(db: Db): Promise<BlockedNumber[]> {
  return db.select().from(blockedNumbers).orderBy(desc(blockedNumbers.blockedAt));
}
