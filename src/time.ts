import { insideQuietHours, localDate } from "./coach/state.js";
import { WEEKDAYS, type Tester, type Weekday } from "./db/schema.js";

/**
 * Pure date/time utilities used across the codebase. Moved from `src/nudges/schedule.ts` (#260)
 * so Part 1 can delete `src/nudges/` without touching callers.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** How long a step takes when the plan doesn't say. */
export const DEFAULT_STEP_MINUTES = 60;
/** The follow-up goes this long after the step should be finished (#71: while it's still fresh). */
export const FOLLOWUP_AFTER_MS = 5 * MINUTE;
/** #48: a night step's quiet hours start this long after its follow-up would go. */
export const QUIET_AFTER_FOLLOWUP_MS = 15 * MINUTE;
/** The check-in goes this long before step time. */
export const CHECKIN_LEAD_MS = 10 * MINUTE;
/** The kickoff can go out this long after quiet hours end (e.g. after a restart). */
export const KICKOFF_WINDOW_MS = 3 * 60 * MINUTE;

// ---- Their local day ----

/** #48: a day's step, for fitting that day's quiet hours around it (local "HH:MM" and its length). */
export interface DayStep {
  time: string;
  minutes: number | null;
}

/**
 * A tester's clock: time zone and stored quiet hours, plus (#48) each local date's step when it's known
 * (`withDaySteps`). Default quiet hours stretch around a step inside them; chosen ones never do.
 */
export type QuietClock = Pick<Tester, "timeZone" | "quietHoursStart" | "quietHoursEnd"> &
  Partial<Pick<Tester, "quietHoursChosen">> & { steps?: Record<string, DayStep | undefined> };

// ---- Date arithmetic ----

/** "YYYY-MM-DD" plus a number of days. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY);
}

/** "mon"…"sun" for a "YYYY-MM-DD". */
export function weekdayOf(date: string): Weekday {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return WEEKDAYS[(day + 6) % 7]!;
}

/** Local "HH:MM" (24-hour). */
export function localClock(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
}

/** The instant that is `hhmm` on local `date` in `timeZone`. */
export function zonedTime(date: string, hhmm: string, timeZone: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const [hh, mm] = hhmm.split(":").map(Number) as [number, number];
  const wanted = Date.UTC(y, m - 1, d, hh, mm);
  // Two passes settle the offset even across a DST change.
  let guess = wanted;
  for (let i = 0; i < 2; i++) guess = wanted - offsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/**
 * Parse a datetime string as the tester's local time when it has no offset.
 * If the string ends with Z or ±HH:MM, `new Date()` handles it correctly.
 * Otherwise treat it as local: split into date + time and use `zonedTime`.
 */
export function parseLocalDateTime(raw: string, timeZone: string): Date {
  if (/[Zz]$/.test(raw) || /[+-]\d{2}:\d{2}$/.test(raw)) return new Date(raw);
  // "YYYY-MM-DDTHH:MM" or "YYYY-MM-DD HH:MM" (with optional :SS)
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (m) return zonedTime(m[1]!, m[2]!, timeZone);
  // Fallback: let Date parse it (may be wrong, but better than crashing)
  return new Date(raw);
}

// ---- Quiet hours ----

/**
 * #48: the quiet hours of one local day (that morning's end, that night's start). A step inside default
 * quiet hours moves them so its texts get through: a night step pushes the start to just after its
 * follow-up (step + length + FOLLOWUP_AFTER_MS + QUIET_AFTER_FOLLOWUP_MS); a morning step pulls the end
 * to its heads-up (CHECKIN_LEAD_MS before). A step outside them, a rest day or chosen hours: unchanged.
 */
export function quietOn(date: string, t: QuietClock): { start: string; end: string } {
  const stored = { start: t.quietHoursStart, end: t.quietHoursEnd };
  const step = t.steps?.[date];
  if (!step || t.quietHoursChosen || !insideQuietHours(step.time, t)) return stored;
  const start = clockMinutes(stored.start);
  const span = (clockMinutes(stored.end) - start + 1440) % 1440;
  const into = (clockMinutes(step.time) - start + 1440) % 1440;
  // Before the middle of the quiet stretch it's a night step (bed at 11:50, 12:30); after it, a morning one (a 6 am run).
  if (into < span / 2) {
    const after = (step.minutes ?? DEFAULT_STEP_MINUTES) + (FOLLOWUP_AFTER_MS + QUIET_AFTER_FOLLOWUP_MS) / MINUTE;
    return { start: clockOf(start + Math.min(into + after, span)), end: stored.end };
  }
  return { start: stored.start, end: clockOf(start + into - CHECKIN_LEAD_MS / MINUTE) };
}

/** Whether ZOH's own texts are held at this moment: inside the quiet hours of the day it falls in (#48). */
export function quietNow(at: Date, t: QuietClock): boolean {
  const date = serviceDate(at, t);
  const stretched = [addDays(date, -1), date].some((d) => {
    const q = quietOn(d, t);
    return q.start !== t.quietHoursStart || q.end !== t.quietHoursEnd;
  });
  if (!stretched) return insideQuietHours(localClock(at, t.timeZone), t);
  const day = dayBounds(date, t);
  return at.getTime() < day.start || at.getTime() >= day.end;
}

// ---- Service date and day bounds ----

/**
 * The local day a moment belongs to: the calendar date, except between midnight and quiet hours
 * when they start after midnight (quiet hours 00:30 to 08:00: 00:15 is still yesterday's evening).
 */
export function serviceDate(at: Date, t: QuietClock): string {
  const date = localDate(at, t.timeZone);
  // #48: yesterday's own quiet hours, which a late step pushes past midnight.
  const start = quietOn(addDays(date, -1), t).start;
  return start < "12:00" && localClock(at, t.timeZone) < start ? addDays(date, -1) : date;
}

/** A local day's waking window: from the end of that day's quiet hours to their start (that night, or after midnight). */
export function dayBounds(date: string, t: QuietClock): { start: number; end: number } {
  const q = quietOn(date, t);
  const start = zonedTime(date, q.end, t.timeZone).getTime();
  const endDate = q.start >= "12:00" ? date : addDays(date, 1);
  return { start, end: zonedTime(endDate, q.start, t.timeZone).getTime() };
}

// ---- Private helpers ----

function offsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** "HH:MM" as minutes after midnight, and back (any number of minutes, wrapped to a day). */
function clockMinutes(clock: string): number {
  const [h, m] = clock.split(":").map(Number);
  return h! * 60 + m!;
}
function clockOf(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}
