import { insideQuietHours, localDate } from "../coach/state.js";
import type { Db } from "../db/client.js";
import type { Tester } from "../db/schema.js";
import { loadStepSchedule } from "../schedule/needs.js";
import { addDays, type DayStep, type QuietClock } from "../time.js";

/** Days around today whose steps are loaded: yesterday (its night can run past midnight) through a week ahead (forecasts). */
const DAYS_BEFORE = 1;
const DAYS_AFTER = 7;

/**
 * #48: the tester with each nearby local day's step attached, so their quiet hours fit around it
 * (`quietOn`). #445: a day's step is when the work is expected that day, from the steps the planning pass designed
 * (`rhythm_needs.expected_work_times`). On a day with several, the one inside their quiet hours is the one the hours
 * move for (one end a day). Chosen quiet hours never stretch, so they need nothing loaded.
 */
export async function withDaySteps<T extends Tester>(db: Db, tester: T, now: Date): Promise<T & QuietClock> {
  if (tester.quietHoursChosen || tester.phase !== "active") return tester;
  const today = localDate(now, tester.timeZone);
  const dates = Array.from({ length: DAYS_BEFORE + DAYS_AFTER + 1 }, (_, i) => addDays(today, i - DAYS_BEFORE));
  const schedule = await loadStepSchedule(db, tester.id, dates);
  const steps: Record<string, DayStep | undefined> = {};
  for (const [date, times] of Object.entries(schedule)) if (times.length) steps[date] = times.find((s) => insideQuietHours(s.time, tester)) ?? times[0];
  return Object.keys(steps).length ? { ...tester, steps } : tester;
}
