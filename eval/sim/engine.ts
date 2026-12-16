/**
 * The simulation engine. Runs a persona through the real ZOH pipeline on a
 * local PGlite database with real Claude models. Fakes only SMS transport,
 * clock and media source.
 */

import { EvalClock, zonedDate } from "../clock.js";
import {
  startEvalApp,
  evalConfig,
  fakeNumber,
  textZoh,
  createMeter,
  guardFetch,
  guardFetchWithLogger,
  readSavedState,
  type EvalApp,
} from "../harness.js";
import { evalMediaFetcher } from "../media.js";
import type { MediaFetcher } from "../../src/media/storage.js";
import { evalApiKey, loadEvalEnv } from "../cli.js";
import { generateImage } from "./images.js";
import { createPersona, type Persona, type PersonaAction, type PersonaProfile, type PersonaTurn } from "./persona.js";
import { simulateCall } from "./call.js";
import { runDayChecks, snapshotDb, type DbSnapshot, type DayExpectations, type ToolCall, ONBOARDING_DAY } from "./checks.js";
import { writeTranscript, type DaySummary, type TranscriptEntry } from "./transcript.js";
import { SimLogger, setPurpose, clearPurpose, type StateRecord, type TableChange } from "./logger.js";
import { generateCostReport, verifyCostTotals } from "./cost-report.js";
import { generateIndexHtml } from "./index-page.js";
import * as schema from "../../src/db/schema.js";
import { guessTimeZone } from "../../src/testers/area-codes.js";
import { eq } from "drizzle-orm";

// ---- Constants ----

/** 10-minute steps for dispatcher ticking. */
const TICK_STEP_MS = 10 * 60_000;

/** The nightly pass runs at 3am local. */
const NIGHTLY_HOUR = 3;

/** Area code for the fake number. */
const AREA_CODE = "718"; // Brooklyn

/** Start day for the simulation. */
const SIM_START_DATE = "2026-11-02"; // A Monday

// ---- Types ----

export interface SimOptions {
  persona: PersonaProfile;
  callTranscript: string;
  callBox: { goalSlug: string; step?: string; minutes?: number; timeZone?: string; proof?: string; notes?: string };
  days: number;
  budget: number;
  /** Override persona model. */
  personaModel?: string;
  /** Print verbose logs. */
  verbose?: boolean;
  /** Per-day expectations for the checks. If not provided, day 1 uses ONBOARDING_DAY. */
  dayExpectations?: DayExpectations[];
  /** Override the start date (default: 2026-11-02, a Monday). */
  startDate?: string;
  /** Override the area code (default: 718, Brooklyn). */
  areaCode?: string;
}

export interface SimResult {
  transcript: string; // path to HTML file
  totalCost: number;
  daysCompleted: number;
  daySummaries: DaySummary[];
  /** Final DB snapshot taken before the app closes — the full picture for the report. */
  finalSnapshot: DbSnapshot;
  /** Path to the full log directory (eval/sim/output/<persona>-<timestamp>/). */
  logDir?: string;
  /** Path to the zip of the log directory. */
  logZip?: string;
}

// ---- Sim media store: serves generated images by URL ----

/** In-memory store for sim-generated images so the eval media fetcher can serve them. */
const _simMedia = new Map<string, { bytes: Uint8Array; contentType: string }>();

/** Register a generated image so the sim fetcher can serve it. */
function registerSimMedia(url: string, bytes: Buffer, contentType: string): void {
  _simMedia.set(url, { bytes: new Uint8Array(bytes), contentType });
}

/** Clear all registered sim media (between runs). */
function clearSimMedia(): void {
  _simMedia.clear();
}

/** Media fetcher that checks the sim store first, then falls back to the eval fixtures. */
const simMediaFetcher: MediaFetcher = async (url) => {
  const stored = _simMedia.get(url);
  if (stored) return stored;
  return evalMediaFetcher(url);
};

// ---- Engine ----

export async function runSimulation(opts: SimOptions): Promise<SimResult> {
  const { persona, days: endDay, budget } = opts;
  const timeZone = opts.callBox.timeZone ?? "America/New_York";
  const simStartDate = opts.startDate ?? SIM_START_DATE;
  const areaCode = opts.areaCode ?? AREA_CODE;
  const phone = fakeNumber(areaCode, 1);

  // Load env for the API key
  loadEvalEnv(process.cwd() + "/");
  const apiKey = evalApiKey(process.env);
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is needed for the sim");

  // Full-run logger: each run gets its own timestamped folder
  const simLogger = new SimLogger(persona.name.toLowerCase());

  // Cost tracking with full logging
  const meter = createMeter();
  const clock = new EvalClock(zonedDate(simStartDate, "09:00", timeZone));
  const restoreFetch = guardFetchWithLogger(meter, simLogger, clock.now.bind(clock));

  try {
    resetWatermark();
    clearSimMedia();
    const config = evalConfig(process.env, phone);
    const app = await startEvalApp({
      config,
      phone,
      clock,
      memory: true,
      realWakeUp: true,
      fetchMedia: simMediaFetcher,
      simLogger,
    });

    // Seed rule defaults
    const { syncRuleDefaults } = await import("../../src/schedule/seed.js");
    try {
      await syncRuleDefaults(app.db as Parameters<typeof syncRuleDefaults>[0]);
    } catch {
      /* non-fatal */
    }

    // Create the tester in "call" phase
    const { timeZone: tz, status } = guessTimeZone(phone);
    await app.db.insert(schema.testers).values({
      phone,
      phase: "call" as const,
      timeZone: timeZone ?? tz,
      timeZoneStatus: status,
      consentAt: clock.now(),
      contextStartedAt: clock.now(),
    });

    // Create the persona model
    const personaModel = createPersona(apiKey, persona, opts.personaModel);

    // Track everything
    const daySummaries: DaySummary[] = [];
    let totalCost = 0;
    let daysCompleted = 0;
    let stoppedEarly = false;

    // ---- Day loop ----
    for (let day = 1; day <= endDay; day++) {
      if (totalCost >= budget) {
        log(opts, `Budget reached ($${totalCost.toFixed(2)} >= $${budget}). Stopping.`);
        stoppedEarly = true;
        break;
      }

      const dayDate = addDays(simStartDate, day - 1);
      const nextDayDate = addDays(simStartDate, day);
      const dayStartTime = zonedDate(dayDate, "00:00", timeZone);
      // The day runs through the NEXT day's 3am nightly pass
      const dayEndTime = zonedDate(nextDayDate, "03:10", timeZone);
      const entries: TranscriptEntry[] = [];

      log(opts, `\n=== Day ${day} (${dayDate}) ===`);

      // On day 1: run the onboarding call
      if (day === 1) {
        entries.push({
          time: formatLocalTime(clock.now(), timeZone),
          from: "system",
          text: "Onboarding call begins",
        });

        setPurpose("call_notes");
        const { notes, textsAfter } = await simulateCall(app, opts.callTranscript, opts.callBox as Parameters<typeof simulateCall>[2]);
        clearPurpose();

        entries.push({
          time: formatLocalTime(clock.now(), timeZone),
          from: "system",
          text: `Call notes written (${notes.length} chars). ${textsAfter.length} text(s) sent after confirm.`,
        });

        for (const text of textsAfter) {
          entries.push({
            time: formatLocalTime(clock.now(), timeZone),
            from: "zoh",
            text,
          });
        }
        // Sync the watermark past the call's texts so the event loop doesn't re-report them
        _sentWatermark = app.sendblue.sent.length;

        // Let the persona respond to the after-call text
        clock.advance(5 * 60_000); // 5 min later
        const reply = await askPersona(personaModel, persona, {
          day,
          localTime: formatLocalTime(clock.now(), timeZone),
          recentReplies: textsAfter,
          conversationSoFar: textsAfter.map((t) => `ZOH: ${t}`).join("\n"),
          arcToday: persona.arc.find((a) => a.day === day)?.description ?? "",
        });
        for (const action of reply) {
          const result = await executeAction(action, app, entries, timeZone, day);
          if (result === "silent") break;
        }
      }

      // ---- Event loop for the rest of the day ----
      let silentUntil: Date | undefined;

      // Advance in 10-minute steps from current clock to end of day (through 3am next day)
      while (clock.now() < dayEndTime && totalCost < budget) {
        // Calculate next 10-minute boundary
        const nowMs = clock.now().getTime();
        // #465: Math.ceil returns the same time when already on a mark; always advance.
        const next10min = new Date((Math.floor(nowMs / TICK_STEP_MS) + 1) * TICK_STEP_MS);
        const target = new Date(Math.min(next10min.getTime(), dayEndTime.getTime()));

        if (target.getTime() <= nowMs) break;

        // Check if we cross 3am
        const beforeHour = localHour(clock.now(), timeZone);
        clock.set(target);
        const afterHour = localHour(clock.now(), timeZone);
        const crossed3am =
          (beforeHour < NIGHTLY_HOUR && afterHour >= NIGHTLY_HOUR) ||
          (beforeHour > afterHour && afterHour >= NIGHTLY_HOUR); // midnight wrap

        // Tick keeper if we crossed 3am
        if (crossed3am && app.keeper) {
          log(opts, `  3am: running nightly pass`);
          entries.push({
            time: formatLocalTime(clock.now(), timeZone),
            from: "system",
            text: "Nightly memory + planning pass",
          });
          setPurpose("memory_writer");
          await app.keeper.tick(clock.now());
          clearPurpose();
          // Log nightly state
          await logDbState(app, simLogger, clock, "nightly_run", `Day ${day} nightly pass`);
        }

        // Tick dispatcher + wait for any planner work it enqueued
        setPurpose("scheduled_text");
        await app.dispatcher.tick(clock.now());
        await app.dispatcher.waitForPlanner();
        clearPurpose();

        // Check for new ZOH texts
        const newTexts = getNewTexts(app, entries);
        for (const text of newTexts) {
          entries.push({
            time: formatLocalTime(clock.now(), timeZone),
            from: "zoh",
            text,
          });
        }

        // If the persona is silent, check if it's time to wake up
        if (silentUntil && clock.now() < silentUntil) continue;
        silentUntil = undefined;

        // Skip if no new texts and we're not at a natural persona check-in time
        // The persona checks in when: new ZOH texts arrive, or at arc-driven moments
        if (newTexts.length === 0 && !isPersonaCheckIn(clock.now(), timeZone, day, persona.arc)) {
          continue;
        }

        // Ask the persona what to do
        const conversationToday = entries
          .filter((e) => e.from === "persona" || e.from === "zoh")
          .map((e) => `${e.from === "persona" ? persona.name : "ZOH"}: ${e.text}`)
          .join("\n");

        const actions = await askPersona(personaModel, persona, {
          day,
          localTime: formatLocalTime(clock.now(), timeZone),
          recentReplies: newTexts,
          conversationSoFar: conversationToday,
          arcToday: persona.arc.find((a) => a.day === day)?.description ?? "",
        });

        for (const action of actions) {
          const result = await executeAction(action, app, entries, timeZone, day);
          if (result === "silent") {
            // Parse the until time
            if (action.untilHhmm) {
              silentUntil = zonedDate(dayDate, action.untilHhmm, timeZone);
              if (silentUntil <= clock.now()) {
                // Next day — just skip to end of this day
                silentUntil = dayEndTime;
              }
            } else {
              silentUntil = dayEndTime;
            }
            break;
          }
        }

        // After persona action, tick dispatcher once more for immediate reactions
        setPurpose("scheduled_text");
        await app.dispatcher.tick(clock.now());
        await app.dispatcher.waitForPlanner();
        clearPurpose();
        const moreTexts = getNewTexts(app, entries);
        for (const text of moreTexts) {
          entries.push({
            time: formatLocalTime(clock.now(), timeZone),
            from: "zoh",
            text,
          });
        }

        // Update cost
        totalCost = meter.dollars;
      }

      // #465: the day must reach the nightly pass (3am next day). If it didn't, the loop
      // broke early (the tick bug or a budget stop), and the checks would be misleading.
      const finalHour = localHour(clock.now(), timeZone);
      if (finalHour < NIGHTLY_HOUR && totalCost < budget) {
        throw new Error(`Day ${day} ended at ${formatLocalTime(clock.now(), timeZone)} without reaching ${NIGHTLY_HOUR}:00. The event loop broke early.`);
      }

      // End-of-day database snapshot
      await logDbState(app, simLogger, clock, "day_snapshot", `Day ${day} end-of-day snapshot`);

      // Log schedule entries for this day
      await logScheduleEntries(app, simLogger, clock);

      // End of day checks with the right expectations for this day
      const expect = opts.dayExpectations?.find((e) => e.day === day) ?? (day === 1 ? ONBOARDING_DAY : { day });
      const checks = await runDayChecks(app, expect);
      totalCost = meter.dollars;

      daySummaries.push({
        day,
        date: dayDate,
        entries,
        checks,
        costSoFar: totalCost,
      });

      daysCompleted = day;

      // Print day summary
      const passed = checks.filter((c) => c.passed).length;
      const failed = checks.filter((c) => !c.passed).length;
      log(
        opts,
        `  Day ${day} done: ${entries.filter((e) => e.from === "persona").length} persona texts, ` +
          `${entries.filter((e) => e.from === "zoh").length} ZOH texts, ` +
          `checks: ${passed}/${passed + failed} passed, cost: $${totalCost.toFixed(4)}`,
      );
    }

    // Snapshot DB state before closing (the full picture for the runner's report)
    const finalSnapshot = await snapshotDb(app);

    // Write the transcript
    const transcriptPath = writeTranscript(persona.name.toLowerCase(), daySummaries, totalCost);
    log(opts, `\nTranscript written to: ${transcriptPath}`);
    log(opts, `Total cost: $${totalCost.toFixed(4)}`);

    await app.close();

    // ---- Generate full-log reports ----
    try {
      // cost.md
      const costReport = generateCostReport(simLogger.outputDir);
      simLogger.writeFile("cost.md", costReport);

      // Verify totals
      const mismatch = verifyCostTotals(simLogger.outputDir);
      if (mismatch) log(opts, `  WARNING: ${mismatch}`);

      // index.html
      const indexHtml = generateIndexHtml(simLogger.outputDir, persona.name);
      simLogger.writeFile("index.html", indexHtml);

      // Zip
      const zipPath = simLogger.zip();
      log(opts, `Log directory: ${simLogger.outputDir}`);
      log(opts, `Log zip: ${zipPath}`);
    } catch (err) {
      log(opts, `  WARNING: Failed to generate log reports: ${err instanceof Error ? err.message : err}`);
    }

    // Fail if stopped early or hit budget
    if (stoppedEarly) {
      throw new Error(`Simulation stopped early: budget reached after ${daysCompleted} of ${endDay} days ($${totalCost.toFixed(2)} >= $${budget})`);
    }
    if (daysCompleted < endDay) {
      throw new Error(`Simulation incomplete: only ${daysCompleted} of ${endDay} days completed`);
    }
    // Fail if any day has zero checks (something is misconfigured)
    for (const ds of daySummaries) {
      if (ds.checks.length === 0) {
        throw new Error(`Day ${ds.day} produced zero checks — expectations are misconfigured`);
      }
    }

    return {
      transcript: transcriptPath,
      totalCost,
      daysCompleted,
      daySummaries,
      finalSnapshot,
      logDir: simLogger.outputDir,
      logZip: `${simLogger.outputDir}.zip`,
    };
  } finally {
    restoreFetch();
    clearSimMedia();
  }
}

// ---- Helpers ----

async function askPersona(
  model: Persona,
  profile: PersonaProfile,
  turn: PersonaTurn,
): Promise<PersonaAction[]> {
  setPurpose("simulated_person");
  try {
    return await model.decide(turn);
  } finally {
    clearPurpose();
  }
}

/** Execute a persona action through the real pipeline. Returns "silent" if stay_silent. */
async function executeAction(
  action: PersonaAction,
  app: EvalApp,
  entries: TranscriptEntry[],
  timeZone: string,
  day: number,
): Promise<"sent" | "silent" | "logged"> {
  switch (action.kind) {
    case "send_text": {
      const text = action.text ?? "";
      entries.push({
        time: formatLocalTime(app.clock.now(), timeZone),
        from: "persona",
        text,
      });
      const handle = `sim-d${day}-${Date.now()}`;
      setPurpose("reply");
      await textZoh(app, text, handle);
      await app.built.queue.idle();
      clearPurpose();
      app.clock.advance(2_000);
      // Collect any immediate replies
      const newTexts = getNewTexts(app, entries);
      for (const t of newTexts) {
        entries.push({
          time: formatLocalTime(app.clock.now(), timeZone),
          from: "zoh",
          text: t,
        });
      }
      return "sent";
    }

    case "send_photo": {
      const imgBuf = await generateImage(action.imageKind ?? "valid_proof", action.description ?? "");
      // Register in the sim media store so the pipeline can fetch it (images are PNG from sharp)
      const mediaUrl = `https://eval.media/photo/sim-${Date.now()}.png`;
      registerSimMedia(mediaUrl, imgBuf, "image/png");

      const caption = action.text ?? "";
      entries.push({
        time: formatLocalTime(app.clock.now(), timeZone),
        from: "persona",
        text: `[photo: ${action.description}] ${caption}`.trim(),
        imageData: imgBuf.toString("base64"),
      });

      const handle = `sim-photo-d${day}-${Date.now()}`;
      setPurpose("reply");
      await textZoh(app, caption, handle, mediaUrl);
      await app.built.queue.idle();
      clearPurpose();
      app.clock.advance(2_000);

      const newTexts = getNewTexts(app, entries);
      for (const t of newTexts) {
        entries.push({
          time: formatLocalTime(app.clock.now(), timeZone),
          from: "zoh",
          text: t,
        });
      }
      return "sent";
    }

    case "send_voice_note": {
      const transcript = action.transcript ?? "";
      entries.push({
        time: formatLocalTime(app.clock.now(), timeZone),
        from: "persona",
        text: `[voice note: ${transcript}]`,
      });
      // The eval transcriber reads the audio bytes as the transcript (the URL encodes the transcript as base64url)
      const mediaUrl = `https://eval.media/voice/${Buffer.from(transcript).toString("base64url")}.caf`;
      const handle = `sim-voice-d${day}-${Date.now()}`;
      setPurpose("reply");
      await textZoh(app, "", handle, mediaUrl);
      await app.built.queue.idle();
      clearPurpose();
      app.clock.advance(2_000);

      const newTexts = getNewTexts(app, entries);
      for (const t of newTexts) {
        entries.push({
          time: formatLocalTime(app.clock.now(), timeZone),
          from: "zoh",
          text: t,
        });
      }
      return "sent";
    }

    case "stay_silent": {
      entries.push({
        time: formatLocalTime(app.clock.now(), timeZone),
        from: "system",
        text: `${action.details ?? "Silent"}${action.untilHhmm ? ` until ${action.untilHhmm}` : ""}`,
      });
      return "silent";
    }

    case "log_truth": {
      entries.push({
        time: formatLocalTime(app.clock.now(), timeZone),
        from: "journal",
        text: `[${action.date}] ${action.didIt ? "DID IT" : "MISSED"}: ${action.details ?? ""}`,
      });
      return "logged";
    }

    default:
      return "logged";
  }
}

// ---- State and schedule logging helpers ----

/** Snapshot the full database state and log all rows as a state record. */
async function logDbState(
  app: EvalApp,
  logger: SimLogger,
  clock: EvalClock,
  event: StateRecord["event"],
  detail: string,
): Promise<void> {
  try {
    const state = await readSavedState(app.client, app.phone);
    const changes: TableChange[] = [];
    for (const [table, rows] of Object.entries(state)) {
      for (const row of rows as Record<string, unknown>[]) {
        changes.push({
          table,
          action: "insert", // snapshot: all rows present
          rowId: row.id ? String(row.id).slice(0, 36) : undefined,
          after: row,
        });
      }
    }
    logger.logState({
      simTime: clock.now().toISOString(),
      realTime: new Date().toISOString(),
      event,
      eventDetail: detail,
      changes,
    });
  } catch {
    // Non-fatal: don't let logging break the sim
  }
}

/** Log all schedule entries for the current tester. */
async function logScheduleEntries(app: EvalApp, logger: SimLogger, clock: EvalClock): Promise<void> {
  try {
    const tester = await app.db.select().from(schema.testers).where(eq(schema.testers.phone, app.phone));
    if (!tester[0]) return;
    const entries = await app.db.select().from(schema.scheduleEntries).where(eq(schema.scheduleEntries.testerId, tester[0].id));
    for (const entry of entries) {
      logger.logSchedule({
        simTime: clock.now().toISOString(),
        realTime: new Date().toISOString(),
        entryId: entry.id,
        purpose: entry.purpose,
        why: entry.why ?? "",
        createdBy: entry.createdBy,
        dueAt: entry.dueAt.toISOString(),
        tooLateAt: entry.tooLateAt?.toISOString(),
        outcome: entry.status as "sent" | "blocked" | "moved" | "cancelled" | "missed" | "pending",
        outcomeReason: entry.outcome ?? undefined,
      });
    }
  } catch {
    // Non-fatal
  }
}

// ---- Text tracking ----

/**
 * Get new ZOH texts since the last check. Uses a watermark (index into sendblue.sent)
 * to avoid deduplication issues with identical text content.
 */
let _sentWatermark = 0;
function getNewTexts(app: EvalApp, _entries: TranscriptEntry[]): string[] {
  const sent = app.sendblue.sent;
  const newTexts = sent.slice(_sentWatermark).map((s) => s.content);
  _sentWatermark = sent.length;
  return newTexts;
}

/** Reset the watermark at the start of each simulation run. */
function resetWatermark(): void {
  _sentWatermark = 0;
}

/**
 * Natural check-in times for the persona. The persona "checks their phone" at certain times
 * rather than every 10 minutes.
 */
function isPersonaCheckIn(
  now: Date,
  timeZone: string,
  _day: number,
  _arc: { day: number; description: string }[],
): boolean {
  const hour = localHour(now, timeZone);
  const minute = localMinute(now, timeZone);

  // Morning check (7:30-8am)
  if (hour === 7 && minute >= 30) return true;
  if (hour === 8 && minute <= 10) return true;

  // Lunch check (12-12:30)
  if (hour === 12 && minute <= 30) return true;

  // After work (5:30-6pm)
  if (hour === 17 && minute >= 30) return true;
  if (hour === 18 && minute <= 10) return true;

  // Evening (8-8:30pm)
  if (hour === 20 && minute <= 30) return true;

  // Before bed (10-10:30pm)
  if (hour === 22 && minute <= 30) return true;

  return false;
}

function localHour(at: Date, timeZone: string): number {
  return Number(
    new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(at),
  );
}

function localMinute(at: Date, timeZone: string): number {
  return Number(
    new Intl.DateTimeFormat("en-US", { timeZone, minute: "numeric" }).format(at),
  );
}

function formatLocalTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
    .format(at)
    .toLowerCase();
}

function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function log(opts: SimOptions, msg: string): void {
  if (opts.verbose !== false) console.log(msg);
}
