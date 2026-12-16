import type { Db } from "../db/client.js";
import { deleteMemoryKeepAccountability } from "./store.js";

/**
 * #465 F5: the rebuild's delete step, extracted for testing. Deletes memory
 * but keeps accountability entries (commitments, rhythms, steps, logs, verdicts)
 * and forget topics. The CLI calls this, and tests call it too.
 */
export async function rebuildDelete(db: Db, testerId: string): Promise<void> {
  await deleteMemoryKeepAccountability(db, testerId);
}
