#!/usr/bin/env tsx
/**
 * #445 (layer 5): migrate testers from the old plan/step_day system to the new accountability system.
 *
 * Local:   npm run migrate:testers -- <last4> [--dry-run] [--all] [--production] [--goal-page <last4>=p:xxx]
 * Railway: railway ssh -e <env> -s app -- node dist/migration/migrate-cli.js <last4> [--all] [--production]
 *
 * --dry-run: show what would happen without writing anything.
 * --all: migrate every tester with old-system data.
 * --production: required on production.
 * --goal-page <last4>=p:xxx: resolve an ambiguous goal page match.
 */

import { and, eq, like, sql } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { memoryEntryAccountability, plans, testers, testerGoals, type Tester } from "../db/schema.js";
import { maskNumber } from "../pipeline/inbound.js";
import { ownsNumber, type Routing } from "../testers/env.js";
import { lockTester } from "../memory/tester-lock.js";
import { saveCheckpoint } from "../checkpoint/operations.js";
import { formatReport, isMigrated, migrateTester, ROLLBACK_WARNING, type MigrateOptions } from "./migrate.js";
import { memoryEntries } from "../db/schema.js";

function usage(): never {
  console.error("Usage: node dist/migration/migrate-cli.js <last4> | --all [--dry-run] [--production] [--goal-page <last4>=p:xxx]");
  process.exit(1);
}

// ── Parse args ───────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const allFlag = args.includes("--all");
const productionFlag = args.includes("--production");
const digits = args.find((a) => /^\d{4,}$/.test(a));

if (!allFlag && !digits) usage();

// Parse --goal-page overrides: --goal-page 1234=p:abcd1234
const goalPageOverrides = new Map<string, string>();
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--goal-page" && args[i + 1]) {
    const [last4, pageRef] = args[i + 1]!.split("=");
    if (last4 && pageRef) {
      // We'll resolve the last4 to a tester ID later
      goalPageOverrides.set(last4, pageRef);
    }
  }
}

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) { console.error("DATABASE_URL is required."); process.exit(1); }

// ── Main ─────────────────────────────────────────────────────────────────

const { db, pool, close } = createDb(dbUrl);

try {
  // Production gate
  const appEnv = (process.env.RAILWAY_ENVIRONMENT ?? "production") as "staging" | "production";
  if (appEnv === "production" && !productionFlag) {
    console.error("Refusing to run on production without --production flag.");
    process.exit(1);
  }

  const routing: Routing = {
    appEnv,
    devNumbers: (process.env.DEV_NUMBERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };

  // Find testers to migrate
  let testersToMigrate: Tester[];
  if (allFlag) {
    // Every tester with old-system data
    const withPlans = await db.selectDistinct({ testerId: plans.testerId }).from(plans);
    const withGoals = await db.selectDistinct({ testerId: testerGoals.testerId }).from(testerGoals);
    const ids = [...new Set([...withPlans.map((r) => r.testerId), ...withGoals.map((r) => r.testerId)])];
    testersToMigrate = ids.length > 0
      ? await db.select().from(testers).where(sql`${testers.id} = ANY(${ids})`)
      : [];
  } else {
    const found = await db.select().from(testers).where(like(testers.phone, `%${digits}`));
    if (found.length !== 1) {
      console.error(found.length ? `${found.length} testers end in ${digits}; give more digits.` : `No tester ends in ${digits}.`);
      process.exit(1);
    }
    testersToMigrate = [found[0]!];
  }

  if (testersToMigrate.length === 0) {
    console.log("No testers with old-system data found.");
    process.exit(0);
  }

  console.log(`\n${dryRun ? "DRY RUN" : "MIGRATING"}: ${testersToMigrate.length} tester(s)\n`);
  console.log(ROLLBACK_WARNING);
  console.log("");

  // Resolve --goal-page overrides from last4 to tester IDs
  const resolvedOverrides = new Map<string, string>();
  for (const [last4, pageRef] of goalPageOverrides) {
    const match = testersToMigrate.find((t) => t.phone.endsWith(last4));
    if (match) resolvedOverrides.set(match.id, pageRef);
    else console.warn(`--goal-page: no tester ending in ${last4}`);
  }

  const opts: MigrateOptions = { dryRun, goalPageOverrides: resolvedOverrides };

  let migrated = 0;
  let skipped = 0;
  let ambiguous = 0;

  for (const tester of testersToMigrate) {
    console.log(`\n── ${tester.name ?? "(no name)"} ${maskNumber(tester.phone)} ──`);

    // Check ownership
    if (!(await ownsNumber(db, routing, tester.phone))) {
      console.log("  SKIPPED: this app doesn't own this number");
      skipped++;
      continue;
    }

    // Acquire advisory lock
    let unlock: (() => Promise<void>) | undefined;
    if (!dryRun) {
      unlock = await lockTester(pool, tester.id);
      console.log("  Advisory lock acquired.");
    }

    try {
      // Auto-checkpoint before apply (not in dry-run)
      if (!dryRun) {
        try {
          const { makeMedia } = await import("../wiring.js");
          const { loadConfig } = await import("../config.js");
          const media = makeMedia(loadConfig());
          if (media) {
            await saveCheckpoint(db, media, tester, `pre-migrate-${tester.phone.slice(-4)}`, "Auto-saved before migration", "migration");
            console.log("  Checkpoint saved.");
          } else {
            console.warn("  ⚠ No media store configured — skipping auto-checkpoint.");
          }
        } catch (err) {
          console.warn(`  ⚠ Checkpoint failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const result = await migrateTester(db, tester, opts);
      console.log(formatReport(result));

      if (result.goalPageAmbiguous) ambiguous++;
      else if (result.skipped) skipped++;
      else migrated++;
    } finally {
      await unlock?.();
    }
  }

  console.log(`\n── Summary ──`);
  console.log(`  ${dryRun ? "Would migrate" : "Migrated"}: ${migrated}`);
  console.log(`  Skipped: ${skipped}`);
  if (ambiguous > 0) console.log(`  ⚠ Ambiguous (needs --goal-page): ${ambiguous}`);

} finally {
  await close();
}
