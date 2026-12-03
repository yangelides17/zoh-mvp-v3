import { buildApp } from "./app.js";
import { ConfigError, loadConfig, missingSettings } from "./config.js";
import { raiseAlert } from "./console/alerts.js";
import { createDb } from "./db/client.js";
import { testers } from "./db/schema.js";
import { safeError } from "./errors.js";
import type { ConsoleJobs } from "./console/jobs.js";
import type { MemoryKeeper } from "./memory/keeper.js";
import type { Dispatcher } from "./schedule/dispatcher.js";
import { appDeps, consoleJobsFor, memoryKeeperFor, dispatcherFor } from "./wiring.js";
import { syncRuleDefaults } from "./schedule/seed.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}

const { db, close: closeDb, migrate } = createDb(config.databaseUrl);
try {
  await migrate();
} catch (err) {
  console.error("Database migration failed:", safeError(err));
  process.exit(1);
}

// #261: sync rule defaults from the seed file (idempotent, copies missing rules to all testers).
// A failure here must never stop replies — log it, skip the planner, keep going.
let ruleSeedFailed = false;
let ruleSeedError: string | undefined;
try {
  await syncRuleDefaults(db);
} catch (err) {
  console.error("Rule default seeding failed (planner will be disabled):", safeError(err));
  ruleSeedFailed = true;
  ruleSeedError = String(safeError(err));
  // #261 follow-up #6: raise a founder alert for every tester so it's visible in the console
  try {
    const rows = await db.select({ id: testers.id }).from(testers).limit(10);
    const key = `rule_seed_failed:${new Date().toISOString().slice(0, 10)}`;
    const body = `Rule defaults failed to sync: ${ruleSeedError}; the planner is off`;
    for (const row of rows) {
      await raiseAlert(db, { testerId: row.id, topic: "rule_seed_failed", key, body, at: new Date() });
    }
  } catch { /* alert failure must not block startup */ }
}

// #261 PR 2: cancel stale pending entries left by the planner before the dispatcher existed.
// Runs once at first deploy; entries still in their window after a later restart stay pending.
try {
  const { scheduleEntries: se } = await import("./db/schema.js");
  const { and, eq, lt } = await import("drizzle-orm");
  const cancelled = await db
    .update(se)
    .set({ status: "cancelled", outcome: "before the dispatcher existed", updatedAt: new Date() })
    .where(and(eq(se.status, "pending"), lt(se.dueAt, new Date())))
    .returning({ id: se.id });
  if (cancelled.length > 0) console.log(`Cancelled ${cancelled.length} stale pending entries from before the dispatcher`);
} catch (err) {
  console.error("Failed to cancel stale entries:", safeError(err));
}

const deps = appDeps(config, db, {}, { version: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7), ruleSeedFailed, ruleSeedError });
const { app, queue } = await buildApp(deps);
let dispatcher: Dispatcher | undefined;
let keeper: MemoryKeeper | undefined;
let consoleJobs: ConsoleJobs | undefined;

const missing = missingSettings(config);
if (missing.length) app.log.warn({ missing }, "Some settings are missing; those features stay off until they are set");
if (ruleSeedFailed) app.log.error("Rule default seeding failed at startup; the nightly planner is disabled until the next deploy fixes it");

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal, inFlight: queue.size }, "Shutting down");
  await dispatcher?.stop();
  await keeper?.stop();
  await consoleJobs?.stop();
  await app.close();
  await Promise.race([queue.idle(), new Promise((r) => setTimeout(r, 20_000))]);
  await closeDb();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

try {
  await app.listen({ port: config.port, host: config.host });
} catch (err) {
  // "::" (IPv6 + IPv4) isn't available everywhere; fall back to IPv4 only.
  if ((err as NodeJS.ErrnoException).code === "EAFNOSUPPORT" && config.host === "::") {
    app.log.warn("IPv6 unavailable; listening on 0.0.0.0");
    await app.listen({ port: config.port, host: "0.0.0.0" });
  } else {
    throw err;
  }
}

// #261 PR 2: the dispatcher replaces the nudge loop. One tick a minute.
dispatcher = dispatcherFor(deps, app.log, { lineNumber: config.sendblue.number });
dispatcher.start();

// Coach memory: each tester's day is filed overnight (3 am their time); checked once a minute.
keeper = memoryKeeperFor(config, deps, app.log, { ruleSeedFailed });
keeper.start();

// Founder console: a one-line why on each alert, and weekly summaries Sunday 8 am Eastern; checked once a minute.
consoleJobs = consoleJobsFor(config, deps, app.log);
consoleJobs.start();
