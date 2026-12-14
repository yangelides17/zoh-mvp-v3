import type { Tester } from "../src/db/schema.js";
import type { CoachState } from "../src/coach/state.js";
import type { TodayStep } from "../src/coach/today.js";
import type { JudgedStep } from "../src/memory/views.js";
import type { WeekLookback } from "../src/coach/week.js";

/**
 * Coach states built as plain objects (no database), for the status sheet (#199) and which instructions load (#200).
 * Only the fields the sheet and the loader read; the casts keep the rest of each row out of the way.
 */

export const TZ = "America/New_York";
export const at = (iso: string) => new Date(iso);

export const tester = (o: Partial<Tester> = {}) =>
  ({
    id: "t1",
    phone: "+15555550100",
    name: "Sam",
    goalSlug: "reading",
    phase: "active",
    timeZone: TZ,
    timeZoneStatus: "assumed_eastern",
    quietHoursStart: "22:00",
    quietHoursEnd: "09:00",
    quietHoursChosen: false,
    quietHoursAskedFor: null,
    styleNotes: null,
    ...o,
  }) as unknown as Tester;

/** One of today's steps, as the coach's state carries it: open, with no logs, unless given. */
export const step = (o: Partial<TodayStep> = {}): TodayStep => ({
  id: "11111111-0000-0000-0000-000000000000",
  ref: "e:11111111",
  text: "10 pages of Dune",
  date: "2026-11-10",
  goalPageId: "g1",
  commitmentId: "c1",
  logs: [],
  ...o,
});

/** A judged step, as the week's look-back lists it. */
export const judged = (date: string, verdict: JudgedStep["verdict"]): JudgedStep => ({ stepId: `s-${date}`, date, text: "10 pages of Dune", verdict, reason: null, goalPageId: "g1", judgedAt: at(`${date}T23:00:00Z`) });

export const week = (o: Partial<WeekLookback> = {}): WeekLookback => ({
  from: "2026-11-09",
  to: "2026-11-15",
  judged: [judged("2026-11-09", "kept"), judged("2026-11-10", "missed")],
  logs: [],
  takeaways: [],
  recapped: false,
  recappedNow: false,
  ...o,
});

export const note = (id: string, body: string) => ({ id, body, createdAt: at("2026-11-10T14:00:00Z") }) as unknown as CoachState["teamNotes"][number];

/** Tuesday Nov 10, 2026, 10 am in New York: an active tester with a commitment running, nothing happened yet today. */
export function state(o: Partial<CoachState> = {}): CoachState {
  const t = o.tester ?? tester();
  return {
    tester: t,
    goal: { slug: "reading", title: "Read more", description: "reading", planQuestions: [] } as unknown as CoachState["goal"],
    committed: t.phase === "active",
    today: "2026-11-10",
    quietToday: { start: "22:00", end: "09:00" },
    steps: [],
    slips: [],
    proof: { today: 0, zohTextsSince: 0 } as unknown as CoachState["proof"],
    suggestions: [],
    teamNotes: [],
    guidance: [],
    teamRequests: [],
    teamRequestsDone: [],
    teamQuestions: [],
    lastTesterText: "",
    lastZohText: "",
    isFirstText: false,
    openItems: [],
    planned: [],
    unkept: [],
    texts: [],
    pendingFounderEntries: [],
    approvedTextQueued: [],
    now: at("2026-11-10T15:00:00Z"),
    ...o,
  };
}
