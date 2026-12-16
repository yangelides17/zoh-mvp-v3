#!/usr/bin/env tsx
/**
 * #445 (layer 5): migrate testers from the old plan/step_day system to the new accountability system.
 *
 * Local:   npm run migrate:testers -- <last4> [--dry-run] [--all] [--production] [--goal-page <last4>:<goalSlug>=p:xxx]
 * Railway: railway ssh -e <env> -s app -- node dist/migration/migrate-cli.js <last4> [--all] [--production]
 *
 * --dry-run: show what would happen (runs the real migration in a rolled-back transaction).
 * --all: migrate every tester with old-system data.
 * --production: required on production.
 * --goal-page <last4>:<goalSlug>=p:xxx: resolve an ambiguous goal page match.
 */

import { and, eq, inArray, like, sql } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { plans, testers, testerGoals, type Tester } from "../db/schema.js";
import { maskNumber } from "../pipeline/inbound.js";
import { ownsNumber, type Routing } from "../testers/env.js";
import { lockTester } from "../memory/tester-lock.js";
import { saveCheckpoint } from "../checkpoint/operations.js";
import { formatReport, isMigrated, migrateTester, ROLLBACK_WARNING, type MigrateOptions } from "./migrate.js";

function usage(): never {
  console.error("Usage: node dist/migration/migrate-cli.js <last4> | --all [--dry-run] [--production] [--goal-page <last4>:<goalSlug>=p:xxx]");
  process.exit(1);
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const allFlag = args.includes("--all");
const productionFlag = args.includes("--production");
const digits = args.find((a) => /^\d{4,}$/.test(a));

if (!allFlag && !digits) usage();

// Parse --goal-page overrides: --goal-page 1234:fun_skill=p:abcd1234
const goalPageArgs = new Map<string, string>();
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--goal-page" && args[i + 1]) {
    const [key, pageRef] = args[i + 1]!.split("=");
    if (key && pageRef) goalPageArgs.set(key, pageRef);
  }
}

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) { console.error("DATABASE_URL is required."); process.exit(1); }

const { db, pool, close } = createDb(dbUrl);

try {
  const appEnv = (process.env.RAILWAY_ENVIRONMENT ?? "production") as "staging" | "production";
  if (appEnv === "production" && !productionFlag) {
    console.error("Refusing to run on production without --production flag.");
    process.exit(1);
  }

  const routing: Routing = {
    appEnv,
    devNumbers: (process.env.DEV_NUMBERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };

  let testersToMigrate: Tester[];
  if (allFlag) {
    const withPlans = await db.selectDistinct({ testerId: plans.testerId }).from(plans);
    const withGoals = await db.selectDistinct({ testerId: testerGoals.testerId }).from(testerGoals);
    const ids = [...new Set([...withPlans.map((r) => r.testerId), ...withGoals.map((r) => r.testerId)])];
    testersToMigrate = ids.length > 0
      ? await db.select().from(testers).where(inArray(testers.id, ids))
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

  // Resolve --goal-page overrides: "1234:fun_skill" → "testerId:goalSlug"
  const resolvedOverrides = new Map<string, string>();
  for (const [key, pageRef] of goalPageArgs) {
    const [last4, goalSlug] = key.split(":");
    if (!last4 || !goalSlug) { console.warn(`--goal-page: bad format "${key}" (expected <last4>:<goalSlug>=p:xxx)`); continue; }
    const match = testersToMigrate.find((t) => t.phone.endsWith(last4));
    if (match) resolvedOverrides.set(`${match.id}:${goalSlug}`, pageRef);
    else console.warn(`--goal-page: no tester ending in ${last4}`);
  }

  const opts: MigrateOptions = { dryRun, goalPageOverrides: resolvedOverrides };
  let migrated = 0, skipped = 0;

  for (const tester of testersToMigrate) {
    console.log(`\n── ${tester.name ?? "(no name)"} ${maskNumber(tester.phone)} ──`);

    if (!(await ownsNumber(db, routing, tester.phone))) {
      console.log("  SKIPPED: this app doesn't own this number");
      skipped++;
      continue;
    }

    let unlock: (() => Promise<void>) | undefined;
    if (!dryRun) {
      unlock = await lockTester(pool, tester.id);
      console.log("  Advisory lock acquired.");
    }

    try {
      // Checkpoint must succeed before apply (not in dry-run)
      if (!dryRun) {
        const { makeMedia } = await import("../wiring.js");
        const { loadConfig } = await import("../config.js");
        const media = makeMedia(loadConfig());
        if (!media) {
          console.error("  STOPPED: no media store configured — checkpoint required before migration.");
          skipped++;
          continue;
        }
        try {
          await saveCheckpoint(db, media, tester, `pre-migrate-${tester.phone.slice(-4)}`, "Auto-saved before migration", "migration");
          console.log("  Checkpoint saved.");
        } catch (err) {
          console.error(`  STOPPED: checkpoint failed — ${err instanceof Error ? err.message : String(err)}`);
          skipped++;
          continue;
        }
      }

      const result = await migrateTester(db, tester, opts);
      console.log(formatReport(result));

      if (result.skipped) skipped++;
      else migrated++;
    } finally {
      await unlock?.();
    }
  }

  console.log(`\n── Summary ──`);
  console.log(`  ${dryRun ? "Would migrate" : "Migrated"}: ${migrated}`);
  console.log(`  Skipped: ${skipped}`);

} finally {
  await close();
}
