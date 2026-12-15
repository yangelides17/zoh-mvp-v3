import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CoachState } from "../src/coach/state.js";
import { buildStateBlock, FIXED_INSTRUCTIONS, fullVoiceInstructions, moments, MOMENTS, type Moment } from "../src/coach/prompt.js";
import { TOOL_DEFINITIONS } from "../src/coach/tools.js";
import { VOICE_DOC_PATH } from "../src/coach/voice.js";
import { at, note, state, step, tester, week } from "./sheet-fixtures.js";

/**
 * #199: the status sheet states facts, never orders. Built here as plain objects (no database) for the situations
 * whose consequences the code guarantees, so each fact shows exactly when it applies; how to act on it lives in the
 * section its moment names, which every phase that can show it reads.
 */


const sheet = (o: Partial<CoachState> = {}) => buildStateBlock(state(o));
const carries = (s: string) => /This text carries \(not sent yet\):\n((?:- .*\n?)*)/.exec(s)?.[1] ?? "";

describe("the status sheet's code-guaranteed facts, each when it applies (#199)", () => {
  it("a first text during text onboarding: first text, no name, and nothing about a plan, a goal menu or plan questions (#445)", () => {
    const s = state({ tester: tester({ phase: "onboarding", name: null, goalSlug: null }), goal: undefined, isFirstText: true });
    const block = buildStateBlock(s);
    expect(block).toContain("First text from this tester: yes");
    expect(block).toContain("Name: not given yet");
    for (const gone of ["Goal list", "choose_goal", "Still open", "Saved plan answers", "Locked plan", "Today:"]) expect(block, gone).not.toContain(gone);
    expect(moments(s)).toEqual(["Onboarding"]);
  });

  it("#445: in onboarding after a founder's call: the goal picked on the call, the call is on, and it isn't text onboarding", () => {
    const s = state({ tester: tester({ phase: "onboarding" }), onboardingCall: { notesReady: true } });
    const block = buildStateBlock(s);
    expect(block).toContain("Goal picked on their call: Read more");
    expect(block).toContain("Onboarding call: on (a founder has confirmed their call; nothing is agreed by text yet, so their yes to your summary is what starts it)");
    expect(moments(s)).toEqual(["Onboarding call"]);
  });

  it("#48: default quiet hours moved to fit today's step say so; ones they chose are stated as theirs", () => {
    expect(sheet({ quietToday: { start: "00:30", end: "09:00" } })).toContain("Quiet hours: 00:30 to 09:00 (today's, moved to fit the step; usually 22:00 to 09:00)");
    expect(sheet({ tester: tester({ quietHoursStart: "23:00", quietHoursEnd: "08:00", quietHoursChosen: true }), quietToday: { start: "23:00", end: "08:00" } })).toContain("Quiet hours: 23:00 to 08:00 (they chose these)");
    expect(sheet()).not.toContain("Quiet hours");
  });

  it("#445: today's steps, each with its verdict, its logs and their proof files; proof is a moment once there's any", () => {
    const quiet = state({ steps: [step()] });
    expect(buildStateBlock(quiet)).toContain("Today: Tue 2026-11-10.");
    expect(buildStateBlock(quiet)).toContain('Today\'s step [e:11111111]: "10 pages of Dune". Verdict: not judged yet. Logs: none yet.');
    expect(buildStateBlock(quiet)).toContain("No photo, screenshot, voice note, video or document from them today.");
    expect(moments(quiet)).not.toContain("Proof");

    const logged = state({
      steps: [step({ logs: [{ ref: "e:22222222", text: "Read 12 pages", amount: "12 pages", proofFile: "f:33333333" }] }), step({ ref: "e:44444444", text: "Run 3 times", date: "2026-11-09", verdict: "partly_kept", judgedAt: at("2026-11-10T14:00:00Z") })],
      proof: { today: 1, zohTextsSince: 0 } as unknown as CoachState["proof"],
    });
    const block = buildStateBlock(logged);
    expect(block).toContain('Logs: e:22222222 "Read 12 pages" (12 pages), proof file f:33333333.');
    expect(block).toContain('This week\'s step [e:44444444]: "Run 3 times". Verdict: partly kept. Logs: none yet.');
    expect(block).toContain("Proof sent today: 1.");
    expect(moments(logged)).toContain("Proof");
    // A log with no file sent today is still proof in play.
    expect(moments(state({ steps: [step({ logs: [{ ref: "e:2", text: "did it" }] })] }))).toContain("Proof");
  });

  it("#211, #445: the reflection follows a kept step: open, then landed once its note is saved, or closed by a text ZOH started or their going quiet", () => {
    const kept = step({ verdict: "kept", judgedAt: at("2026-11-10T14:00:00Z") });
    const open = sheet({ steps: [kept], reflection: { open: true, step: kept } });
    expect(open).toContain("Reflection on [e:11111111]: none saved yet. The reflection is still open.");
    expect(sheet({ steps: [kept], reflection: { open: false, closedBy: "landed", step: kept, saved: "Reflection on 2026-11-10: easier than I thought" } })).toContain('Reflection on [e:11111111]: "Reflection on 2026-11-10: easier than I thought". The reflection has landed.');
    expect(sheet({ steps: [kept], reflection: { open: false, closedBy: "quiet", step: kept } })).toContain("The reflection has closed: they went quiet for a while after your last text.");
    expect(sheet({ steps: [kept], reflection: { open: false, closedBy: "started", step: kept } })).toContain("The reflection has closed: you've texted them since.");
    // Nothing kept today: no reflection line.
    expect(sheet({ steps: [step()] })).not.toContain("Reflection on");
  });

  it("#445: misses in a row are stated per commitment, from its judgments, and slipping is a moment", () => {
    const s = state({ slips: [{ commitmentRef: "e:55555555", commitment: "Read 10 pages a day", missesInARow: 2 }] });
    expect(buildStateBlock(s)).toContain('Missed in a row: 2 on "Read 10 pages a day" [e:55555555].');
    expect(moments(s)).toContain("When they start to slip");
    expect(moments(state())).not.toContain("When they start to slip");
  });

  it("#78, #102, #445: Sunday's recap, not given, in this text (the 6 pm one, recorded by the app), then given; the week from its verdicts, logs and lessons", () => {
    const sunday = { today: "2026-11-15", now: at("2026-11-15T22:00:00Z") };
    expect(sheet({ ...sunday, week: week() })).toContain("WEEK LOOK-BACK, Mon 2026-11-09 to today. Recap: not given yet.");
    // #103, #199: the tally names its days, so "every day" can be checked against the sheet itself.
    expect(sheet({ ...sunday, week: week() })).toContain("This week's steps: 1 kept (Mon), 0 partly kept, 1 missed (Tue), 0 excused, today included.");
    expect(sheet({ ...sunday, week: week() })).toContain("Logged this week:\n- nothing yet\nLessons saved this week:\n- none yet");
    const full = sheet({ ...sunday, week: week({ logs: [{ date: "2026-11-09", text: "Read 12 pages", amount: "12 pages" }], takeaways: ["Takeaway (applied): mornings work better"] }) });
    expect(full).toContain("Logged this week:\n- Mon: Read 12 pages (12 pages)");
    expect(full).toContain("Lessons saved this week:\n- Takeaway (applied): mornings work better");
    const lookback = sheet({ ...sunday, week: week(), nudgeMoment: "lookback" });
    expect(carries(lookback)).toContain("- the week's recap (WEEK LOOK-BACK below; the app records it)");
    expect(lookback).toContain("Recap: in this text.");
    expect(carries(sheet({ ...sunday, week: week({ recapped: true, recappedNow: true }) }))).toContain("- the week's recap (WEEK LOOK-BACK below; recorded)");
    const given = sheet({ ...sunday, week: week({ recapped: true }) });
    expect(given).toContain("Recap: given today (in conversation or its own text).");
    expect(given).not.toContain("This text carries");
  });

  it("the team: notes, a request not done, a request carried by a text it starts, and one marked done in this reply", () => {
    const n = note("n1", "Traveling next week");
    const r = note("r1", "Share https://example.com/sleep");
    const threads = sheet({ teamNotes: [n], teamRequests: [r] });
    expect(threads).toMatch(/FROM THE TEAM, notes:\n- Nov 10: Traveling next week/);
    expect(threads).toMatch(/FROM THE TEAM, request \[\w+:?\w*\], not done yet: Share https:\/\/example.com\/sleep/);
    const carried = sheet({ teamRequests: [r], nudgeMoment: "kickoff", carry: { requestId: "r1" } as CoachState["carry"] });
    expect(carries(carried)).toMatch(/- the team's request \[.+\] \(the app records it\): Share https:\/\/example.com\/sleep/);
    expect(carried).not.toContain("not done yet");
    expect(carries(sheet({ teamRequestsDone: [r] }))).toMatch(/- the team's request \[.+\] \(you marked it done\): Share/);
  });

  it("paused and stopped: said as facts, with whether ZOH has asked about restarting", () => {
    const paused = sheet({ pause: { startedAt: at("2026-11-08T15:00:00Z"), reason: "travel", until: "2026-11-14" } as unknown as CoachState["pause"] });
    expect(paused).toContain("PAUSED: they asked for a break on 2026-11-08 (travel), back on 2026-11-14 (it lifts that morning). Nothing you'd start goes out.");
    const stopped = (asked: boolean) => sheet({ stopped: { since: at("2026-11-08T15:00:00Z"), asked } });
    expect(stopped(false)).toContain("STOPPED: they texted stop on 2026-11-08. Nothing you'd start goes out. Not asked yet if they want to restart.");
    expect(stopped(true)).toContain("You've asked if they want to restart.");
  });
});

/** Which phases can show each moment, and the instructions each phase reads. */
// #443: "planning" phase retired.
const PHASES: Record<Moment, ("onboarding" | "active")[]> = {
  Onboarding: ["onboarding"],
  // #445: between a founder's Confirm and their yes they're in onboarding, reading the call's instructions (the full voice).
  "Onboarding call": ["active"],
  // #443: Plan agreement, Today's step, Changing the plan retired.
  "Every text you start": ["active"],
  Proof: ["active"],
  "When they start to slip": ["active"],
  "Sunday look-back": ["active"],
};
// #443: "planning" phase retired.
const INSTRUCTIONS = { onboarding: FIXED_INSTRUCTIONS, active: fullVoiceInstructions() };
const sees = (text: string, name: string) => text.toLowerCase().includes(name.toLowerCase());

describe("moments and their guidance (#199)", () => {
  const page = readFileSync(VOICE_DOC_PATH, "utf8");
  const headings = [...page.matchAll(/^#+ (.*?)(?:\s*<!--.*-->)?\s*$/gm)].map((m) => m[1]);

  it("names each moment by a page heading (onboarding by its own section), so #200 can load sections by them", () => {
    for (const m of MOMENTS) if (m !== "Onboarding") expect(headings, m).toContain(m);
    expect(FIXED_INSTRUCTIONS).toContain("ONBOARDING (phase");
  });

  it("puts each moment's guidance in the instructions of every phase where it can appear", () => {
    for (const m of MOMENTS) for (const phase of PHASES[m]) expect(sees(INSTRUCTIONS[phase], m), `${m} in ${phase}`).toBe(true);
  });

  it("names more than one moment at once when more than one applies", () => {
    const busy = state({
      today: "2026-11-15",
      week: week(),
      steps: [step({ date: "2026-11-15", verdict: "kept", judgedAt: at("2026-11-15T20:00:00Z") })],
      proof: { today: 1, zohTextsSince: 1 } as unknown as CoachState["proof"],
      teamNotes: [note("n1", "x")],
    });
    // #443: Today's step retired. Proof and Sunday look-back stay.
    expect(moments(busy)).toEqual(["Proof", "Sunday look-back"]);
    expect(buildStateBlock(busy)).toContain("Moments now: Proof; Sunday look-back\n");
  });
});

describe("labels in sync (#199)", () => {
  // Every sheet label the page, the coach's notes or a tool description points to.
  // #357: "This text carries" was quoted only by record_checkin; the sheet still states it. #314 PR 3: likewise
  // "NUDGE MOMENT": each text ZOH starts reads its own goal now, so nothing quotes it.
  const LABELS = ["WEEK LOOK-BACK", "FROM THE TEAM", "STOPPED", "PAUSED"];
  const quoting = [fullVoiceInstructions(), FIXED_INSTRUCTIONS, readFileSync("src/coach/coach.ts", "utf8"), JSON.stringify(TOOL_DEFINITIONS)].join("\n");
  const sheets = [
    sheet({ teamNotes: [note("n1", "x")], teamRequestsDone: [note("r1", "y")], nudgeMoment: "kickoff", today: "2026-11-15", week: week() }),
    sheet({ nudgeMoment: "lookback", today: "2026-11-15", week: week() }),
    sheet({ today: "2026-11-16", pause: { startedAt: at("2026-11-08T15:00:00Z"), reason: null, until: null } as unknown as CoachState["pause"] }),
    sheet({ stopped: { since: at("2026-11-08T15:00:00Z"), asked: false } }),
  ].join("\n");

  it("each label quoted anywhere appears on a sheet built for some situation", () => {
    for (const l of LABELS) {
      expect(quoting.includes(l) || l === "PAUSED" || l === "STOPPED", `${l} is quoted`).toBe(true);
      expect(sheets, l).toContain(l);
    }
  });

  it("nothing still points to a label the sheet dropped", () => {
    for (const old of ["THIS TEXT ALSO", "Onboarding is NOT finished", "Plan saved but not sent yet"]) expect(quoting, old).not.toContain(old);
  });
});
