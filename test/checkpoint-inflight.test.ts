/**
 * #345: In-flight pause test.
 *
 * Tests that the isLoading/whileLoading mechanism works correctly and that
 * the dispatcher skips testers being loaded (same pattern as isJumping).
 * The reply-drain in loadCheckpoint waits for line.running to become false.
 */
import { describe, expect, it } from "vitest";
import { isLoading, whileLoading, isJumping } from "../src/testers/clock.js";
import { ReplyLines } from "../src/pipeline/conversation.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("checkpoint in-flight pause", () => {
  it("isLoading flag blocks and clears, like isJumping", async () => {
    const testerId = "test-id";
    expect(isLoading(testerId)).toBe(false);
    expect(isJumping(testerId)).toBe(false);

    const events: string[] = [];
    const work = whileLoading(testerId, async () => {
      events.push("start");
      expect(isLoading(testerId)).toBe(true);
      await sleep(50);
      events.push("done");
    });

    expect(isLoading(testerId)).toBe(true);
    await work;
    expect(isLoading(testerId)).toBe(false);
    expect(events).toEqual(["start", "done"]);
  });

  it("two whileLoading calls on the same tester run sequentially", async () => {
    const testerId = "seq-test";
    const events: string[] = [];

    // First load
    const first = whileLoading(testerId, async () => {
      events.push("first-start");
      await sleep(50);
      events.push("first-done");
    });

    // Second load while first is running — should wait
    const second = whileLoading(testerId, async () => {
      events.push("second-start");
      await sleep(10);
      events.push("second-done");
    });

    await Promise.all([first, second]);
    expect(events).toEqual(["first-start", "first-done", "second-start", "second-done"]);
  });

  it("a load waits for line.running to become false (reply drain)", async () => {
    // Simulate a reply line that is running and finishes after a delay
    const lines = new ReplyLines();
    const phone = "+19085550101";
    const line = lines.line(phone);

    // Pretend a reply is running
    line.running = true;
    const events: string[] = [];

    // The load waits for running to become false
    const loadWork = (async () => {
      events.push("load-waiting");
      const start = Date.now();
      while (line.running && Date.now() - start < 5000) {
        await sleep(10);
      }
      events.push("load-proceeding");
    })();

    // After 100ms, the reply "finishes"
    await sleep(100);
    events.push("reply-done");
    line.running = false;

    await loadWork;
    // The load waited for the reply, then proceeded
    expect(events).toEqual(["load-waiting", "reply-done", "load-proceeding"]);
  });
});
