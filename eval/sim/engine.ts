/**
 * The simulation engine. Runs a persona through the real ZOH pipeline on a
 * local PGlite database. Fakes only SMS transport and audio transcription;
 * uses the real coach, planner, memory writer, photo describer and scheduler.
 *
 * Production parity (see startEvalApp overrides for what still differs):
 * - Scheduler ticks every 1 minute, as production does.
 * - Reply grace enabled (production REPLY_GRACE_SECONDS).
 * - In-memory MediaStore so ZOH can reopen earlier photos.
 * - Real photo describer and file reader.
 * - Date shifted globally so new Date() / Date.now() / PGlite now() follow sim time.
 */

import { zonedDate } from "../clock.js";
import {
  startEvalApp,
  evalConfig,
  fakeNumber,
  textZoh,
  textZohBurst,
  createMeter,
  guardFetchWithLogger,
  readSavedState,
  BURST_SEPARATOR,
  type EvalApp,
} from "../harness.js";
import { evalMediaFetcher } from "../media.js";
import type { MediaFetcher } from "../../src/media/storage.js";
import { evalApiKey, loadEvalEnv } from "../cli.js";
import { generateImage } from "./images.js";
import { createPersona, type Persona, type PersonaAction, type PersonaProfile, type PersonaTurn } from "./persona.js";
import { simulateCall } from "./call.js";
import { runDayChecks, snapshotDb, type DbSnapshot, type DayExpectations, ONBOARDING_DAY } from "./checks.js";
import { writeTranscript, type DaySummary, type TranscriptEntry } from "./transcript.js";
import { SimLogger, setPurpose, clearPurpose, type StateRecord, type TableChange } from "./logger.js";
import { generateCostReport, verifyCostTotals } from "./cost-report.js";
import { generateIndexHtml } from "./index-page.js";
import { installShiftedDate, SimClock, currentWeekMonday, RealDate } from "./shifted-date.js";
import { createLeakChecker, type LeakHit } from "./leak-check.js";
import * as schema from "../../src/db/schema.js";
import { guessTimeZone } from "../../src/testers/area-codes.js";
import { eq, inArray } from "drizzle-orm";

// ---- Constants ----

/** Scheduler ticks every 1 minute, matching production. */
const TICK_STEP_MS = 60_000;

/** The nightly pass runs at 3am local. */
const NIGHTLY_HOUR = 3;

/** Area code for the fake number. */
const AREA_CODE = "718"; // Brooklyn

/** Safety cap: max persona asks per sim-hour and per sim-day. */
const MAX_EXCHANGES_PER_HOUR = 15;
const MAX_EXCHANGES_PER_DAY = 25;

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
  /** Override the start date. Default: Monday of the current real week. */
  startDate?: string;
  /** Override the area code (default: 718, Brooklyn). */
  areaCode?: string;
}

export interface SimResult {
  transcript: string;
  totalCost: number;
  daysCompleted: number;
  daySummaries: DaySummary[];
  finalSnapshot: DbSnapshot;
  logDir?: string;
  logZip?: string;
  leakHits: LeakHit[];
  /** How the run ended. */
  endedBy: "completed" | "budget" | "error";
  /** Real wall-clock duration in seconds. */
  durationSeconds: number;
}

// ---- Sim media store: serves generated images by URL ----

const _simMedia = new Map<string, { bytes: Uint8Array; contentType: string }>();

function registerSimMedia(url: string, bytes: Buffer, contentType: string): void {
  _simMedia.set(url, { bytes: new Uint8Array(bytes), contentType });
}

function clearSimMedia(): void {
  _simMedia.clear();
}

const simMediaFetcher: MediaFetcher = async (url) => {
  const stored = _simMedia.get(url);
  if (stored) return stored;
  return evalMediaFetcher(url);
};

// ---- Check-in windows ----

/** Named windows for deduplicating persona check-ins. */
type CheckInWindow = "morning" | "lunch" | "after_work" | "evening" | "before_bed" | "none";

function currentWindow(hour: number, minute: number): CheckInWindow {
  if ((hour === 7 && minute >= 30) || (hour === 8 && minute <= 10)) return "morning";
  if (hour === 12 && minute <= 30) return "lunch";
  if ((hour === 17 && minute >= 30) || (hour === 18 && minute <= 10)) return "after_work";
  if (hour === 20 && minute <= 30) return "evening";
  if (hour === 22 && minute <= 30) return "before_bed";
  return "none";
}

// ---- Engine ----

export async function runSimulation(opts: SimOptions): Promise<SimResult> {
  const { persona, days: endDay, budget } = opts;
  const timeZone = opts.callBox.timeZone ?? "America/New_York";
  const simStartDate = opts.startDate ?? currentWeekMonday();
  const areaCode = opts.areaCode ?? AREA_CODE;
  const phone = fakeNumber(areaCode, 1);

  // Load env for the API key
  loadEvalEnv(process.cwd() + "/");
  const apiKey = evalApiKey(process.env);
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is needed for the sim");

  // ---- Shifted Date: one clock for everything ----
  const simStart = zonedDate(simStartDate, "09:00", timeZone);
  const shiftHandle = installShiftedDate(simStart.getTime() - RealDate.now());
  const clock = new SimClock(simStart, shiftHandle);

  // Full-run logger — saved to ~/zoh-sims/ so it survives worktree cleanup.
  SimLogger.ensureReadme();
  const simLogger = new SimLogger(persona.name.toLowerCase());

  // Leak checker
  const simEndDate = addDays(simStartDate, endDay + 1);
  const leakChecker = createLeakChecker({
    arcSentences: persona.arc.map((a) => a.description),
    journalSentences: [],
    personSentTexts: [],
    callTranscript: opts.callTranscript,
    simStart: simStartDate,
    simEnd: simEndDate,
  });

  // Cost tracking with full logging and leak checking
  const meter = createMeter();
  const allLeakHits: LeakHit[] = [];
  const restoreFetch = guardFetchWithLogger(meter, simLogger, clock.now.bind(clock), leakChecker, allLeakHits);

  const runStartReal = RealDate.now();

  // Print model and effort at start
  const coachModel = process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";
  const personaModelName = opts.personaModel ?? "claude-sonnet-5-5";
  log(opts, `Sim: ${persona.name}, ${endDay} day(s), budget $${budget}`);
  log(opts, `  Start: ${simStartDate} (${timeZone})`);
  log(opts, `  Coach model: ${coachModel}`);
  log(opts, `  Persona model: ${personaModelName}`);
  log(opts, `  Scheduler: every ${TICK_STEP_MS / 1000}s (production parity)`);
  log(opts, `  Log dir: ${simLogger.outputDir}`);

  // Hoisted so the finally block can read them for run.json.
  let totalCost = 0;
  let daysCompleted = 0;
  let stoppedEarly = false;

  try {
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
    } catch { /* non-fatal */ }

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
    const personaModel = createPersona(apiKey, persona, personaModelName);

    // ---- State that persists across days ----
    const daySummaries: DaySummary[] = [];
    const dayHistories: string[] = [];        // "--- Day N (date, weekday) ---\n..."
    const journalEntries: string[] = [];      // log_truth entries
    let callNotes = "";                        // onboarding call transcript for persona

    // Unread texts the persona hasn't been shown yet.
    const unreadTexts: string[] = [];
    let sentWatermark = 0;

    // Exchange rate-limiting per hour and per day.
    let exchangeHourStart = clock.now().getTime();
    let exchangeCount = 0;
    let exchangeDayCount = 0;

    /** Collect new ZOH texts from sendblue, add to entries and unread list. */
    function collectNewTexts(entries: TranscriptEntry[]): string[] {
      const sent = app.sendblue.sent;
      const newTexts = sent.slice(sentWatermark).map((s) => s.content);
      sentWatermark = sent.length;
      for (const text of newTexts) {
        entries.push({ time: formatLocalTime(clock.now(), timeZone), from: "zoh", text });
        unreadTexts.push(text);
      }
      return newTexts;
    }

    /** Check and reset exchange rate limit. Returns false if capped. */
    function checkExchangeRate(): boolean {
      const now = clock.now().getTime();
      if (now - exchangeHourStart > 3_600_000) {
        exchangeHourStart = now;
        exchangeCount = 0;
      }
      if (exchangeCount >= MAX_EXCHANGES_PER_HOUR) {
        simLogger.logApp("warn", clock.now().toISOString(), `Hourly exchange cap hit: ${MAX_EXCHANGES_PER_HOUR}/hour`);
        return false;
      }
      if (exchangeDayCount >= MAX_EXCHANGES_PER_DAY) {
        simLogger.logApp("warn", clock.now().toISOString(), `Daily exchange cap hit: ${MAX_EXCHANGES_PER_DAY}/day`);
        return false;
      }
      return true;
    }

    // ---- Day loop ----
    for (let day = 1; day <= endDay; day++) {
      if (totalCost >= budget) {
        log(opts, `Budget reached ($${totalCost.toFixed(2)} >= $${budget}). Stopping.`);
        stoppedEarly = true;
        break;
      }

      const dayDate = addDays(simStartDate, day - 1);
      const nextDayDate = addDays(simStartDate, day);
      const dayEndTime = zonedDate(nextDayDate, "03:10", timeZone);
      const entries: TranscriptEntry[] = [];
      const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone }).format(clock.now());
      const todayStr = `${dayDate} (${weekday})`;

      exchangeDayCount = 0; // Reset daily cap.
      log(opts, `\n=== Day ${day} (${dayDate}, ${weekday}) ===`);

      // Everything inside the day is wrapped: a ZOH bug or persona failure must
      // never stop the run. Only budget or the last day ends it.
      try {

      // On day 1: run the onboarding call
      if (day === 1) {
        entries.push({ time: formatLocalTime(clock.now(), timeZone), from: "system", text: "Onboarding call begins" });

        setPurpose("call_notes");
        const { notes, textsAfter } = await simulateCall(app, opts.callTranscript, opts.callBox as Parameters<typeof simulateCall>[2]);
        clearPurpose();

        callNotes = opts.callTranscript; // Give persona the TRANSCRIPT, not ZOH's notes.

        entries.push({ time: formatLocalTime(clock.now(), timeZone), from: "system", text: `Call notes written (${notes.length} chars). ${textsAfter.length} text(s) sent after confirm.` });
        for (const text of textsAfter) {
          entries.push({ time: formatLocalTime(clock.now(), timeZone), from: "zoh", text });
          unreadTexts.push(text);
        }
        sentWatermark = app.sendblue.sent.length;

        // Let the persona respond to the after-call text
        clock.advance(5 * 60_000);
        await askAndAct(personaModel, persona, app, entries, timeZone, day, todayStr, dayHistories, journalEntries, callNotes, unreadTexts, simLogger, leakChecker, allLeakHits, opts);
      }

      // ---- Event loop for the rest of the day ----
      let silentUntil: Date | undefined;
      let lastCheckInWindow: CheckInWindow = "none";
      let replyDelayUntil: Date | undefined; // when the persona will check their phone

      while (clock.now() < dayEndTime && totalCost < budget) {
        const nowMs = clock.now().getTime();
        const next1min = new Date((Math.floor(nowMs / TICK_STEP_MS) + 1) * TICK_STEP_MS);
        const target = new Date(Math.min(next1min.getTime(), dayEndTime.getTime()));
        if (target.getTime() <= nowMs) break;

        // Check if we cross 3am
        const beforeHour = localHour(clock.now(), timeZone);
        clock.set(target);
        const afterHour = localHour(clock.now(), timeZone);
        const crossed3am =
          (beforeHour < NIGHTLY_HOUR && afterHour >= NIGHTLY_HOUR) ||
          (beforeHour > afterHour && afterHour >= NIGHTLY_HOUR);

        // Tick keeper if we crossed 3am
        if (crossed3am && app.keeper) {
          log(opts, `  3am: running nightly pass`);
          entries.push({ time: formatLocalTime(clock.now(), timeZone), from: "system", text: "Nightly memory + planning pass" });
          setPurpose("memory_writer");
          await app.keeper.tick(clock.now());
          clearPurpose();
          await logDbState(app, simLogger, clock, "nightly_run", `Day ${day} nightly pass`);
        }

        // Tick dispatcher
        setPurpose("scheduled_text");
        await app.dispatcher.tick(clock.now());
        await app.dispatcher.waitForPlanner();
        clearPurpose();

        // Collect new ZOH texts → entries + unreadTexts (persona hasn't seen them yet)
        collectNewTexts(entries);

        // If the persona is silent, check if it's time to wake up
        if (silentUntil && clock.now() < silentUntil) {
          // Texts arriving while silent stay unread.
          continue;
        }
        silentUntil = undefined;

        // Determine if we should ask the persona
        const hour = localHour(clock.now(), timeZone);
        const minute = localMinute(clock.now(), timeZone);
        const window = currentWindow(hour, minute);
        let shouldAsk = false;

        if (unreadTexts.length > 0 && (!replyDelayUntil || clock.now() >= replyDelayUntil)) {
          // Unread texts and reply delay has passed
          shouldAsk = true;
        } else if (window !== "none" && window !== lastCheckInWindow) {
          // New check-in window (ask at most once per window)
          shouldAsk = true;
          lastCheckInWindow = window;
        }

        if (!shouldAsk) continue;
        if (!checkExchangeRate()) continue;

        // Ask the persona and execute their actions
        const result = await askAndAct(personaModel, persona, app, entries, timeZone, day, todayStr, dayHistories, journalEntries, callNotes, unreadTexts, simLogger, leakChecker, allLeakHits, opts);
        exchangeCount++;
        exchangeDayCount++;

        if (result.silent) {
          if (result.silentUntil) {
            // "until 07:30" said at 22:00 means TOMORROW morning, not today.
            let target = zonedDate(dayDate, result.silentUntil, timeZone);
            if (target <= clock.now()) {
              target = zonedDate(nextDayDate, result.silentUntil, timeZone);
            }
            if (target <= clock.now()) {
              // Still invalid — consume this window, wait for the next different one.
              silentUntil = undefined;
            } else {
              silentUntil = target;
            }
          } else {
            // No time given — consume this window so we wait for the NEXT one.
            silentUntil = undefined;
            // Keep lastCheckInWindow as-is (don't reset to "none") so the same window
            // isn't re-entered. The persona will be asked at the next different window.
          }
        }

        // Set reply delay from the persona's last action
        if (result.checkPhoneInMinutes !== undefined && result.checkPhoneInMinutes > 0) {
          replyDelayUntil = new Date(clock.now().getTime() + result.checkPhoneInMinutes * 60_000);
        } else {
          replyDelayUntil = undefined;
        }

        // Log state changes after persona interaction (captures message inserts, tool results).
        await logDbState(app, simLogger, clock, "inbound_text", "After persona action");

        // After persona action, tick dispatcher once more for immediate reactions
        setPurpose("scheduled_text");
        await app.dispatcher.tick(clock.now());
        await app.dispatcher.waitForPlanner();
        clearPurpose();
        collectNewTexts(entries);

        totalCost = meter.dollars;
      }

      } catch (dayErr) {
        // A ZOH bug or persona failure inside the day must not stop the run.
        const msg = dayErr instanceof Error ? dayErr.message : String(dayErr);
        log(opts, `  DAY ${day} ERROR (continuing): ${msg}`);
        simLogger.logApp("error", clock.now().toISOString(), `Day ${day} error: ${msg}`);
        entries.push({ time: formatLocalTime(clock.now(), timeZone), from: "system", text: `Error: ${msg}` });
      }

      // Day must reach 3am — only warn, don't throw.
      const finalHour = localHour(clock.now(), timeZone);
      if (finalHour < NIGHTLY_HOUR && totalCost < budget) {
        log(opts, `  WARNING: Day ${day} ended at ${formatLocalTime(clock.now(), timeZone)} without reaching 3am.`);
      }

      // End-of-day: snapshot, schedule log, checks
      await logDbState(app, simLogger, clock, "day_snapshot", `Day ${day} end-of-day snapshot`);
      await logScheduleEntries(app, simLogger, clock);

      const expect = opts.dayExpectations?.find((e) => e.day === day) ?? (day === 1 ? ONBOARDING_DAY : { day });
      const checks = await runDayChecks(app, expect);
      totalCost = meter.dollars;

      daySummaries.push({ day, date: dayDate, entries, checks, costSoFar: totalCost });
      daysCompleted = day;

      // Accumulate day history for persona memory
      const dayConvo = entries
        .filter((e) => e.from === "persona" || e.from === "zoh")
        .map((e) => `${e.from === "persona" ? persona.name : "ZOH"}: ${e.text}`)
        .join("\n");
      if (dayConvo) {
        dayHistories.push(`--- Day ${day} (${dayDate}, ${weekday}) ---\n${dayConvo}`);
      }

      const passed = checks.filter((c) => c.passed).length;
      const failed = checks.filter((c) => !c.passed).length;
      log(opts, `  Day ${day} done: ${entries.filter((e) => e.from === "persona").length} persona texts, ${entries.filter((e) => e.from === "zoh").length} ZOH texts, checks: ${passed}/${passed + failed} passed, cost: $${totalCost.toFixed(4)}`);
    }

    // Final snapshot and transcript
    const finalSnapshot = await snapshotDb(app);
    const transcriptPath = writeTranscript(persona.name.toLowerCase(), daySummaries, totalCost);
    log(opts, `\nTranscript written to: ${transcriptPath}`);
    log(opts, `Total cost: $${totalCost.toFixed(4)}`);

    await app.close();

    if (allLeakHits.length > 0) {
      log(opts, `\n  LEAK HITS: ${allLeakHits.length} found`);
      for (const hit of allLeakHits.slice(0, 10)) log(opts, `    ${hit.kind}: ${hit.detail}`);
    }

    // Budget stops are normal. Missing days or zero checks are warnings, not fatal.
    if (stoppedEarly) log(opts, `  Run stopped: budget reached after ${daysCompleted} of ${endDay} days`);
    if (daysCompleted < endDay && !stoppedEarly) log(opts, `  Run incomplete: only ${daysCompleted} of ${endDay} days`);
    for (const ds of daySummaries) {
      if (ds.checks.length === 0) log(opts, `  WARNING: Day ${ds.day} produced zero checks`);
    }

    return {
      transcript: transcriptPath,
      totalCost,
      daysCompleted,
      daySummaries,
      finalSnapshot,
      logDir: simLogger.outputDir,
      logZip: `${simLogger.outputDir}.zip`,
      leakHits: allLeakHits,
      endedBy: stoppedEarly ? "budget" : "completed",
      durationSeconds: Math.round((RealDate.now() - runStartReal) / 1000),
    };
  } finally {
    // Reports in the finally block so a crash or budget stop still produces them.
    try {
      // run.json — metadata about this run.
      let commit = "unknown", branch = "unknown";
      try {
        const { execSync } = await import("node:child_process");
        commit = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
        branch = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf8" }).trim();
      } catch { /* non-fatal */ }
      simLogger.writeRunJson({
        commit, branch,
        persona: persona.name,
        days: endDay,
        daysCompleted,
        models: { coach: coachModel, persona: personaModelName },
        settings: { tickMs: TICK_STEP_MS, maxExchangesPerHour: MAX_EXCHANGES_PER_HOUR },
        cost: totalCost,
        durationSeconds: Math.round((RealDate.now() - runStartReal) / 1000),
        endedBy: stoppedEarly ? "budget" : "completed",
        leakHits: allLeakHits.length,
        command: `npx tsx eval/sim/multi-day.ts --force --persona ${persona.name.toLowerCase()} --days ${endDay} --budget ${budget}`,
        fake: !apiKey || apiKey.includes("FAKE"),
      });
      simLogger.writeFile("cost.md", generateCostReport(simLogger.outputDir));
      simLogger.writeFile("index.html", generateIndexHtml(simLogger.outputDir, persona.name));
      simLogger.zip();
    } catch { /* best-effort */ }
    restoreFetch();
    shiftHandle.restore();
    clearSimMedia();
    _prevSnapshot = new Map();
  }
}

// ---- Ask persona and execute ----

interface AskResult {
  silent: boolean;
  silentUntil?: string;
  checkPhoneInMinutes?: number;
}

/**
 * Ask the persona what to do, execute their actions, and return the result.
 * Clears unreadTexts after showing them. Handles bursts.
 */
async function askAndAct(
  model: Persona,
  profile: PersonaProfile,
  app: EvalApp,
  entries: TranscriptEntry[],
  timeZone: string,
  day: number,
  todayStr: string,
  dayHistories: string[],
  journalEntries: string[],
  callTranscript: string,
  unreadTexts: string[],
  logger: SimLogger,
  leakChecker: ReturnType<typeof createLeakChecker>,
  leakHits: LeakHit[],
  opts: SimOptions,
): Promise<AskResult> {
  const conversationToday = entries
    .filter((e) => e.from === "persona" || e.from === "zoh")
    .map((e) => `${e.from === "persona" ? profile.name : "ZOH"}: ${e.text}`)
    .join("\n");

  const turn: PersonaTurn = {
    day,
    localTime: formatLocalTime(app.clock.now(), timeZone),
    today: todayStr,
    recentReplies: [...unreadTexts],
    conversationSoFar: conversationToday,
    conversationHistory: dayHistories.join("\n\n"),
    callTranscript,
    journal: journalEntries.join("\n"),
    arcToday: profile.arc.find((a) => a.day === day)?.description ?? "",
  };

  // Clear unread — the persona has now "seen" them.
  unreadTexts.length = 0;

  setPurpose("simulated_person");
  const actions = await model.decide(turn);
  clearPurpose();

  let checkPhoneInMinutes: number | undefined;
  let silent = false;
  let silentUntil: string | undefined;

  // Separate consecutive send actions (burst) from other actions.
  const sendBurst: PersonaAction[] = [];
  const otherActions: PersonaAction[] = [];
  let inBurst = true;
  for (const action of actions) {
    if (inBurst && (action.kind === "send_text" || action.kind === "send_photo" || action.kind === "send_voice_note")) {
      sendBurst.push(action);
    } else {
      inBurst = false;
      otherActions.push(action);
    }
  }

  // Execute burst: post all texts seconds apart, then wait for ZOH.
  if (sendBurst.length > 0) {
    await executeBurst(sendBurst, app, entries, timeZone, day, logger, leakChecker, leakHits);
    checkPhoneInMinutes = sendBurst.at(-1)?.checkPhoneInMinutes;
  }

  // Execute remaining actions (log_truth, stay_silent, etc.)
  for (const action of otherActions) {
    if (action.kind === "stay_silent") {
      entries.push({ time: formatLocalTime(app.clock.now(), timeZone), from: "system", text: `${action.details ?? "Silent"}${action.untilHhmm ? ` until ${action.untilHhmm}` : ""}` });
      silent = true;
      silentUntil = action.untilHhmm;
    } else if (action.kind === "log_truth") {
      const jLine = `[${action.date}] ${action.didIt ? "DID IT" : "MISSED"}: ${action.details ?? ""}`;
      entries.push({ time: formatLocalTime(app.clock.now(), timeZone), from: "journal", text: jLine });
      journalEntries.push(jLine);
      leakChecker.addJournalSentence(action.details ?? "");
    } else if (action.kind === "send_text" || action.kind === "send_photo" || action.kind === "send_voice_note") {
      // Straggler sends after a non-send action — execute individually.
      await executeSingle(action, app, entries, timeZone, day, logger, leakChecker, leakHits);
      checkPhoneInMinutes = action.checkPhoneInMinutes;
    }
  }

  // Track person-sent texts for leak checker exclusion
  for (const a of [...sendBurst, ...otherActions]) {
    if (a.kind === "send_text" && a.text) leakChecker.addPersonText(a.text);
  }

  return { silent, silentUntil, checkPhoneInMinutes };
}

/** Execute a burst of consecutive sends, seconds apart, using textZohBurst. */
async function executeBurst(
  actions: PersonaAction[],
  app: EvalApp,
  entries: TranscriptEntry[],
  timeZone: string,
  day: number,
  logger: SimLogger,
  _leakChecker: ReturnType<typeof createLeakChecker>,
  _leakHits: LeakHit[],
): Promise<void> {
  // Pre-generate photo URLs once so the same URL is used for registration and sending.
  const photoUrls = new Map<number, string>();
  for (const [i, action] of actions.entries()) {
    if (action.kind === "send_photo") {
      const url = `https://eval.media/photo/sim-${Date.now()}-${i}.png`;
      photoUrls.set(i, url);
      const imgBuf = await generateImage(action.imageKind ?? "valid_proof", action.description ?? "");
      registerSimMedia(url, imgBuf, "image/png");
    }
  }

  for (const action of actions) {
    const text = action.kind === "send_text" ? (action.text ?? "")
      : action.kind === "send_voice_note" ? `[voice note: ${action.transcript ?? ""}]`
      : `[photo: ${action.description ?? ""}] ${action.text ?? ""}`.trim();
    entries.push({ time: formatLocalTime(app.clock.now(), timeZone), from: "persona", text });
  }

  // Post all texts through the pipeline, seconds apart.
  const texts = actions.map((a, i) => {
    if (a.kind === "send_text") return { text: a.text ?? "" };
    if (a.kind === "send_voice_note") {
      const transcript = a.transcript ?? "";
      return { text: "", mediaUrl: `https://eval.media/voice/${Buffer.from(transcript).toString("base64url")}.caf` };
    }
    return { text: a.text ?? "", mediaUrl: photoUrls.get(i)! };
  });

  const handle = `sim-d${day}-${Date.now()}`;
  setPurpose("reply");
  if (texts.length === 1) {
    await textZoh(app, texts[0]!.text, handle, texts[0]!.mediaUrl);
  } else {
    await textZohBurst(app, texts, handle);
  }
  await app.built.queue.idle();
  clearPurpose();
  app.clock.advance(2_000);

  // Collect ZOH's replies → unread list (handled by caller's collectNewTexts next tick)
  // But we do collect here for the entries transcript.
  const sent = app.sendblue.sent;
  // Note: we don't add to unreadTexts here — the main loop's collectNewTexts handles that.
  // The sentWatermark is managed by the closure in runSimulation.
}

/** Execute a single send action (non-burst). */
async function executeSingle(
  action: PersonaAction,
  app: EvalApp,
  entries: TranscriptEntry[],
  timeZone: string,
  day: number,
  _logger: SimLogger,
  _leakChecker: ReturnType<typeof createLeakChecker>,
  _leakHits: LeakHit[],
): Promise<void> {
  const text = action.kind === "send_text" ? (action.text ?? "")
    : action.kind === "send_voice_note" ? ""
    : (action.text ?? "");
  const displayText = action.kind === "send_voice_note" ? `[voice note: ${action.transcript ?? ""}]`
    : action.kind === "send_photo" ? `[photo: ${action.description ?? ""}] ${action.text ?? ""}`.trim()
    : text;

  entries.push({ time: formatLocalTime(app.clock.now(), timeZone), from: "persona", text: displayText });

  let mediaUrl = "";
  if (action.kind === "send_photo") {
    const imgBuf = await generateImage(action.imageKind ?? "valid_proof", action.description ?? "");
    mediaUrl = `https://eval.media/photo/sim-${Date.now()}.png`;
    registerSimMedia(mediaUrl, imgBuf, "image/png");
  } else if (action.kind === "send_voice_note") {
    const transcript = action.transcript ?? "";
    mediaUrl = `https://eval.media/voice/${Buffer.from(transcript).toString("base64url")}.caf`;
  }

  const handle = `sim-d${day}-${Date.now()}`;
  setPurpose("reply");
  await textZoh(app, text, handle, mediaUrl);
  await app.built.queue.idle();
  clearPurpose();
  app.clock.advance(2_000);
}

// ---- State and schedule logging helpers ----

/** Previous snapshot for before/after diffing. */
let _prevSnapshot: Map<string, Map<string, string>> = new Map();

/** Full DB state including messages and schedule_events, with before/after diffing. */
async function logDbState(app: EvalApp, logger: SimLogger, clock: SimClock, event: StateRecord["event"], detail: string): Promise<void> {
  try {
    // Query ALL tables including messages (readSavedState excludes them).
    const tables = await app.client.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name",
    );
    const current = new Map<string, Map<string, string>>();
    const changes: TableChange[] = [];

    for (const { table_name } of tables.rows) {
      const rows = await app.client.query<Record<string, unknown>>(`select * from "${table_name.replace(/"/g, '""')}"`);
      const rowMap = new Map<string, string>();
      for (const row of rows.rows) {
        const id = String(row.id ?? JSON.stringify(row).slice(0, 40));
        const serialized = JSON.stringify(row);
        rowMap.set(id, serialized);

        const prevTable = _prevSnapshot.get(table_name);
        const prevRow = prevTable?.get(id);
        if (!prevRow) {
          changes.push({ table: table_name, action: "insert", rowId: id.slice(0, 36), after: row });
        } else if (prevRow !== serialized) {
          let before: Record<string, unknown> | undefined;
          try { before = JSON.parse(prevRow); } catch { /* skip */ }
          changes.push({ table: table_name, action: "update", rowId: id.slice(0, 36), before, after: row });
        }
      }
      // Deleted rows
      const prevTable = _prevSnapshot.get(table_name);
      if (prevTable) {
        for (const [id, prevSerialized] of prevTable) {
          if (!rowMap.has(id)) {
            let before: Record<string, unknown> | undefined;
            try { before = JSON.parse(prevSerialized); } catch { /* skip */ }
            changes.push({ table: table_name, action: "delete", rowId: id.slice(0, 36), before });
          }
        }
      }
      current.set(table_name, rowMap);
    }
    _prevSnapshot = current;

    logger.logState({ simTime: clock.now().toISOString(), realTime: new RealDate().toISOString(), event, eventDetail: detail, changes });
  } catch { /* non-fatal */ }
}

async function logScheduleEntries(app: EvalApp, logger: SimLogger, clock: SimClock): Promise<void> {
  try {
    const tester = await app.db.select().from(schema.testers).where(eq(schema.testers.phone, app.phone));
    if (!tester[0]) return;
    const sEntries = await app.db.select().from(schema.scheduleEntries).where(eq(schema.scheduleEntries.testerId, tester[0].id));
    for (const entry of sEntries) {
      logger.logSchedule({
        simTime: clock.now().toISOString(), realTime: new RealDate().toISOString(),
        entryId: entry.id, purpose: entry.purpose, why: entry.why ?? "", createdBy: entry.createdBy,
        dueAt: entry.dueAt.toISOString(), tooLateAt: entry.tooLateAt?.toISOString(),
        outcome: entry.status as "sent" | "blocked" | "moved" | "cancelled" | "missed" | "pending",
        outcomeReason: entry.outcome ?? undefined,
      });
    }
    // Also log schedule_events (the history of what happened to each entry).
    const entryIds = sEntries.map((e) => e.id);
    if (entryIds.length > 0) {
      const events = await app.db.select().from(schema.scheduleEvents).where(inArray(schema.scheduleEvents.entryId, entryIds));
      for (const ev of events) {
        logger.logSchedule({
          simTime: clock.now().toISOString(), realTime: new RealDate().toISOString(),
          entryId: ev.entryId ?? ev.ruleId ?? ev.id,
          purpose: `event:${ev.kind}`, why: ev.note ?? "", createdBy: ev.by,
          dueAt: ev.at.toISOString(),
          outcome: ev.kind as "sent" | "blocked" | "moved" | "cancelled" | "missed" | "pending",
          outcomeReason: ev.note ?? undefined,
        });
      }
    }
  } catch { /* non-fatal */ }
}

// ---- Utility helpers ----

function localHour(at: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(at));
}

function localMinute(at: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone, minute: "numeric" }).format(at));
}

function formatLocalTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(at).toLowerCase();
}

function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function log(opts: SimOptions, msg: string): void {
  if (opts.verbose !== false) console.log(msg);
}
