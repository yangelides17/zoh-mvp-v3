import type Anthropic from "@anthropic-ai/sdk";
import { Writable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeModel, type CallRecord, type ModelRequest, type ModelResponse } from "../src/claude/replier.js";
import { createCoach, MAX_ROUNDS, NO_MORE_TOOLS_NOTE, SHEET_LABEL } from "../src/coach/coach.js";
import { buildStateBlock, STATE_HEADER } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { messages as messageRows, plans, testers, type Tester } from "../src/db/schema.js";
import { zonedTime } from "../src/time.js";
import { DEV, FakeClaudeModel, ME, WESTERN, inboundEvent, makeApp, makeDb, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";

/**
 * #309: app notes as system messages, and each reply only ever adds to what it sent. Every shape a reply can take is
 * checked the same two ways: notes sit where the API accepts them, and each request is the one before it plus more.
 */

const TZ = "America/New_York";
const MON = "2026-11-02";
const at = (hhmm: string) => zonedTime(MON, hhmm, TZ);

let t: TestApp;
let model: FakeClaudeModel;

beforeEach(async () => {
  const { db } = await makeDb();
  model = new FakeClaudeModel();
  t = await makeApp({ replier: createCoach({ db, model }) });
});
afterEach(async () => {
  await t.close();
});

/** An active tester with a locked plan: a reading step at 7 pm every day from Monday. */
async function active(): Promise<Tester> {
  const [tester] = await t.db
    .insert(testers)
    .values({ phone: ME, name: "Sam", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "assumed_eastern", consentAt: at("08:00"), contextStartedAt: at("08:00") })
    .returning();
  await t.db.insert(plans).values({
    testerId: tester!.id,
    goalSlug: "reading",
    status: "locked",
    version: 1,
    step: "10 pages of Dune",
    place: "the couch",
    stepTime: "19:00",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    proof: "photo",
    reason: "Ten pages a night builds the habit.",
    minutes: 20,
    startDate: MON,
    commitment: "I'm in",
    lockedAt: at("08:30"),
  });
  return tester!;
}

const coach = (o: { appNotes?: boolean } = {}) => createCoach({ db: t.db, model, ...o });
const reply = (tester: Tester, text: string, extra: object = {}, c = coach()) =>
  c.reply({ tester, turns: [{ role: "user", text }], now: at("10:00"), ...extra });

async function text(from: string, content: string) {
  const res = await postWebhook(t, inboundEvent({ content, from_number: from, number: from }));
  expect(res.statusCode).toBe(200);
  await t.queue.idle();
}

/** The API's placement rule: a system message follows a user turn, and is last or followed by an assistant turn. */
function expectValidPlacement(req: ModelRequest): void {
  req.messages.forEach((m, i) => {
    if (m.role !== "system") return;
    expect(req.messages[i - 1]?.role).toBe("user");
    if (i < req.messages.length - 1) expect(req.messages[i + 1]!.role).toBe("assistant");
  });
}

/** Each message as its role and blocks, so a continuation that adds to the last assistant turn reads as adding. */
const flat = (msgs: readonly Anthropic.MessageParam[]): { role: string; block: unknown }[] =>
  msgs.flatMap((m): { role: string; block: unknown }[] =>
    typeof m.content === "string" ? [{ role: m.role, block: { type: "text", text: m.content } }] : m.content.map((block) => ({ role: m.role, block })),
  );

/** #309: within one reply, each request is the one before it plus more: same instructions and tools, nothing moved. */
function expectAppendOnly(requests: readonly ModelRequest[]): void {
  for (const req of requests) {
    expectValidPlacement(req);
    expect(JSON.stringify(req.messages)).not.toContain("cache_control");
    expect(req.cacheLast).toBe(true);
  }
  for (let i = 1; i < requests.length; i++) {
    const [before, after] = [requests[i - 1]!, requests[i]!];
    expect(after.system).toEqual(before.system);
    expect(after.tools).toEqual(before.tools);
    const sent = flat(before.messages);
    expect(flat(after.messages).slice(0, sent.length)).toEqual(sent);
  }
}

describe("every shape a reply takes is valid and append-only", () => {
  it("a plain reply: their text, then one app note holding the sheet", async () => {
    const tester = await active();
    model.script("See you at 7.");
    await reply(tester, "in for tonight");
    expectAppendOnly(model.requests);
    const [req] = model.requests;
    expect(req!.messages.at(-1)).toEqual({ role: "system", content: [{ type: "text", text: model.stateOf(0) }] });
    expect(model.stateOf(0)).toMatch(new RegExp(`^\\${STATE_HEADER.slice(0, 6)}`));
  });

  it("tool rounds: a tool that changes the sheet brings a fresh one; their yes reads as settled", async () => {
    const tester = await active();
    model.script({ tools: [{ name: "mark_agreed", input: {} }] }, "Locked in for 7.");
    await reply(tester, "yes I'm in");
    expectAppendOnly(model.requests);
    expect(model.stateOf(0)).not.toContain("They said yes to it today");
    expect(model.notesOf(1)).toHaveLength(2);
    expect(model.stateOf(1)).toContain("They said yes to it today");
    expect(model.stateOf(1)).toContain(": settled.");
  });

  it("a tool that changes nothing on the sheet brings no new one", async () => {
    const tester = await active();
    // Refused (no such goal): nothing changes, so the next round has no new note at all.
    model.script({ tools: [{ name: "switch_goal", input: { slug: "no-such-goal", reason: "x" } }] }, "Which one did you mean?");
    await reply(tester, "switch me");
    expectAppendOnly(model.requests);
    expect(model.notesOf(1)).toHaveLength(1);
  });

  it("a paused search goes on as the same request with what it wrote so far, then the next round adds to it", async () => {
    const tester = await active();
    model.script(
      { web: [{ search: "q1", results: ["https://a.com/1"] }], pause: true },
      { web: [{ search: "q2", results: ["https://b.com/2"] }], tools: [{ name: "mark_agreed", input: {} }] },
      "Both: https://a.com/1 and https://b.com/2",
    );
    await reply(tester, "find me something on speed reading, and yes I'm in");
    expect(model.requests).toHaveLength(3);
    expectAppendOnly(model.requests);
    expect(model.requests[1]!.messages.at(-1)!.role).toBe("assistant");
  });

  it(`the forced last round: told once there are no more tool calls, in an app note`, async () => {
    const tester = await active();
    const save = { tools: [{ name: "save_name", input: { name: "Sam" } }] };
    model.script(...Array.from({ length: MAX_ROUNDS - 1 }, () => save), "Done.");
    await reply(tester, "call me Sam");
    expect(model.requests).toHaveLength(MAX_ROUNDS);
    expectAppendOnly(model.requests);
    expect(model.requests.at(-1)!.toolChoice).toBe("none");
    expect(model.notesOf(-1).at(-1)).toContain(NO_MORE_TOOLS_NOTE);
    expect(model.notesOf(-1).filter((n) => n.includes(NO_MORE_TOOLS_NOTE))).toHaveLength(1);
  });

  it("text written with a tool call is marked unsent in an app note, not among the tool results", async () => {
    const tester = await active();
    model.script({ text: "Saving that now!", tools: [{ name: "mark_agreed", input: {} }] }, "Locked in for 7.");
    await reply(tester, "yes I'm in");
    expectAppendOnly(model.requests);
    const results = model.requests[1]!.messages.findLast((m) => m.role === "user")!;
    expect(JSON.stringify(results)).not.toContain("Nothing has gone out yet");
    expect(model.notesOf(1).at(-1)).toContain("Nothing has gone out yet");
  });

  it("a text ZOH starts: the moment note stays in place of a tester text, the sheet follows it, a saved step brings a fresh one", async () => {
    const tester = await active();
    model.script({ tools: [{ name: "set_today_step", input: { step: "12 pages of Dune", minutes: 20 } }] }, "Twelve pages tonight?");
    await coach().startText!({ tester, turns: [], now: at("09:00"), moment: "kickoff" });
    expectAppendOnly(model.requests);
    const first = model.requests[0]!;
    expect(JSON.stringify(first.messages.findLast((m) => m.role === "user"))).toContain("Write the kickoff text now");
    expect(first.messages.at(-1)!.role).toBe("system");
    expect(model.stateOf(0)).toContain("NUDGE MOMENT: kickoff");
  });

  it("a replaced draft: what it did and wrote goes in the opening app note, not in their text", async () => {
    const tester = await active();
    model.script("Got both. See you at 7.");
    await reply(tester, "wait also", { dropped: { actions: ["mark_agreed (ok)"], text: "See you at 7!" } });
    expectAppendOnly(model.requests);
    const [req] = model.requests;
    expect(JSON.stringify(req!.messages[0])).not.toContain("They sent more");
    expect(model.notesOf(0)[0]).toContain("They sent more before your reply went out");
    expect(model.notesOf(0)[0]).toContain(model.stateOf(0));
  });

  it("onboarding finishing partway through a reply: the reply goes on with the fresh sheet, instructions unchanged", async () => {
    await onTextOnboarding(t.db, ME, WESTERN, DEV);
    model.script(
      "intro",
      { tools: [{ name: "save_name", input: { name: "Alex" } }, { name: "choose_goal", input: { slug: "exercise" } }] },
      "Let's go, Alex. Have you lifted before?",
      { tools: [{ name: "save_plan_inputs", input: { what: "dumbbells, used to lift in college" } }] },
      "When are you free?",
    );
    await text(ME, "Start");
    await text(ME, "Alex. Exercise, wanna get back to the gym");
    await text(ME, "dumbbells, used to lift in college");
    model.script({ tools: [{ name: "save_plan_inputs", input: { when: "mornings 7:30", how_long: "20 min" } }] }, "Where will you work out?");
    await text(ME, "mornings 7:30, 20 min");
    // Get fitter needs where: this one finishes onboarding partway through the reply.
    const from = model.requests.length;
    model.script({ tools: [{ name: "save_plan_inputs", input: { where: "home, has dumbbells" } }] }, "Which exercises do you like doing with the dumbbells?");
    await text(ME, "at home, I've got dumbbells");
    const finishing = model.requests.slice(from);
    expect(finishing).toHaveLength(2);
    expectAppendOnly(finishing);
    expect(model.stateOf(-1)).toContain("ONBOARDING JUST FINISHED");
  });

  it("the call phase (#282): one app note, its own tools, no web tools", async () => {
    model.script("Hey! I'm ZOH.");
    await text(ME, "hi");
    const [tester] = await t.db.select().from(testers).where(eq(testers.phone, ME));
    expect(tester!.phase).toBe("call");
    expectAppendOnly(model.requests);
    expect(model.requests[0]!.tools.some((x) => x.name === "web_search")).toBe(false);
    expect(model.notesOf(0)).toHaveLength(1);
  });
});

describe("the sheet itself", () => {
  it("is the same with the switch on and off, for the same tester", async () => {
    const tester = await active();
    model.script("ok", "ok");
    await reply(tester, "hey");
    await reply(tester, "hey", {}, coach({ appNotes: false }));
    expect(model.stateOf(0)).toBe(model.stateOf(1));
    const state = await loadCoachState(t.db, tester, { now: at("10:00"), isFirstText: true, lastTesterText: "hey", lastZohText: "" });
    expect(model.stateOf(0)).toBe(buildStateBlock(state));
  });

  it("switch off: no app notes, the sheet at the end of the latest message every round (#200's placement)", async () => {
    const tester = await active();
    model.script({ text: "Saving!", tools: [{ name: "mark_agreed", input: {} }] }, "Locked in.");
    await reply(tester, "yes", {}, coach({ appNotes: false }));
    for (const req of model.requests) {
      expect(req.messages.some((m) => m.role === "system")).toBe(false);
      expect(req.cacheLast).toBeUndefined();
      const last = req.messages.at(-1)!.content as { type: string; text?: string }[];
      expect(last.at(-1)!.text!.startsWith(SHEET_LABEL)).toBe(true);
    }
    // The one-off notes ride in the tool results' turn, as before.
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).toContain("Nothing has gone out yet");
  });
});

describe("an app note the API turns down", () => {
  const refusal = (message: string) => Object.assign(new Error(message), { status: 400 });

  it("this call is made again the old way, the tester still gets a reply, and the call record says why", async () => {
    const tester = await active();
    const calls: CallRecord[] = [];
    model.script(refusal("messages.1: a system message must follow a user message"), "See you at 7.");
    const c = coach();
    expect(await reply(tester, "in", { onCall: (r: CallRecord) => calls.push(r) }, c)).toBe("See you at 7.");
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]!.messages.some((m) => m.role === "system")).toBe(false);
    expect(calls[0]).toMatchObject({ notesRefused: expect.stringContaining("system message") });
    // Only that reply: the next one sends app notes again.
    model.script("ok");
    await reply(tester, "hey", {}, c);
    expect(model.requests[2]!.messages.at(-1)!.role).toBe("system");
  });

  it("a model without system messages switches this coach to the old way until restart", async () => {
    const tester = await active();
    model.script(refusal("messages: role 'system' is not supported on this model"), "ok", "ok again");
    const c = coach();
    await reply(tester, "in", {}, c);
    await reply(tester, "hey", {}, c);
    expect(model.requests).toHaveLength(3);
    expect(model.requests[2]!.messages.some((m) => m.role === "system")).toBe(false);
  });

  it("any other error is not retried the old way", async () => {
    const tester = await active();
    model.script(Object.assign(new Error("overloaded"), { status: 529 }));
    await expect(reply(tester, "in")).rejects.toThrow("overloaded");
    expect(model.requests).toHaveLength(1);
  });
});

describe("the binding report", () => {
  /** A model whose replies come with what the API's binding report would say. */
  class Reporting extends FakeClaudeModel {
    override async create(req: ModelRequest): Promise<ModelResponse> {
      return { ...(await super.create(req)), mismatches: ["prefix_binding_mismatch at messages.2.content.0"] };
    }
  }

  it("is told on each call record and kept with their text", async () => {
    const reporting = new Reporting();
    const { db } = await makeDb();
    await t.close();
    t = await makeApp({ replier: createCoach({ db, model: reporting }) });
    reporting.script("Hey! I'm ZOH.");
    await text(ME, "hi");
    const [inbound] = await t.db.select().from(messageRows).where(eq(messageRows.direction, "inbound"));
    expect(inbound!.timings).toMatchObject({ binding_mismatches: 1 });
  });
});

describe("the binding report, as the API sends it (#309)", () => {
  /** The real model wrapper over a client that answers with this message. */
  const modelAnswering = (extra: Record<string, unknown>) =>
    createClaudeModel({
      apiKey: "k",
      model: "m",
      maxTokens: 100,
      client: {
        messages: {
          stream: () => ({
            on: () => undefined,
            finalMessage: async () => ({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, ...extra }),
          }),
        },
      } as unknown as Anthropic,
    });
  const ask = (m: ReturnType<typeof modelAnswering>) => m.create({ system: [], messages: [{ role: "user", content: "hi" }], tools: [] });

  it("names each mismatch it reports", async () => {
    const r = await ask(modelAnswering({ input_transformations: [{ type: "prefix_binding_mismatch", path: "messages.2" }, null] }));
    expect(r.mismatches).toEqual(["prefix_binding_mismatch at messages.2"]);
  });

  it("a report in a shape it doesn't expect is ignored, and the reply still comes back", async () => {
    const r = await ask(modelAnswering({ input_transformations: "unexpected" }));
    expect(r.mismatches).toBeUndefined();
    expect(r.content).toEqual([{ type: "text", text: "hi" }]);
  });
});

describe("a refused app note is logged (#309)", () => {
  it("the pipeline warns with the API's reason, and the tester still gets a reply", async () => {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk, _enc, done) {
        for (const l of String(chunk).split("\n").filter(Boolean)) lines.push(JSON.parse(l) as Record<string, unknown>);
        done();
      },
    });
    const { db } = await makeDb();
    await t.close();
    t = await makeApp({ replier: createCoach({ db, model }), logger: { level: "info", stream } });
    model.script(Object.assign(new Error("messages.1: role 'system' is not supported on this model"), { status: 400 }), "Hey! I'm ZOH.");
    await text(ME, "hi");
    expect(lines.find((l) => l.msg === "Coach call: app note refused; redone the old way")).toMatchObject({ notesRefused: expect.stringContaining("not supported") });
    expect(t.sendblue.sends.at(-1)?.content).toBe("Hey! I'm ZOH.");
  });
});
