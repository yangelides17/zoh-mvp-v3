import { buildApp } from "./app.js";
import { ConfigError, loadConfig, missingSettings } from "./config.js";
import { raiseAlert } from "./console/alerts.js";
import { createDb } from "./db/client.js";
import { testers } from "./db/schema.js";
import { safeError } from "./errors.js";
import { RESUME_AFTER_MS } from "./pipeline/resume.js";
import type { ConsoleJobs } from "./console/jobs.js";
import type { MemoryKeeper } from "./memory/keeper.js";
import type { Dispatcher } from "./schedule/dispatcher.js";
import { appDeps, consoleJobsFor, memoryKeeperFor, dispatcherFor } from "./wiring.js";
import { syncRuleDefaults } from "./schedule/seed.js";
import { setupXray } from "./xray/xray.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}

const { db, pool, close: closeDb, migrate } = createDb(config.databaseUrl);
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
    // utc-ok: server-side daily dedup key
    const key = `rule_seed_failed:${new Date().toISOString().slice(0, 10)}`;
    const body = `Rule defaults failed to sync: ${ruleSeedError}; the planner is off`;
    for (const row of rows) {
      await raiseAlert(db, { testerId: row.id, topic: "rule_seed_failed", key, body, at: new Date() });
    }
  } catch { /* alert failure must not block startup */ }
}


const xray = await setupXray(config, pool);
const deps = appDeps(config, db, {}, { version: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7), ruleSeedFailed, ruleSeedError, pool });
const { app, queue, resume } = await buildApp({ ...deps, ...(xray.deps ? { xray: xray.deps } : {}) });
if (xray.warning) app.log.warn(xray.warning);
let resumeTimer: NodeJS.Timeout | undefined;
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
  clearInterval(resumeTimer);
  await dispatcher?.stop();
  await keeper?.stop();
  await consoleJobs?.stop();
  await app.close();
  // #381: Railway allows 60 s (RAILWAY_DEPLOYMENT_DRAINING_SECONDS); a reply still unfinished is picked up by the new app.
  await Promise.race([queue.idle(), new Promise((r) => setTimeout(r, 50_000))]);
  await xray.close();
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
keeper = memoryKeeperFor(config, deps, app.log, { ruleSeedFailed, pool });
keeper.start();

// Founder console: a one-line why on each alert, and weekly summaries Sunday 8 am Eastern; checked once a minute.
consoleJobs = consoleJobsFor(config, deps, app.log);
consoleJobs.start();

// #381: once a minute, texts whose reply was lost to a restart (or broke) go back through the reply path, once each.
resumeTimer = setInterval(() => {
  // Not in this app's first two minutes: the deployment it replaced may still be finishing a reply of any age.
  if (process.uptime() * 1000 < RESUME_AFTER_MS) return;
  resume().catch((err: unknown) => app.log.error({ err: safeError(err) }, "Picking up unanswered texts failed"));
}, 60_000);
