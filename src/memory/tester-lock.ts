/**
 * Per-tester advisory lock: prevents the keeper and CLIs (rebuild, backfill, cleanup)
 * from writing the same tester's memory at the same time.
 *
 * Uses Postgres session-level advisory locks keyed on a stable hash of the tester UUID.
 * The lock and unlock MUST run on the same database connection (session-level locks are
 * per-connection). This module pins a dedicated connection from the pool for the lock's
 * lifetime, returning an `unlock` callback that releases on that same connection.
 */

/** Convert a UUID string to a bigint key for pg_advisory_lock (uses the first 8 hex chars → int32). */
function lockKey(testerId: string): number {
  // Use a fixed namespace (0x5A4F4800 = "ZOH\0") XORed with the first 8 hex chars
  // to avoid collisions with other advisory lock users.
  const hex = testerId.replace(/-/g, "").slice(0, 8);
  return (0x5A4F4800 ^ parseInt(hex, 16)) | 0; // signed 32-bit int
}

/** A query runner: either a pg.PoolClient or a PGlite instance — anything with `.query()`. */
interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** A pool that can check out a dedicated client. */
export interface LockPool {
  connect(): Promise<Queryable & { release(): void }>;
}

/**
 * Try to acquire a per-tester advisory lock (non-blocking).
 * Returns an `unlock` function if acquired, or `null` if another session holds the lock.
 * The unlock MUST be called when done (including on error) to release the pinned connection.
 */
export async function tryLockTester(pool: LockPool, testerId: string): Promise<(() => Promise<void>) | null> {
  const key = lockKey(testerId);
  const client = await pool.connect();
  try {
    const result = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [key]);
    if (!result.rows[0]?.locked) {
      client.release();
      return null;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try { await client.query("SELECT pg_advisory_unlock($1)", [key]); }
      finally { client.release(); }
    };
  } catch (err) {
    client.release();
    throw err;
  }
}

/**
 * Acquire a per-tester advisory lock (blocking — waits until available).
 * Returns an `unlock` function. Use for CLIs that must proceed (rebuild, backfill).
 */
export async function lockTester(pool: LockPool, testerId: string): Promise<() => Promise<void>> {
  const key = lockKey(testerId);
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [key]);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try { await client.query("SELECT pg_advisory_unlock($1)", [key]); }
      finally { client.release(); }
    };
  } catch (err) {
    client.release();
    throw err;
  }
}
