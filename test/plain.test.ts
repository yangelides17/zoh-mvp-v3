import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { plainText } from "../src/coach/plain.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";

/** #314: a text never shows markdown (iMessage prints it as is), so code takes it out instead of a prompt rule. */
describe("plain text", () => {
  it("takes out bold, italics, headings and code marks", () => {
    expect(plainText("## Today\n**Ten pages** before bed, *no phone*. `Go`")).toBe("Today\nTen pages before bed, no phone. Go");
    expect(plainText("__Big__ day and _really_ worth it")).toBe("Big day and really worth it");
  });

  it("turns markdown list lines into • lines and keeps • lists as they are", () => {
    expect(plainText("Plan:\n- Read 10 pages\n* Note one idea\n• Sleep")).toBe("Plan:\n• Read 10 pages\n• Note one idea\n• Sleep");
  });

  it("leaves links, sums, snake_case and emoji alone", () => {
    const text = "Watch https://example.com/how_to_start_a_habit_v2 first 🔥 then 5*3*2 reps, set_today_step aside, *not* this_one_";
    expect(plainText(text)).toBe("Watch https://example.com/how_to_start_a_habit_v2 first 🔥 then 5*3*2 reps, set_today_step aside, not this_one_");
  });

  it("turns a markdown link into its words and the link", () => {
    expect(plainText("Read [the guide](https://hbr.org/2024/cold_calls) tonight")).toBe("Read the guide: https://hbr.org/2024/cold_calls tonight");
  });

  it("leaves plain text exactly as it was", () => {
    const text = "Kalimera Maya! 10 pages tonight?\nSame couch, same 9 pm.";
    expect(plainText(text)).toBe(text);
  });
});

describe("plain text through the coach", () => {
  let t: TestApp;
  let model: FakeClaudeModel;
  beforeEach(async () => {
    const { db } = await makeDb();
    model = new FakeClaudeModel();
    t = await makeApp({ replier: createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }) });
    await onTextOnboarding(db, ME);
  });
  afterEach(async () => {
    await t.close();
  });

  it("a reply written with markdown reaches them as plain text, once", async () => {
    model.script("**Love that!** What's the *one* thing you want to get better at?");
    expect((await postWebhook(t, inboundEvent({ content: "hey!" }))).statusCode).toBe(200);
    await t.queue.idle();
    const sent = t.sendblue.sends.map((s) => s.content ?? "");
    expect(sent).toEqual(["Love that! What's the one thing you want to get better at?"]);
  });
});
