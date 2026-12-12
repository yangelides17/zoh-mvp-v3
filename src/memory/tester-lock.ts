/**
 * Per-tester advisory lock: prevents the keeper and CLIs (rebuild, backfill, cleanup)
 * from writing the same tester's memory at the same time.
 *
 * Uses Postgres session-level advisory locks keyed on a stable hash of the tester UUID.
 * pg_try_advisory_lock returns false when another session holds the lock.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

/** Convert a UUID string to a bigint key for pg_advisory_lock (uses the first 8 hex chars → int32). */
function lockKey(testerId: string): number {
  // Use a fixed namespace (0x5A4F4800 = "ZOH\0") XORed with the first 8 hex chars
  // to avoid collisions with other advisory lock users.
  const hex = testerId.replace(/-/g, "").slice(0, 8);
  return (0x5A4F4800 ^ parseInt(hex, 16)) | 0; // signed 32-bit int
}

/**
 * Try to acquire a per-tester advisory lock (non-blocking).
 * Returns true if the lock was acquired, false if another session holds it.
 */
export async function tryLockTester(db: Db, testerId: string): Promise<boolean> {
  const key = lockKey(testerId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- db.execute returns QueryResult or rows depending on driver
  const result: any = await db.execute(sql`SELECT pg_try_advisory_lock(${key}) AS locked`);
  const row = (result.rows ?? result)[0] as { locked: boolean } | undefined;
  return row?.locked ?? false;
}

/**
 * Acquire a per-tester advisory lock (blocking — waits until available).
 * Use for CLIs that must proceed (rebuild, backfill).
 */
export async function lockTester(db: Db, testerId: string): Promise<void> {
  const key = lockKey(testerId);
  await db.execute(sql`SELECT pg_advisory_lock(${key})`);
}

/**
 * Release a per-tester advisory lock.
 * Returns true if the lock was held on this connection and released, false otherwise.
 */
export async function unlockTester(db: Db, testerId: string): Promise<boolean> {
  const key = lockKey(testerId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- db.execute returns QueryResult or rows depending on driver
  const result: any = await db.execute(sql`SELECT pg_advisory_unlock(${key}) AS released`);
  const row = (result.rows ?? result)[0] as { released: boolean } | undefined;
  return row?.released ?? false;
}
