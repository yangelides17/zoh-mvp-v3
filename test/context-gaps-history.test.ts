/**
 * #344: the recent texts are the one piece ZOH can't reply without. When they can't be read, even the try that allows
 * gaps fails, and the tester gets the system-down reply with a failure alert, as before. (Its own file: the texts
 * live in the table every inbound is stored in, so the read is broken here rather than the table: the repo's one
 * replaced module.)
 */
import { afterEach, expect, it, vi } from "vitest";
import type { Replier } from "../src/claude/replier.js";
import { createCoach } from "../src/coach/coach.js";
import { consoleMessages, testers } from "../src/db/schema.js";
import { SYSTEM_DOWN_REPLY } from "../src/pipeline/inbound.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, postWebhook, type TestApp } from "./helpers.js";

// The one read of the recent texts (`coachHistory` uses nothing else for a tester without a memory cut-off).
vi.mock("../src/db/messages.js", async (original) => ({
  ...(await original<typeof import("../src/db/messages.js")>()),
  recentConversation: () => Promise.reject(new Error("could not read their texts")),
}));

let t: TestApp;
afterEach(() => t.close());

it("the recent texts can't be read: the system-down reply and a failure alert, with gaps allowed or not", async () => {
  const model = new FakeClaudeModel("Nice!");
  let coach: Replier | undefined;
  const replier: Replier = { reply: (r) => coach!.reply(r), check: () => coach!.check(), startText: (r) => coach!.startText!(r) };
  t = await makeApp({ replier, allowGaps: true });
  coach = createCoach({ db: t.db, model, checker: new FakeClaudeModel("SAFE") });
  const started = new Date(Date.now() - 86_400_000);
  await t.db.insert(testers).values({ phone: ME, name: "Sam", phase: "active", goalSlug: "reading", timeZone: "America/New_York", timeZoneStatus: "confirmed", consentAt: started, contextStartedAt: started });

  await postWebhook(t, inboundEvent({ content: "hey" }));
  await t.queue.idle();

  expect(t.sendblue.calls.filter((c) => c.kind === "send").map((c) => c.content)).toEqual([SYSTEM_DOWN_REPLY]);
  expect(model.requests).toHaveLength(0);
  const alerts = (await t.db.select().from(consoleMessages)).filter((m) => m.kind === "alert").map((m) => m.body ?? "");
  expect(alerts).toEqual([expect.stringContaining("system-down reply")]);
});
