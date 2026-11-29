// #260: moved to src/tracker/streak.ts; re-exported for backward compatibility (Part 1 deletes this file).
export {
  summarizeDays,
  streakRuns,
  hitRate,
  maintenanceStreak,
  type DayRecord,
  type PlanTerms,
  type DaySummary,
  type StreakRun,
  type HitRate,
  type CheckinRecord,
} from "../tracker/streak.js";
