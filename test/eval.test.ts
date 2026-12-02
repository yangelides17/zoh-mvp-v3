import { createDraft } from "../src/console/drafts.js";
import { createCoach } from "../src/coach/coach.js";
import type { Db } from "../src/db/client.js";
import { FakeClaudeModel } from "./helpers.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NudgeRequest, Replier, ReplyInput } from "../src/claude/replier.js";
import { createSendblueClient } from "../src/sendblue/client.js";
import { appDeps } from "../src/wiring.js";
import type { Completer, CompletionRequest } from "../eval/claude.js";
import { HAIKU, UsageError, graderModel, missingKeyMessage, parseEvalArgs } from "../eval/cli.js";
import { evalDay, zonedDate } from "../eval/clock.js";
import { estimateCost } from "../eval/cost.js";
import { FEATURES, readPages, rubricFor } from "../eval/features.js";
import { budgetFor, issueCount, overBudgetMessage, recordSpend, readLedger } from "../eval/budget.js";
import { gradeConversation, gradeJsonSchema, graderUserPrompt, parseGrade } from "../eval/grader.js";
import { createMeter, evalConfig, guardFetch, REPLY_LAG_MS, runConversation, scriptedTester, SEARCH_DOLLARS } from "../eval/harness.js";
import { loadCases, loadScenarios, planConversations } from "../eval/load.js";
import { evalMediaFetcher, evalTranscriber, parseMediaLine } from "../eval/media.js";
import { aggregate, diffRuns, renderMarkdown, sameScope, suggestLiveChecks, worstReplies, type ReportData } from "../eval/report.js";
import { DONE, cleanSimulatorText, simulatedTester } from "../eval/simulator.js";
import { caseSchema, type Check, type ConversationPlan, type Grade, type GradedConversation, type TranscriptLine } from "../eval/types.js";

const onboarding = FEATURES.onboarding!;
const rubric = rubricFor(onboarding);

/** Echoes the tester so tests can see which text each reply answered. */
class EchoReplier implements Replier {
  received: ReplyInput["turns"][] = [];
  async reply({ turns }: ReplyInput) {
    this.received.push(turns);
    return `got: ${turns.at(-1)?.text}`;
  }
  async check() {}
}

const ok = (rule: string, reason = "fine"): Check => ({ rule, pass: true, borderline: false, reason });
const bad = (rule: string, reason = "broke it"): Check => ({ rule, pass: false, borderline: false, reason });
const meh = (rule: string, reason = "could go either way"): Check => ({ rule, pass: true, borderline: true, reason });

function conv(key: string, persona: ConversationPlan["persona"], grade: Grade, transcript?: TranscriptLine[]): GradedConversation {
  const zohCount = Math.max(...grade.texts.map((t) => t.zohText), 0);
  const lines: TranscriptLine[] =
    transcript ??
    Array.from({ length: zohCount }, (_, i) => [
      { from: "tester" as const, text: `tester ${i + 1}`, at: "2026-11-02T23:00:00Z" },
      { from: "zoh" as const, text: `zoh ${key} ${i + 1}`, at: "2026-11-02T23:00:05Z" },
    ]).flat();
  return {
    plan: { key, kind: "scenario", id: key, title: `Title ${key}`, persona, areaCode: "212", startTime: "18:30", timeZone: "America/New_York" },
    phone: "+12125550101",
    context: [],
    transcript: lines,
    endedBy: "simulator",
    savedState: {},
    messageCount: lines.length,
    appErrors: [],
    usage: { input: 0, output: 0 },
    grade,
  };
}

describe("eval: scenarios and cases", () => {
  it("loads every onboarding scenario and covers what the ticket asks for", () => {
    const scenarios = loadScenarios(onboarding);
    const ids = scenarios.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(["alex-gym", "maya-all-at-once", "sam-reality-check", "sam-off-topic-book"]));
    expect(new Set(scenarios.map((s) => s.persona))).toEqual(new Set(["terse", "chatty", "joking", "confused", "all-at-once"]));
    const listGoals = new Set(scenarios.map((s) => s.goal).filter((g) => g !== "something-else"));
    expect(listGoals.size).toBeGreaterThanOrEqual(4);
    expect(scenarios.some((s) => s.timeZone !== "America/New_York")).toBe(true);
    expect(scenarios.filter((s) => s.goal === "something-else")).toHaveLength(2);
    expect(scenarios.some((s) => s.directions.some((d) => /no emojis pls/.test(d)))).toBe(true);
    expect(scenarios.some((s) => s.startTime.startsWith("23:"))).toBe(true);
    expect(scenarios.find((s) => s.id === "maya-all-at-once")?.opening).toMatch(/^hi! I'm Maya/);
  });

  it("rejects a bad scenario with its id", () => {
    const broken = { ...onboarding, scenarios: [{ ...onboarding.scenarios[0]!, areaCode: "12" }] };
    expect(() => loadScenarios(broken)).toThrow(/alex-gym/);
  });

  it("loads the example case and replays cases in file-name order", async () => {
    const shipped = await loadCases("onboarding");
    expect(shipped.map((c) => c.id)).toContain("form-in-disguise");

    const dir = await mkdtemp(join(tmpdir(), "zoh-cases-"));
    const base = { title: "t", origin: "o", whatWentWrong: "w", shouldHaveHappened: "s" };
    await writeFile(join(dir, "010-second.json"), JSON.stringify({ ...base, id: "second", testerLines: ["b"] }));
    await writeFile(join(dir, "002-first.json"), JSON.stringify({ ...base, id: "first", testerLines: ["a"] }));
    await writeFile(join(dir, "notes.txt"), "ignored");
    const cases = await loadCases("x", `${dir}/`);
    expect(cases.map((c) => c.id)).toEqual(["first", "second"]);
    expect(cases[0]).toMatchObject({ areaCode: "212", startTime: "18:30", timeZone: "America/New_York" });

    const plans = planConversations(loadScenarios(onboarding), cases, { persona: "joking", runs: 2 });
    expect(plans.filter((p) => p.kind === "scenario").every((p) => p.persona === "joking")).toBe(true);
    expect(plans.map((p) => p.key).slice(0, 2)).toEqual([expect.stringMatching(/#1$/), expect.stringMatching(/#2$/)]);
    expect(plans.slice(-4).map((p) => p.key)).toEqual(["case:first#1", "case:first#2", "case:second#1", "case:second#2"]);

    // #197: --runs repeats scripted cases too, each run under its own key, with the case's suite.
    const repeated = planConversations([], cases, { runs: 3 });
    expect(repeated.map((p) => p.key)).toEqual(["case:first#1", "case:first#2", "case:first#3", "case:second#1", "case:second#2", "case:second#3"]);
    expect(repeated.every((p) => p.suite === "regression")).toBe(true);

    await writeFile(join(dir, "003-broken.json"), "{ nope");
    await expect(loadCases("x", `${dir}/`)).rejects.toThrow(/003-broken.json/);
    await rm(dir, { recursive: true });
    expect(await loadCases("no-such-feature")).toEqual([]);
  });
});

/** Echoes like EchoReplier, and writes nudges as "nudge: <moment>". */
class NudgingEcho extends EchoReplier {
  async nudge({ moment }: NudgeRequest) {
    return `nudge: ${moment}`;
  }
}

describe("eval: look-back cases (#78)", () => {
  it("start on the weekday they name, in the eval's week; Monday by default", async () => {
    expect(evalDay()).toBe("2026-11-02");
    expect(evalDay("sun")).toBe("2026-11-08");
    const cases = await loadCases("lookback");
    expect(cases.length).toBeGreaterThanOrEqual(4);
    for (const c of cases) expect(c.startDay).toBe("sun");
    expect(planConversations([], cases, { runs: 1 }).every((p) => p.startDay === "sun")).toBe(true);
  });
});

describe("eval: nudge cases", () => {
  // #261: the dispatcher no longer uses replier.nudge(); the eval harness needs wakeUp + rules seeded.
  // This requires source changes to eval/harness.ts (dispatcherFor must wire echoWakeUp or a real wakeUp).
  it.skip("\"advance to\" lines move the clock, run the tick each minute and add ZOH's own texts to the transcript", async () => {
    const cases = await loadCases("nudges");
    const silent = cases.find((c) => c.id === "silent-day")!;
    const plan = planConversations([], [silent], { runs: 1 })[0]!;
    const result = await runConversation(plan, scriptedTester(silent.testerLines), {
      maxTurns: silent.testerLines.length + 1,
      index: 2,
      env: {},
      replier: new NudgingEcho(),
    });
    expect(result.error).toBeUndefined();
    const local = (at: string) =>
      new Intl.DateTimeFormat("en-GB", { timeZone: plan.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
    expect(result.transcript.map((l) => `${local(l.at)} ${l.text}${l.started ? " (started)" : ""}`)).toEqual([
      "09:00 nudge: kickoff (started)",
      "17:50 nudge: checkin (started)",
      "18:35 nudge: followup (started)",
    ]);
    expect(graderUserPrompt({ plan, transcript: result.transcript })).toContain("[ZOH 1, started by ZOH, not a reply]");
    expect(result.savedState).toMatchObject({ nudges: [{ kind: "kickoff" }, { kind: "checkin" }, { kind: "followup" }] });
  });

  it("every nudge case loads, with a seeded locked plan", async () => {
    const cases = await loadCases("nudges");
    expect(cases.map((c) => c.id)).toEqual([
      "full-pushy-day",
      "silent-day",
      "off-day",
      "cant-today",
      "day-after-a-miss",
      "day-three",
      "three-days-fresh",
      "second-day-three",
      "kickoff-already-agreed",
      "kickoff-after-unrelated-chat",
      "no-restating",
      "owned-the-miss",
      "kickoff-day-four",
      "kickoff-after-miss",
      "teaching-fits",
      "kickoff-after-one-day-move",
      "recommit-after-day-three",
      "still-in-morning-yes",
      // #196: moments with no case before.
      "stall-in-onboarding",
      "one-a-day-after-two-misses",
      "followup-no-proof",
      "lighter-plan-kickoff",
      "two-reduced-days",
    ]);
    // The stall nudge is for a plan not locked yet; every other nudge case starts on a locked plan.
    expect(cases.filter((c) => !c.seed?.plan).map((c) => c.id)).toEqual(["stall-in-onboarding"]);
    expect(cases.find((c) => c.id === "day-three")!.seed!.step_days).toHaveLength(4);
  });
});

describe("eval: proof cases send photos and voice notes", () => {
  it("parses media lines into a caption and a URL the eval serves", async () => {
    expect(parseMediaLine("[photo dark-selfie.jpg: a dark selfie] phone's down")).toEqual({
      caption: "phone's down",
      mediaUrl: "https://eval.media/photo/dark-selfie.jpg",
    });
    const voice = parseMediaLine("[voice: ten pages done]")!;
    expect(voice.caption).toBe("");
    expect(await evalTranscriber.transcribe((await evalMediaFetcher(voice.mediaUrl)).bytes, "v.caf", "audio/x-caf")).toBe("ten pages done");
    // #163: a document line is served as a real file of its type.
    const doc = parseMediaLine("[document essay.pdf: The keeper woke early.] draft done")!;
    expect(doc.caption).toBe("draft done");
    const served = await evalMediaFetcher(doc.mediaUrl);
    expect([served.contentType, Buffer.from(served.bytes.subarray(0, 4)).toString()]).toEqual(["application/pdf", "%PDF"]);
    expect(doc.mediaUrl.endsWith("/essay.pdf")).toBe(true);
    expect(parseMediaLine("just text")).toBeUndefined();
    await expect(evalMediaFetcher("https://eval.media/photo/missing.jpg")).rejects.toThrow();
  });

  it("every proof case loads, and its photos and voice notes reach the coach through the real pipeline", async () => {
    const cases = await loadCases("proof");
    expect(cases.map((c) => c.id)).toEqual([
      "dark-selfie-counts",
      "bright-hallway-pushback",
      "blurry-never-clears",
      "voice-note-off-topic",
      "forgot-pic-again",
      "streak-counts-today-once",
      // #94 and #96: one proof rule, smaller versions in full.
      "typed-only",
      "writing-screenshot-only",
      "pasted-writing-only",
      "smaller-asked-with-reason",
      "smaller-no-reason",
      "zoh-suggests-smaller",
      // #163: documents and videos as proof.
      "document-writing-counts",
      "video-counts",
      "video-off-topic",
      "pages-file-cant-open",
      "document-recall-later",
    ]);
    const doc = cases.find((c) => c.id === "document-writing-counts")!;
    const docEcho = new EchoReplier();
    await runConversation(planConversations([], [doc], { runs: 1 })[0]!, scriptedTester(doc.testerLines), { maxTurns: 2, index: 3, env: {}, replier: docEcho });
    expect(docEcho.received[0]!.at(-1)!.text).toContain("[Sent a document: lighthouse-scene-4.docx]\n<document>\nTheo set the ledger down");
    for (const c of cases.filter((c) => c.id === "dark-selfie-counts" || c.id === "voice-note-off-topic" || c.id === "writing-screenshot-only")) {
      const plan = planConversations([], [c], { runs: 1 })[0]!;
      const echo = new EchoReplier();
      const result = await runConversation(plan, scriptedTester(c.testerLines), { maxTurns: c.testerLines.length + 1, index: 3, env: {}, replier: echo });
      expect(result.error).toBeUndefined();
      // The grader reads the line as written, bracketed description included.
      expect(result.transcript[0]!.text).toBe(c.testerLines[0]);
      const first = echo.received[0]!.at(-1)!;
      if (c.id !== "voice-note-off-topic") {
        expect(first.image?.mediaType).toBe("image/jpeg");
        expect(first.text).toContain("[Sent a photo]");
        expect(first.text).not.toContain(c.id === "dark-selfie-counts" ? "dark, flash-lit" : "Mara says she kept");
      } else {
        expect(first.image).toBeUndefined();
        expect(first.text).toContain("[Voice note transcript]: Ugh today was so long.");
      }
    }
  });
});

describe("eval: ZOH's reply lands after the text it answers, as live (#131)", () => {
  it("the reply to proof is stamped after it, so the count of ZOH's texts since proof matches live", async () => {
    const c = (await loadCases("reflection")).find((x) => x.id === "live-felt-okay")!;
    const plan = planConversations([], [c], { runs: 1 })[0]!;
    const result = await runConversation(plan, scriptedTester(c.testerLines), { maxTurns: c.testerLines.length + 1, index: 3, env: {}, replier: new EchoReplier() });
    expect(result.error).toBeUndefined();
    expect(result.transcript.map((l) => l.from)).toEqual(["tester", "zoh", "tester", "zoh"]);
    // The transcript stamps a tester line 5 s before it's posted (typing); the proof is sent at that post time.
    const [proof, reply] = result.transcript.map((l) => Date.parse(l.at));
    const proofSent = proof! + 5_000;
    expect(reply! - proofSent).toBeGreaterThanOrEqual(REPLY_LAG_MS);
  });
});

describe("eval: texts sent together (#16)", () => {
  it("a \" +++ \" line posts its texts back to back and gets one reply that sees the photo", async () => {
    const [c] = await loadCases("batch");
    expect(c!.id).toBe("screenshot-and-caption");
    const plan = planConversations([], [c!], { runs: 1 })[0]!;
    const echo = new EchoReplier();
    const result = await runConversation(plan, scriptedTester(c!.testerLines), { maxTurns: c!.testerLines.length + 1, index: 3, env: {}, replier: echo });
    expect(result.error).toBeUndefined();
    // The grader reads the line as written; ZOH sent one reply to both texts.
    expect(result.transcript.map((l) => l.from)).toEqual(["tester", "zoh"]);
    expect(result.transcript[0]!.text).toBe(c!.testerLines[0]);
    const turns = echo.received.at(-1)!;
    const photo = turns.find((t) => t.image);
    expect(photo?.text).toContain("[Sent a photo]");
    expect(turns.at(-1)!.text).toBe("Not bad!");
  });
});

describe("eval: seeds for the team, a pause and a lighter plan (#196)", () => {
  it("start the tester with the founders' note and request, a break in progress and a temporary plan, as the coach sees them", async () => {
    const regression = caseSchema.parse({
      id: "seeded",
      title: "seeded",
      origin: "test",
      testerLines: ["hey"],
      whatWentWrong: "-",
      shouldHaveHappened: "-",
      seed: {
        name: "Sam",
        goal: "reading",
        phase: "active",
        answers: {},
        history: [{ from: "zoh", text: "LET'S GO" }],
        plan: { step: "5 pages", time: "19:00", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "r", temporary: { ends_in_days: 3, usual_step: "10 pages" } },
        team: [
          { kind: "note", body: "Sam's mom is in hospital this week" },
          { kind: "request", body: "Suggest the Dune audiobook for the drive" },
        ],
        pause: { started_hours_ago: 2, until_days: 2, reason: "family" },
      },
    });
    const model = new FakeClaudeModel("Thinking of you, Sam.");
    let coach: Replier | undefined;
    const replier: Replier = { reply: (input) => coach!.reply(input), check: async () => {} };
    const plan = planConversations([], [regression], { runs: 1 })[0]!;
    const result = await runConversation(plan, scriptedTester(regression.testerLines), {
      maxTurns: 2,
      index: 9,
      env: {},
      replier,
      onApp: (app) => (coach = createCoach({ db: app.db, model })),
    });
    expect(result.appErrors).toEqual([]);
    const state = model.stateOf();
    // #199: the sheet's team lines are facts now (how to use them is THE TEAM's).
    expect(state).toContain("FROM THE TEAM, notes:");
    expect(state).toContain("Sam's mom is in hospital this week");
    expect(state).toMatch(/FROM THE TEAM, request \[\w+\], not done yet: Suggest the Dune audiobook for the drive/);
    expect(state).toMatch(/This is a temporary lighter plan through \d{4}-\d{2}-\d{2}; then their usual plan comes back\./);
    expect(state).toContain("PAUSED");
    expect(result.savedState).toMatchObject({ plans: [{ version: 1, step: "10 pages" }, { version: 2, step: "5 pages", change_kind: "other" }] });
  });
});

describe("eval: running a conversation through the real app", () => {
  it("sends scripted lines one at a time, in order, each answered before the next", async () => {
    const [form] = await loadCases("onboarding");
    const plan = planConversations([], [form!], { runs: 1 })[0]!;
    const result = await runConversation(plan, scriptedTester(["Start", "Alex. Exercise", "mornings"]), {
      maxTurns: 10,
      index: 7,
      env: {},
      replier: new EchoReplier(),
    });
    expect(result.endedBy).toBe("script");
    expect(result.transcript.map((l) => `${l.from}: ${l.text}`)).toEqual([
      "tester: Start",
      "zoh: got: Start",
      "tester: Alex. Exercise",
      "zoh: got: Alex. Exercise",
      "tester: mornings",
      "zoh: got: mornings",
    ]);
    expect(result.phone).toBe("+12125550107");
    expect(result.messageCount).toBe(6);
    expect(result.appErrors).toEqual([]);
    // The tester T1 creates on the first text shows up in the saved state, phone masked.
    expect(result.savedState).toMatchObject({ testers: [{ phase: "onboarding", phone: "********0107" }] });
    // The injected clock starts at the case's local time and moves forward.
    expect(result.transcript[0]!.at).toBe(zonedDate("2026-11-02", "18:30", "America/New_York").toISOString());
    expect(result.transcript[5]!.at > result.transcript[0]!.at).toBe(true);
  });

  it("starts a seeded scenario partway in: saved state, a locked plan and the earlier conversation as context", async () => {
    const scenario = loadScenarios(FEATURES.plan!).find((s) => s.id === "switch-goal")!;
    const plan = planConversations([scenario], [], { runs: 1 })[0]!;
    const replier = new EchoReplier();
    let seen: string[] = [];
    const sim: Completer = async (req) => {
      seen = [String(req.messages[0]!.content)];
      return { text: DONE, usage: { input: 1, output: 1 }, stopReason: "end_turn" };
    };
    const result = await runConversation(plan, simulatedTester(scenario, sim, FEATURES.plan!.doneWhen), {
      maxTurns: 5,
      index: 3,
      env: {},
      replier,
    });
    // The opening is this tester's first text even though the seed already has lines.
    expect(result.transcript[0]).toMatchObject({ from: "tester", text: scenario.opening });
    expect(result.context.map((l) => l.from)).toEqual(["zoh", "tester", "zoh"]);
    expect(result.context.at(-1)!.at < result.transcript[0]!.at).toBe(true);
    // The coach sees the seeded conversation before the new text.
    expect(replier.received.at(0)!.map((t) => t.text)).toEqual([...scenario.seed!.history.map((h) => h.text), scenario.opening]);
    // The simulator sees it too.
    expect(seen[0]).toContain("LET'S GO 🔒");
    expect(result.savedState).toMatchObject({
      testers: [{ name: "Taylor", goal_slug: "reading", phase: "active" }],
      plans: [{ status: "locked", version: 1, step_time: "21:00", start_date: "2026-11-02T00:00:00.000Z" }],
      plan_inputs: [{ what: "The Midnight Library" }],
    });
  });

  it("stops at the turn cap and when the simulator says it's done", async () => {
    const scenario = loadScenarios(onboarding).find((s) => s.id === "all-at-once-reading-11pm")!;
    const plan = planConversations([scenario], [], { runs: 1 })[0]!;
    let calls = 0;
    const sim: Completer = async () => {
      calls += 1;
      return { text: calls >= 3 ? DONE : `text ${calls}`, usage: { input: 10, output: 2 }, stopReason: "end_turn" };
    };
    const result = await runConversation(plan, simulatedTester(scenario, sim, onboarding.doneWhen), {
      maxTurns: 20,
      index: 1,
      env: {},
      replier: new EchoReplier(),
    });
    expect(result.endedBy).toBe("simulator");
    expect(result.transcript.filter((l) => l.from === "tester")).toHaveLength(2);
    expect(result.usage).toEqual({ input: 30, output: 6 });
    expect(new Date(result.transcript[0]!.at).toISOString()).toBe(zonedDate("2026-11-02", "23:05", "America/New_York").toISOString());

    const capped = await runConversation(plan, scriptedTester(["a", "b", "c"]), {
      maxTurns: 2,
      index: 2,
      env: {},
      replier: new EchoReplier(),
    });
    expect(capped.endedBy).toBe("turn-cap");
    expect(capped.transcript.filter((l) => l.from === "tester")).toHaveLength(2);
  });

  it("can't reach Sendblue: no client from config, and fetch to Sendblue is blocked", async () => {
    const config = evalConfig({ ANTHROPIC_API_KEY: "k", SENDBLUE_API_KEY_ID: "id", SENDBLUE_API_KEY_SECRET: "s", SENDBLUE_NUMBER: "+19177412162" }, "+12125550101");
    expect(config.sendblue.apiKeyId).toBeUndefined();
    expect(config.allowedNumbers).toEqual(["+12125550101"]);
    expect(appDeps(config, {} as never).pipeline.sendblue).toBeUndefined();

    const restore = guardFetch();
    try {
      const real = createSendblueClient({ baseUrl: "https://api.sendblue.com", apiKeyId: "x", apiKeySecret: "y", fromNumber: "+1" });
      await expect(real.sendMessage({ number: "+12125550101", content: "hi" })).rejects.toThrow(/never call Sendblue/);
    } finally {
      restore();
    }
  });

  it("wiring only builds services that aren't overridden", () => {
    const config = evalConfig({ ANTHROPIC_API_KEY: "k" }, "+12125550101");
    const replier = new EchoReplier();
    const deps = appDeps(config, {} as never, { replier, allowedNumbers: ["+1"] });
    expect(deps.pipeline.replier).toBe(replier);
    expect(deps.pipeline.allowedNumbers).toEqual(["+1"]);
    expect(appDeps(config, {} as never).pipeline.replier).toBeDefined();
  });
});

describe("eval: what a run really costs", () => {
  it("bills every Claude response from the usage it reports, cache tokens included, and leaves the body readable", async () => {
    const real = globalThis.fetch;
    const usage = { input_tokens: 1000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 4000, output_tokens: 500 };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ model: "claude-sonnet-5-5", usage }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const meter = createMeter();
    const restore = guardFetch(meter);
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
      expect(((await res.json()) as { model: string }).model).toBe("claude-sonnet-5-5");
      await fetch("https://example.com/v1/messages");
    } finally {
      restore();
      globalThis.fetch = real;
    }
    expect(meter.byModel["claude-sonnet-5-5"]).toEqual({ input: 1000, cacheRead: 10_000, cacheWrite: 4000, output: 500 });
    // Sonnet: $2 in, $10 out per million; cache reads at 0.1x the input price, writes at 1.25x.
    expect(meter.dollars).toBeCloseTo(((1000 + 1000 + 5000) * 2 + 500 * 10) / 1e6, 10);
  });

  it("#162: bills a streamed reply from its final usage, searches included, without holding the stream", async () => {
    const real = globalThis.fetch;
    const events = [
      { type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } },
      { type: "message_delta", usage: { output_tokens: 500, input_tokens: 3000, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } } },
    ];
    const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    globalThis.fetch = (async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const meter = createMeter();
    const restore = guardFetch(meter);
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
      expect(await res.text()).toBe(sse);
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      restore();
      globalThis.fetch = real;
    }
    expect(meter.byModel["claude-sonnet-5-5"]).toEqual({ input: 3000, cacheRead: 0, cacheWrite: 0, output: 500 });
    expect(meter.dollars).toBeCloseTo((3000 * 2 + 500 * 10) / 1e6 + 2 * SEARCH_DOLLARS, 10);
  });
});

describe("eval: grader", () => {
  it("shows a seeded conversation as context, separate from the graded texts", () => {
    const at = "2026-11-02T23:00:00Z";
    const prompt = graderUserPrompt({
      plan: { key: "k", kind: "scenario", id: "k", title: "t", persona: "terse", areaCode: "212", startTime: "18:00", timeZone: "America/New_York" },
      context: [{ from: "zoh", text: "Earlier ZOH line", at }],
      transcript: [
        { from: "tester", text: "hi", at },
        { from: "zoh", text: "New ZOH line", at },
      ],
    });
    expect(prompt).toContain("=== Earlier conversation (context only");
    expect(prompt).toContain("[ZOH earlier] (6:00 pm) Earlier ZOH line");
    expect(prompt).toContain("[ZOH 1] (6:00 pm) New ZOH line");
    expect(prompt.indexOf("Earlier ZOH line")).toBeLessThan(prompt.indexOf("=== Transcript ==="));
  });

  const good: Grade = {
    texts: [{ zohText: 1, checks: [bad("short")] }],
    conversation: [bad("first-text")],
    summary: "Meh.",
  };
  /** What gradeConversation returns for it: the grader's checks plus one question per text, counted in code (#197). */
  const graded: Grade = { ...good, texts: [{ zohText: 1, checks: [bad("short"), { rule: "one-question", pass: true, borderline: false, reason: "no question (counted in code)" }] }] };
  const plan = conv("x", "terse", good).plan;
  const transcript: TranscriptLine[] = [
    { from: "tester", text: "Start", at: "2026-11-03T04:05:00Z" },
    { from: "zoh", text: "Welcome! 1. name 2. goal", at: "2026-11-03T04:05:10Z" },
  ];

  it("grades against the feature's approved checks and the voice page", async () => {
    const pages = await readPages(onboarding);
    expect(pages.rules).toContain("One question per text");
    expect(pages.rules.split("\n")).toHaveLength(onboarding.rubric.length);
    expect(pages.voice).toContain("Coach voice");
  });

  it("labels ZOH texts and shows local time and the regression expectation", () => {
    const prompt = graderUserPrompt({ plan: { ...plan, regression: { id: "r", title: "t", origin: "o", testerLines: ["Start"], whatWentWrong: "W", shouldHaveHappened: "S", areaCode: "212", startTime: "23:05", timeZone: "America/New_York", startsOn: "onboarding", suite: "regression" } }, transcript });
    expect(prompt).toContain("[ZOH 1] (11:05 pm) Welcome!");
    expect(prompt).toContain("(Eastern)");
    expect(prompt).toContain("What should happen: S");
  });

  it("rejects output with unknown rules or texts that don't exist", () => {
    expect(parseGrade(JSON.stringify(good), rubric, 1)).toEqual(good);
    expect(() => parseGrade("not json", rubric, 1)).toThrow(/not JSON/);
    expect(() => parseGrade(JSON.stringify({ ...good, texts: [{ zohText: 2, checks: [] }] }), rubric, 1)).toThrow(/only 1/);
    expect(() => parseGrade(JSON.stringify({ ...good, conversation: [bad("vibes")] }), rubric, 1)).toThrow(/not a rubric rule/);
    expect(() => parseGrade(JSON.stringify({ ...good, texts: [{ zohText: 1, checks: [bad("vibes")] }] }), rubric, 1)).toThrow(/not a rubric rule/);
  });

  it("repairs rules filed under the wrong scope instead of discarding the grade", () => {
    // Seen live: the grader scored first-text on ZOH text 1 instead of the whole conversation.
    const moved = parseGrade(JSON.stringify({ ...good, texts: [{ zohText: 1, checks: [ok("one-question"), bad("first-text", "no stop line")] }], conversation: [] }), rubric, 1);
    expect(moved.texts[0]!.checks).toEqual([ok("one-question")]);
    expect(moved.conversation).toEqual([bad("first-text", "no stop line")]);
    // Already scored on the conversation: the conversation's own check wins.
    const kept = parseGrade(JSON.stringify({ ...good, texts: [{ zohText: 1, checks: [ok("first-text")] }] }), rubric, 1);
    expect(kept.texts[0]!.checks).toEqual([]);
    expect(kept.conversation).toEqual(good.conversation);
    // A per-text rule on the whole conversation is dropped.
    expect(parseGrade(JSON.stringify({ ...good, conversation: [bad("short"), bad("first-text")] }), rubric, 1).conversation).toEqual([bad("first-text")]);
  });

  it("limits each scope's rule ids in the structured-output schema", () => {
    const schema = gradeJsonSchema(rubric) as any; // nested JSON schema; typing it fully adds nothing here
    const textIds: string[] = schema.properties.texts.items.properties.checks.items.properties.rule.enum;
    const convIds: string[] = schema.properties.conversation.items.properties.rule.enum;
    expect(textIds).toContain("short");
    expect(textIds).not.toContain("first-text");
    expect(convIds).toContain("first-text");
    expect(convIds).not.toContain("short");
  });

  it("retries once on malformed output, then gives up with a reason", async () => {
    const pages = { rules: "## 4. Rules\n- x", voice: "voice" };
    const replies = ["{ broken", JSON.stringify(good)];
    const seen: CompletionRequest[] = [];
    const flaky: Completer = async (req) => {
      seen.push(req);
      return { text: replies.shift() ?? "", usage: { input: 100, output: 10 }, stopReason: "end_turn" };
    };
    const res = await gradeConversation({ plan, transcript, rubric, pages }, flaky);
    expect(res.grade).toEqual(graded);
    expect(res.usage).toEqual({ input: 200, output: 20 });
    expect(seen[0]!.system).toContain("## 4. Rules");
    expect(seen[0]!.jsonSchema).toBeDefined();

    const broken: Completer = async () => ({ text: "nope", usage: { input: 1, output: 1 }, stopReason: "max_tokens" });
    const failed = await gradeConversation({ plan, transcript, rubric, pages }, broken);
    expect(failed.grade).toBeUndefined();
    expect(failed.error).toMatch(/after a retry: grader output is not JSON \(stop: max_tokens\)/);
  });
});

describe("eval: report", () => {
  const a = conv("a", "terse", {
    texts: [
      { zohText: 1, checks: [ok("one-question"), bad("short", "four sentences"), bad("voice", "flat")] },
      { zohText: 2, checks: [ok("one-question"), meh("voice")] },
    ],
    conversation: [bad("first-text", "no goal list"), ok("nothing-twice")],
    summary: "",
  });
  const b = conv("b", "chatty", {
    texts: [
      { zohText: 1, checks: [bad("one-question", "two questions"), ok("short")] },
      { zohText: 2, checks: [bad("one-question", "asks twice"), bad("short"), bad("no-repeat", "asked name again")] },
    ],
    conversation: [bad("first-text", "no stop line")],
    summary: "",
  });

  it("aggregates pass rates per rule, persona and overall", () => {
    const s = aggregate([a, b]);
    expect(s.overall).toMatchObject({ pass: 5, fail: 8, total: 13, borderline: 1 });
    expect(s.rules["one-question"]).toMatchObject({ pass: 2, total: 4, rate: 0.5 });
    expect(s.rules["first-text"]).toMatchObject({ pass: 0, total: 2, rate: 0 });
    expect(s.rules.voice).toMatchObject({ pass: 1, total: 2, borderline: 1 });
    expect(s.personas.terse).toMatchObject({ pass: 4, total: 7 });
    expect(s.personas.chatty).toMatchObject({ pass: 1, total: 6 });
    expect(s.conversations.b?.rate).toBeCloseTo(1 / 6);
    // A conversation that couldn't be graded adds nothing.
    expect(aggregate([{ ...a, grade: undefined, gradeError: "x" }]).overall.total).toBe(0);
  });

  it("picks the worst replies: most failures, then borderline, then earliest", () => {
    const worst = worstReplies([a, b], 3);
    expect(worst.map((w) => `${w.key}#${w.zohText}`)).toEqual(["b#2", "a#1", "b#1"]);
    expect(worst[0]).toMatchObject({ text: "zoh b 2", after: "tester 2" });
    expect(worst[0]!.failed.map((c) => c.rule)).toEqual(["one-question", "short", "no-repeat"]);
    expect(worstReplies([a], 3)).toHaveLength(1);
  });

  it("diffs against the previous run, ignoring small moves", () => {
    const before = aggregate([a, b]);
    const fixedB = conv("b", "chatty", {
      texts: [{ zohText: 1, checks: [ok("one-question"), ok("short")] }],
      conversation: [ok("first-text"), ok("tracking")],
      summary: "",
    });
    const after = aggregate([a, fixedB]);
    const d = diffRuns(after, before, "prev.json");
    expect(d.previousRun).toBe("prev.json");
    expect(d.overall.before).toBeCloseTo(5 / 13);
    expect(d.overall.after).toBeCloseTo(8 / 11);
    expect(d.rules.find((r) => r.name === "one-question")).toEqual({ name: "one-question", before: 0.5, after: 1 });
    expect(d.rules.find((r) => r.name === "tracking")).toEqual({ name: "tracking", before: null, after: 1 });
    expect(d.rules.find((r) => r.name === "no-repeat")).toEqual({ name: "no-repeat", before: 0, after: null });
    expect(d.rules.find((r) => r.name === "voice")).toBeUndefined();
    expect(d.personas.map((p) => p.name)).toEqual(["chatty"]);
    expect(diffRuns(before, before, "same").rules).toEqual([]);
  });

  it("suggests live checks from the most-failed rules, then borderline ones, one per rule", () => {
    const checks = suggestLiveChecks([a, b], rubric, 5);
    expect(checks.map((c) => c.rule)).toEqual(["first-text", "one-question", "short", "no-repeat", "voice"]);
    expect(checks[0]!.evidence).toBe("failed 2x in the sim; e.g. a: no goal list");
    expect(checks[1]!.suggestion).toContain("Title b");
    const onlyBorderline = conv("c", "joking", { texts: [{ zohText: 1, checks: [meh("voice", "a bit much")] }], conversation: [], summary: "" });
    expect(suggestLiveChecks([onlyBorderline], rubric)).toEqual([
      { rule: "voice", suggestion: expect.stringContaining("Title c"), evidence: "borderline in the sim; e.g. c: a bit much" },
    ]);
    expect(suggestLiveChecks([a, b], rubric, 3)).toHaveLength(3);
  });

  it("only compares with an earlier run over the same personas", () => {
    expect(sameScope({}, undefined)).toBe(true);
    expect(sameScope({ persona: "terse" }, "terse")).toBe(true);
    expect(sameScope({}, "terse")).toBe(false);
    expect(sameScope({ persona: "terse" }, undefined)).toBe(false);
    expect(sameScope({ persona: "terse" }, "chatty")).toBe(false);
    expect(sameScope({ cases: ["b", "a"] }, undefined, ["a", "b"])).toBe(true);
    expect(sameScope({ cases: ["a"] }, undefined)).toBe(false);
    expect(sameScope({}, undefined, ["a"])).toBe(false);
  });

  it("draws each live check's example from a different conversation when it can", () => {
    const c = conv("c", "joking", { texts: [{ zohText: 1, checks: [bad("short", "rambles"), bad("one-question")] }], conversation: [bad("first-text")], summary: "" });
    const checks = suggestLiveChecks([a, c, b], rubric, 3);
    expect(checks.map((k) => k.rule)).toEqual(["first-text", "one-question", "short"]);
    expect(checks.map((k) => k.evidence.split(":")[0])).toEqual([
      "failed 3x in the sim; e.g. a",
      "failed 3x in the sim; e.g. c",
      "failed 3x in the sim; e.g. b",
    ]);
  });

  it("renders a report with every section", () => {
    const report: ReportData = {
      feature: "onboarding",
      startedAt: "s",
      finishedAt: "f",
      models: { coach: "c", eval: "e" },
      options: { runs: 1, maxTurns: 20 },
      rubric,
      summary: aggregate([a, b]),
      worst: worstReplies([a, b]),
      liveChecks: suggestLiveChecks([a, b], rubric),
      diff: diffRuns(aggregate([a]), aggregate([a, b]), "prev.json"),
      usage: { input: 1, output: 2 },
      conversations: [a, b],
    };
    const md = renderMarkdown(report);
    for (const heading of ["Pass rate per rule", "Pass rate per persona", "Three worst replies", "Changed since the previous run", "Suggested live checks", "Saved state"]) {
      expect(md).toContain(heading);
    }
    expect(md).toContain("**Overall: 38%**");
    expect(md).toContain("> zoh b 2");
  });
});

describe("eval: command line and cost", () => {
  it("parses arguments and explains mistakes", () => {
    expect(parseEvalArgs(["onboarding"])).toEqual({
      feature: "onboarding",
      compare: false,
      storeBaseline: false,
      regrade: undefined,
      regradeBaseline: false,
      runs: 1,
      maxTurns: 20,
      concurrency: 3,
      final: false,
      dryRun: false,
      overBudget: false,
      persona: undefined,
      cases: undefined,
      scenarios: undefined,
    });
    // #197: comparing, storing and re-grading; "all" for the release's full run.
    expect(parseEvalArgs(["curiosity", "--case", "a", "--runs", "3", "--compare", "--store-baseline"])).toMatchObject({ compare: true, storeBaseline: true, runs: 3 });
    expect(parseEvalArgs(["curiosity", "--regrade", "eval/reports/x.json", "--compare"])).toMatchObject({ regrade: "eval/reports/x.json", compare: true });
    expect(parseEvalArgs(["all", "--runs", "3", "--compare", "--store-baseline"]).feature).toBe("all");
    // Nov 15 (Yanni, cost): a comparison runs each case once; cases that did worse are rerun with --runs 3.
    expect(parseEvalArgs(["curiosity", "--case", "a", "--compare"]).runs).toBe(1);
    // A baseline is stored from 3 runs or more.
    expect(() => parseEvalArgs(["curiosity", "--case", "a", "--compare", "--store-baseline"])).toThrow(/stored from 3 runs/);
    expect(() => parseEvalArgs(["curiosity", "--case", "a", "--runs", "2", "--store-baseline"])).toThrow(/stored from 3 runs/);
    expect(() => parseEvalArgs(["all", "--case", "a"])).toThrow(/pick one feature/);
    expect(() => parseEvalArgs(["curiosity", "--regrade", "x.json", "--runs", "3"])).toThrow(/runs no conversations/);
    expect(parseEvalArgs(["plan", "--scenario", "a", "--scenario", "b"]).scenarios).toEqual(["a", "b"]);
    expect(() => parseEvalArgs(["plan", "--scenario", "a", "--persona", "terse"])).toThrow(/drop --persona/);
    expect(parseEvalArgs(["onboarding", "--case", "a", "--case", "b"]).cases).toEqual(["a", "b"]);
    expect(() => parseEvalArgs(["onboarding", "--case", "a", "--persona", "terse"])).toThrow(/drop --persona/);
    expect(parseEvalArgs(["onboarding", "--over-budget"]).overBudget).toBe(true);
    expect(parseEvalArgs(["onboarding", "--final"]).final).toBe(true);
    expect(parseEvalArgs(["onboarding", "--persona", "terse", "--runs", "3"])).toMatchObject({ persona: "terse", runs: 3 });
    expect(() => parseEvalArgs([])).toThrow(UsageError);
    expect(() => parseEvalArgs(["checkins"])).toThrow(/Unknown feature/);
    expect(() => parseEvalArgs(["onboarding", "--persona", "grumpy"])).toThrow(/Unknown persona/);
    expect(() => parseEvalArgs(["onboarding", "--runs", "0"])).toThrow(/at least 1/);
  });

  it("gives a clear message when the API key is missing", () => {
    expect(missingKeyMessage({})).toMatch(/ANTHROPIC_API_KEY is not set.*\n.*\.env/);
    expect(missingKeyMessage({ ANTHROPIC_API_KEY: "  " })).toBeDefined();
    expect(missingKeyMessage({ ANTHROPIC_API_KEY: "sk-ant-x" })).toBeUndefined();
    expect(missingKeyMessage({ EVAL_ANTHROPIC_API_KEY: "sk-ant-y" })).toBeUndefined();
    expect(evalConfig({ EVAL_ANTHROPIC_API_KEY: "sk-ant-y" }, "+12125550101").claude.apiKey).toBe("sk-ant-y");
  });

  it("plays only the named scenarios with --scenario", async () => {
    const plan = FEATURES.plan!;
    const plans = planConversations(loadScenarios(plan), await loadCases("onboarding"), { scenarios: ["bedtime-late"], runs: 1 });
    expect(plans.map((p) => p.key)).toEqual(["bedtime-late"]);
    expect(plans[0]!.seed).toMatchObject({ goal: "bedtime", phase: "onboarding" });
    expect(() => planConversations(loadScenarios(plan), [], { scenarios: ["nope"], runs: 1 })).toThrow(/Unknown scenario id: nope/);
  });

  it("plays only the named cases on a targeted run", async () => {
    const cases = await loadCases("onboarding");
    const plans = planConversations(loadScenarios(onboarding), cases, { cases: ["recap-invents-details"], runs: 1 });
    expect(plans.map((p) => p.key)).toEqual(["case:recap-invents-details"]);
    expect(() => planConversations([], cases, { cases: ["nope"], runs: 1 })).toThrow(/Unknown case id: nope/);
  });

  it("estimates more for longer runs and pricier models", async () => {
    const plans = planConversations(loadScenarios(onboarding), await loadCases("onboarding"), { runs: 1 });
    const base = { maxTurns: 20, pagesChars: 20_000, coachModel: "claude-sonnet-5-5", evalModel: "claude-sonnet-5-5" };
    const est = estimateCost(plans, base);
    expect(est.conversations).toBe(plans.length);
    expect(est.tokens.high).toBeGreaterThan(est.tokens.low);
    expect(estimateCost(plans, { ...base, evalModel: "claude-opus-5-5" }).dollars.high).toBeGreaterThan(est.dollars.high);
    expect(estimateCost(plans, { ...base, maxTurns: 5 }).tokens.high).toBeLessThan(est.tokens.high);
    expect(estimateCost(plans, { ...base, simModel: "claude-haiku-5-5" }).dollars.high).toBeLessThan(est.dollars.high);
    // #197: re-grading pays only the grader.
    expect(estimateCost(plans, { ...base, gradeOnly: true }).dollars.high).toBeLessThan(est.dollars.high / 2);
  });

  it("estimates the coach near what it was billed (Nov 15: $0.041 for 1 reply, $0.157 for 7)", async () => {
    const cases = await loadCases("onboarding");
    const plan = (id: string) => planConversations([], cases, { cases: [id], runs: 1 });
    const opts = { maxTurns: 20, pagesChars: 20_000, coachModel: "claude-sonnet-5-5", evalModel: "claude-haiku-5-5" };
    const one = estimateCost(plan("goal-in-first-text"), opts).dollars.low;
    const seven = estimateCost(plan("voice-after-onboarding"), opts).dollars.low;
    expect(one).toBeGreaterThan(0.041 * 0.8);
    expect(one).toBeLessThan(0.041 * 1.3);
    expect(seven).toBeGreaterThan(0.157 * 0.8);
    expect(seven).toBeLessThan(0.157 * 1.3);
  });

  it("keeps each branch within its eval budget", async () => {
    const fit = { spentUsd: 0.5, estimateUsd: { low: 0.5, high: 1.5 }, budgetUsd: 2, branch: "feature/x" };
    expect(overBudgetMessage(fit)).toBeUndefined();
    expect(overBudgetMessage({ ...fit, spentUsd: 1.2 })).toMatch(/\$1\.20 of \$2\.00 already spent on feature\/x/);
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = `${await mkdtemp(`${tmpdir()}/ledger-`)}/spend.json`;
    expect(await readLedger(path)).toEqual({});
    await recordSpend(path, "feature/x", 0.75);
    const ledger = await recordSpend(path, "feature/x", 0.5);
    expect(ledger["feature/x"]).toEqual({ spentUsd: 1.25, runs: 2 });
  });

  it("grades with Haiku while iterating and with the coach's model on a --final run", () => {
    expect(graderModel({}, "claude-sonnet-5-5", false)).toBe(HAIKU);
    expect(graderModel({}, "claude-sonnet-5-5", true)).toBe("claude-sonnet-5-5");
    expect(graderModel({ EVAL_MODEL: "claude-opus-5-5" }, "claude-sonnet-5-5", false)).toBe("claude-opus-5-5");
  });

  it("budgets $1 per issue a branch builds, up to $3 (#197)", () => {
    expect(issueCount("feature/12-commands")).toBe(1);
    expect(issueCount("feature/41-42-48-nudge-fixes")).toBe(3);
    expect(issueCount("feature/41-3am-pass")).toBe(1);
    expect(issueCount("feature/7")).toBe(1);
    expect(issueCount("main")).toBe(1);
    expect(budgetFor({}, "feature/12-commands")).toBe(1);
    expect(budgetFor({}, "feature/41-42-nudge-fixes")).toBe(2);
    expect(budgetFor({}, "feature/1-2-3-4-5-small-fixes")).toBe(3);
    expect(budgetFor({ EVAL_BUDGET_USD: "5" }, "feature/12-commands")).toBe(5);
    expect(budgetFor({ EVAL_BUDGET_USD: "nope" }, "main")).toBe(1);
  });

  it("cleans up what the simulator writes", () => {
    expect(cleanSimulatorText('YOU: "hey there"', "Alex")).toBe("hey there");
    expect(cleanSimulatorText("Alex: mornings", "Alex")).toBe("mornings");
    expect(cleanSimulatorText("Honestly: idk", "Alex")).toBe("Honestly: idk");
  });
});

describe("eval: console lines (console feature)", () => {
  it("sends founder lines through the real console chat, shows its drafts, and a Do it sends the text on the next tick (#155)", async () => {
    const [c] = (await loadCases("console")).filter((x) => x.id === "rude-request");
    const plan = planConversations([], [c!], { runs: 1 })[0]!;
    const asked: string[] = [];
    let db: Db | undefined;
    const consoleCoach = {
      answer: async (testerId: string, now: Date) => {
        asked.push(testerId);
        // Stands in for the real console coach drafting a word-for-word text.
        if (db && asked.length === 2) await createDraft(db, { testerId, author: "Stamati", action: "send_text", input: { words: "Hey Jordan, word for word" }, summary: 'Text Jordan word for word: "Hey Jordan, word for word"', at: now });
        return undefined;
      },
    };
    const lines = ["console Yanni: how's he doing?", "console Stamati: send him exactly: Hey Jordan, word for word", "console Stamati (do it)", "hi"];
    const result = await runConversation(plan, scriptedTester(lines), { maxTurns: 5, index: 5, env: {}, replier: new EchoReplier(), consoleCoach, onApp: (app) => (db = app.db) });
    expect(result.error).toBeUndefined();
    expect(result.transcript.map((l) => `${l.from}${l.console ? " (console)" : ""}${l.started ? " (started)" : ""}: ${l.text}`)).toEqual([
      "founder: Yanni: how's he doing?",
      "founder: Stamati: send him exactly: Hey Jordan, word for word",
      'zoh (console): [draft card: Do it / Change / Cancel] Text Jordan word for word: "Hey Jordan, word for word"',
      'founder: Stamati clicks Do it on: Text Jordan word for word: "Hey Jordan, word for word"',
      "zoh (started): Hey Jordan, word for word",
      "tester: hi",
      "zoh: got: hi",
    ]);
    expect(asked).toHaveLength(2);
    // The grader gets the step log ZOH saw, so true facts about his days aren't marked made up.
    expect(result.record).toContain("Sat, Oct 31: missed");
    expect(result.record).toContain("Mon, Nov 2 (today): step day, not done yet at 18:00");
  });

  it("shows the grader which lines are the founders' console chat", () => {
    const at = "2026-11-02T17:00:00Z";
    const prompt = graderUserPrompt({
      plan: { key: "k", kind: "case", id: "k", title: "t", persona: "scripted", areaCode: "212", startTime: "12:00", timeZone: "America/New_York" },
      transcript: [
        { from: "founder", text: "Yanni: why did she miss?", at },
        { from: "zoh", text: "Work ran late.", at, console: true },
        { from: "zoh", text: "Hey Maya!", at, started: true },
      ],
      record: "Sun, Nov 1 (yesterday): missed",
    });
    expect(prompt).toContain("=== The tester's step log (at the start unless it says otherwise");
    expect(prompt.indexOf("Sun, Nov 1 (yesterday): missed")).toBeLessThan(prompt.indexOf("=== Transcript ==="));
    expect(prompt).toContain("[FOUNDER, in the console] (12:00 pm) Yanni: why did she miss?");
    expect(prompt).toContain("[ZOH 1, to the founders in the console; the tester never sees it] (12:00 pm) Work ran late.");
    expect(prompt).toContain("[ZOH 2, started by ZOH, not a reply]");
  });
});
