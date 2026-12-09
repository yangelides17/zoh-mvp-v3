/**
 * #345: Checkpoint operations — save, load, delete, status.
 * Called by text commands and the console UI.
 */

import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkpoints, testers, type Checkpoint, type Tester } from "../db/schema.js";
import type { MediaStore } from "../media/storage.js";
import { exportBundle, importBundle, currentMigrationIdx, type Bundle } from "./bundle.js";
import { testerNow, aheadBy, whileLoading } from "../testers/clock.js";
import { updateTester } from "../testers/testers.js";
import { linesOf, type PipelineDeps } from "../pipeline/inbound.js";
import { migrationsFolder } from "../db/paths.js";

/** How many autosaves to keep per founder. */
const MAX_AUTOSAVES = 5;

// ---- Save ----

export interface SaveResult {
  checkpoint: Checkpoint;
}

export async function saveCheckpoint(
  db: Db,
  media: MediaStore,
  tester: Tester,
  name: string,
  note?: string,
  createdBy = "founder",
): Promise<SaveResult> {
  const now = new Date();
  const at = testerNow(tester, now);
  const migrationIdx = currentMigrationIdx(migrationsFolder);

  // Export the tester's data
  const bundle = await exportBundle({
    db, media, testerId: tester.id, testerPhone: tester.phone,
    migrationIdx, takenAt: at, embedMedia: true,
  });

  // Store the bundle in staging's bucket
  const bundleKey = `checkpoints/${name}/bundle.json`;
  const bundleBytes = new TextEncoder().encode(JSON.stringify(bundle));
  await media.put(bundleKey, bundleBytes, "application/json");

  // Create the checkpoint row
  const [row] = await db.insert(checkpoints).values({
    name, note, takenAt: at, migrationIdx, sourcePhone: tester.phone,
    bundleKey, createdBy,
  }).returning();

  return { checkpoint: row! };
}

// ---- Load ----

export interface LoadResult {
  checkpointName: string;
  takenAt: Date;
  clockOffsetMs: number;
}

/**
 * Loads a checkpoint into a tester's account.
 *
 * 1. Auto-saves current state (as "home" if no home exists, else an autosave)
 * 2. Pauses the tester's replies and dispatching
 * 3. Waits for in-flight work to finish
 * 4. Swaps the data
 * 5. Sets the clock
 * 6. Resumes
 */
export async function loadCheckpoint(
  db: Db,
  media: MediaStore,
  tester: Tester,
  name: string,
  deps?: Pick<PipelineDeps, "lines">,
): Promise<LoadResult> {
  // "load home" resolves to the founder's per-phone home checkpoint
  const isLoadHome = name === "home";
  if (isLoadHome) name = homeNameFor(tester.phone);

  // Find the checkpoint
  const [ckpt] = await db.select().from(checkpoints).where(eq(checkpoints.name, name));
  if (!ckpt) throw new Error(`Checkpoint "${name}" not found`);

  // Auto-save only when the founder is running as themselves (not on a loaded checkpoint).
  // Test data from someone else's checkpoint is disposable — don't save it.
  if (!tester.loadedCheckpoint) {
    await autoSave(db, media, tester);
  }

  // Load inside the loading lock
  let result!: LoadResult;
  await whileLoading(tester.id, async () => {
    // Wait for the reply line to drain
    if (deps?.lines) {
      const line = deps.lines.line(tester.phone);
      // Wait up to 30s for the reply to finish
      const start = Date.now();
      while (line.running && Date.now() - start < 30_000) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    // Read the bundle
    const bundleFile = await media.get(ckpt.bundleKey);
    if (!bundleFile) throw new Error(`Bundle not found at ${ckpt.bundleKey}`);
    const bundle: Bundle = JSON.parse(new TextDecoder().decode(bundleFile.bytes));

    // Import the bundle
    await importBundle({
      db, media, bundle,
      targetTesterId: tester.id,
      targetPhone: tester.phone,
      checkpointName: name,
    });

    // Set the clock to the checkpoint's moment and force route to staging
    // (the loaded tester may have route = "production", but checkpoints only run on staging)
    const now = new Date();
    const clockOffsetMs = ckpt.takenAt.getTime() - now.getTime();
    await updateTester(db, tester.id, {
      clockOffsetMs,
      // Loading home means the founder is back to their own account — clear loadedCheckpoint.
      // Loading anything else marks them as on that checkpoint.
      loadedCheckpoint: isLoadHome ? null : name,
      loadedAt: isLoadHome ? null : now,
      route: "staging",
    });

    result = { checkpointName: name, takenAt: ckpt.takenAt, clockOffsetMs };
  });

  return result;
}

/** The home checkpoint name for a founder, unique per phone. */
export function homeNameFor(phone: string): string {
  return `home-${phone.slice(-4)}`;
}

/** Auto-save: "home" on first load (never overwritten), else an autosave. Cleans up old autosaves. */
async function autoSave(db: Db, media: MediaStore, tester: Tester): Promise<void> {
  const homeName = homeNameFor(tester.phone);
  const [home] = await db.select().from(checkpoints).where(eq(checkpoints.name, homeName));

  if (!home) {
    // First load ever: save the current account as home (once).
    await saveCheckpoint(db, media, tester, homeName, "Auto-saved home state", "autosave");
    await db.update(checkpoints).set({ isAutosave: false, autosaveFor: tester.phone }).where(eq(checkpoints.name, homeName));
    return;
  }

  // Subsequent loads: save as autosave
  const autosaveName = `autosave-${Date.now()}`;
  await saveCheckpoint(db, media, tester, autosaveName, undefined, "autosave");
  await db.update(checkpoints).set({ isAutosave: true, autosaveFor: tester.phone }).where(eq(checkpoints.name, autosaveName));

  // Clean up old autosaves (keep last MAX_AUTOSAVES)
  const autosaves = await db.select().from(checkpoints)
    .where(and(eq(checkpoints.isAutosave, true), eq(checkpoints.autosaveFor, tester.phone)))
    .orderBy(desc(checkpoints.createdAt));

  if (autosaves.length > MAX_AUTOSAVES) {
    for (const old of autosaves.slice(MAX_AUTOSAVES)) {
      await deleteCheckpoint(db, media, old.name);
    }
  }
}

// ---- Clock real ----

export async function clockReal(db: Db, testerId: string): Promise<void> {
  await updateTester(db, testerId, { clockOffsetMs: 0 });
}

// ---- Delete ----

export async function deleteCheckpoint(db: Db, media: MediaStore, name: string): Promise<boolean> {
  const [ckpt] = await db.select().from(checkpoints).where(eq(checkpoints.name, name));
  if (!ckpt) return false;

  // Delete media files under the checkpoint's prefix
  const keys = await media.list(`checkpoints/${name}/`);
  for (const key of keys) {
    await media.delete(key);
  }

  // Delete the checkpoint row
  await db.delete(checkpoints).where(eq(checkpoints.id, ckpt.id));
  return true;
}

// ---- Status ----

export interface CheckpointStatus {
  loaded: boolean;
  checkpointName?: string;
  loadedAt?: Date;
  clockOffsetMs: number;
  clockDescription: string;
}

export function checkpointStatus(tester: Tester): CheckpointStatus {
  const loaded = !!tester.loadedCheckpoint;
  const ms = tester.clockOffsetMs;
  let clockDescription = "real time";
  if (ms > 0) clockDescription = `${aheadBy(ms)} ahead`;
  else if (ms < 0) clockDescription = `${aheadBy(-ms)} behind`;

  return {
    loaded,
    checkpointName: tester.loadedCheckpoint ?? undefined,
    loadedAt: tester.loadedAt ?? undefined,
    clockOffsetMs: ms,
    clockDescription,
  };
}

// ---- List ----

export async function listCheckpoints(db: Db, limit = 10): Promise<Checkpoint[]> {
  return db.select().from(checkpoints)
    .where(eq(checkpoints.isAutosave, false))
    .orderBy(desc(checkpoints.createdAt))
    .limit(limit);
}
