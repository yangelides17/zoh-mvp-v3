/**
 * #379: the console's Schedule tab, read through the app: today forward first, earlier folded,
 * one line per entry with the rest behind a click.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { recordRecapInConversation } from "../src/coach/week.js";
import { runTool } from "../src/coach/tools.js";
import * as schema from "../src/db/schema.js";
import { zonedTime } from "../src/time.js";
import { state as makeState } from "./sheet-fixtures.js";
import { ME, WESTERN, makeApp, type TestApp } from "./helpers.js";

const SECRET = "console-test-secret";
const TZ = "America/New_York";
const TODAY = "2026-12-08"; // a Tuesday
/** Tue Dec 8, 4:20 pm Eastern. */
const NOW = zonedTime(TODAY, "16:20", TZ);
const at = (date: string, hhmm: string, tz = TZ) => zonedTime(date, hhmm, tz);

let app: TestApp;
let tester: schema.Tester;

beforeEach(async () => {
  app = await makeApp({ now: () => NOW, console: { password: "pw", sessionSecret: SECRET, names: ["Yanni", "Stamati"] } });
  tester = await addTester(ME, TZ);
});
afterEach(async () => { await app.close(); });

async function addTester(phone: string, timeZone: string): Promise<schema.Tester> {
  const [t] = await app.db.insert(schema.testers).values({
    phone, name: "Alex", phase: "active", timeZone, timeZoneStatus: "confirmed",
    consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"), goalSlug: "exercise",
  }).returning();
  return t!;
}

type EntryValues = Partial<typeof schema.scheduleEntries.$inferInsert> & { dueAt: Date; purpose: string };

async function put(values: EntryValues, t = tester): Promise<schema.ScheduleEntry> {
  const [e] = await app.db.insert(schema.scheduleEntries).values({
    testerId: t.id, tooLateAt: new Date(values.dueAt.getTime() + 2 * 60 * 60_000), why: "Rule: kickoff", createdBy: "planner", ...values,
  }).returning();
  return e!;
}

const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(new Date(), "Yanni"), SECRET))}`;
async function page(t = tester): Promise<string> {
  const res = await app.app.inject({ method: "GET", url: `/console/testers/${t.id}?tab=schedule`, headers: { cookie: cookie() } });
  expect(res.statusCode).toBe(200);
  return res.body;
}

/** The page in its three parts: today forward, the folded Earlier bar, and "Behind the schedule". */
function parts(body: string): { upcoming: string; earlier: string; behind: string } {
  const [beforeBehind = "", behind = ""] = body.split("Behind the schedule");
  const [upcoming = "", earlier = ""] = beforeBehind.split('<details class="sch-earlier"');
  return { upcoming, earlier, behind };
}

/** One entry's row (its one line and its details), found by its purpose. */
function row(body: string, purposeStart: string): string {
  const found = body.split('<details class="sch-row').slice(1).find((r) => r.includes(purposeStart));
  if (!found) throw new Error(`no row for ${purposeStart}`);
  return found.split("</details>")[0]!;
}
const line = (r: string) => r.split("</summary>")[0]!;

describe("schedule tab (#379)", () => {
  it("shows today forward under day headings and folds earlier days away", async () => {
    await put({ dueAt: at("2026-12-07", "07:30"), purpose: "Yesterday kickoff", status: "sent" });
    await put({ dueAt: at(TODAY, "07:30"), purpose: "This morning kickoff", status: "sent" });
    await put({ dueAt: at(TODAY, "18:30"), purpose: "Tonight check-in" });
    await put({ dueAt: at("2026-12-09", "07:30"), purpose: "Tomorrow kickoff" });

    const { upcoming, earlier } = parts(await page());

    expect(upcoming).toContain("Today");
    expect(upcoming).toContain("Tomorrow");
    // Sent earlier today still belongs to today.
    expect(upcoming).toContain("This morning kickoff");
    expect(upcoming).toContain("Tonight check-in");
    expect(upcoming).toContain("Tomorrow kickoff");
    expect(upcoming).not.toContain("Yesterday kickoff");
    expect(earlier).toContain("Yesterday kickoff");
    expect(earlier).toContain("Yesterday");
    // Folded: the bar isn't open until clicked.
    expect(earlier.split(">")[0]).not.toContain("open");
    expect(upcoming.indexOf("Tonight check-in")).toBeLessThan(upcoming.indexOf("Tomorrow kickoff"));
  });

  it("gives every entry its status chip, strikes cancelled ones through, and counts each kind", async () => {
    await put({ dueAt: at(TODAY, "18:30"), purpose: "Is pending" });
    await put({ dueAt: at(TODAY, "19:00"), purpose: "Is also pending" });
    await put({ dueAt: at(TODAY, "07:30"), purpose: "Was sent", status: "sent" });
    await put({ dueAt: at(TODAY, "12:00"), purpose: "Was cancelled", status: "cancelled" });
    await put({ dueAt: at(TODAY, "13:00"), purpose: "Was skipped", status: "skipped" });
    await put({ dueAt: at("2026-12-07", "13:00"), purpose: "Was missed", status: "missed" });
    await put({ dueAt: at("2026-12-07", "18:30"), purpose: "Has failed", status: "failed" });

    const body = await page();

    for (const [purpose, label] of [["Is pending", "Pending"], ["Was sent", "Sent"], ["Was cancelled", "Cancelled"], ["Was skipped", "Skipped"], ["Was missed", "Missed"], ["Has failed", "Failed"]] as const) {
      expect(line(row(body, purpose))).toContain(`>${label}</span>`);
    }
    // Cancelled shows by default, greyed and struck through; nothing else is.
    expect(row(body, "Was cancelled")).toContain('data-g="cancelled"');
    expect(body).toContain('.sch-row[data-g="cancelled"] .sch-title');
    expect(row(body, "Was sent")).toContain('data-g="sent"');
    for (const [group, label, count] of [["pending", "Pending", 2], ["sent", "Sent", 1], ["notsent", "Didn’t send", 3], ["cancelled", "Cancelled", 1]] as const) {
      expect(body).toMatch(new RegExp(`data-show="${group}" aria-pressed="true">${label} ${count}<`));
    }
  });

  it("cuts a long purpose at a whole word on the row and keeps everything in the details", async () => {
    const purpose = "Evening check-in: ask how the walk went and what made it easy or hard, then agree tomorrow";
    const [sent] = await app.db.insert(schema.messages).values({
      direction: "outbound", contactNumber: ME, content: "How did the walk go?", sentAt: at(TODAY, "07:31"), createdAt: at(TODAY, "07:31"),
    }).returning();
    await app.db.insert(schema.messages).values({ direction: "inbound", contactNumber: ME, content: "did it, 12 minutes", createdAt: at(TODAY, "07:48") });
    const entry = await put({
      dueAt: at(TODAY, "07:30"), purpose, status: "sent", why: "She moved evenings to 6:30", wrongIf: "She already wrapped up the day",
      outcome: "Sent 7:31 am", messageId: sent!.id,
    });
    await app.db.insert(schema.scheduleEvents).values({ entryId: entry.id, at: at(TODAY, "07:31"), kind: "sent", by: "dispatcher", note: "went out with the kickoff" });
    await put({ dueAt: at(TODAY, "18:30"), purpose: "Short purpose" });

    const body = await page();
    const r = row(body, "Evening check-in");
    const title = /class="sch-title">([^<]*)</.exec(line(r))![1]!;

    expect(title).toBe("Evening check-in: ask how the walk went and what…");
    expect(title.length).toBeLessThanOrEqual(51);
    const details = r.split("</summary>")[1]!;
    for (const text of [purpose, "She moved evenings to 6:30", "She already wrapped up the day", "Sent 7:31 am", "How did the walk go?", "did it, 12 minutes", "went out with the kickoff"]) {
      expect(details).toContain(text);
    }
    // 50 characters or fewer shows whole.
    expect(line(row(body, "Short purpose"))).toContain('class="sch-title">Short purpose<');
  });

  it("says \"user\" for a reminder the person asked for and \"coach\" for the coach's own record", async () => {
    const asked = await runTool(app.db, makeState({ tester }), "manage_schedule", {
      action: "create_reminder", due_at: `${TODAY}T21:00`, purpose: "Shoes by the door", why: "they asked", reason: "tester asked",
    }, NOW);
    expect(asked.ok).toBe(true);
    await recordRecapInConversation(app.db, tester, TODAY, at(TODAY, "15:00"));

    const body = await page();

    expect(line(row(body, "Shoes by the door"))).toContain('class="muted sch-by">user<');
    expect(line(row(body, "Week look-back"))).toContain('class="muted sch-by">coach<');
  });

  it("names the earliest pending entry as the next text", async () => {
    await put({ dueAt: at(TODAY, "07:30"), purpose: "Already sent", status: "sent" });
    await put({ dueAt: at("2026-12-09", "07:30"), purpose: "Tomorrow kickoff" });
    await put({ dueAt: at(TODAY, "18:30"), purpose: "Tonight check-in" });

    const next = /<section class="card sch-next">[\s\S]*?<\/section>/.exec(await page())![0];

    expect(next).toContain("Today 6:30 pm · Tonight check-in");
    expect(next).toContain("in 2 h 10 min");
    expect(next).toContain("2 pending");
  });

  it("says so when nothing is pending, and \"due now\" when a pending entry is past its time", async () => {
    await put({ dueAt: at(TODAY, "07:30"), purpose: "Already sent", status: "sent" });
    expect(/<section class="card sch-next">[\s\S]*?<\/section>/.exec(await page())![0]).toContain("Nothing pending");

    await put({ dueAt: at(TODAY, "16:00"), purpose: "Held back" });
    const next = /<section class="card sch-next">[\s\S]*?<\/section>/.exec(await page())![0];
    expect(next).toContain("Today 4:00 pm · Held back");
    expect(next).toContain("due now");
  });

  it("has no Fire now: no button, and nothing answers at its old address", async () => {
    const entry = await put({ dueAt: at(TODAY, "18:30"), purpose: "Tonight check-in" });

    expect(await page()).not.toContain("Fire now");
    const res = await app.app.inject({
      method: "POST", url: `/console/testers/${tester.id}/schedule/fire/${entry.id}`,
      headers: { cookie: cookie(), "content-type": "application/x-www-form-urlencoded" }, payload: "",
    });
    expect(res.statusCode).toBe(404);
    expect(app.sendblue.calls.filter((c) => c.kind === "send")).toHaveLength(0);
  });

  it("keeps the rest of the page, folded under Behind the schedule", async () => {
    await put({ dueAt: at(TODAY, "18:30"), purpose: "Tonight check-in" });
    const [rule] = await app.db.insert(schema.rules).values({
      testerId: tester.id, title: "Evening check-in", guidance: "Ask how the day went", days: "every_day",
      window: { from: "18:00", to: "19:00" }, required: true,
    }).returning();
    await app.db.insert(schema.rules).values({
      testerId: tester.id, title: "Morning kickoff", guidance: "Name the step", days: ["mon", "wed"],
      window: { from: "wake", to: "step_minus_60" }, required: false,
    });
    await app.db.insert(schema.scheduleNeeds).values({ ruleId: rule!.id, testerId: tester.id, date: "2026-12-09", declined: "rest day she asked for" });
    await app.db.insert(schema.plannerBriefs).values([
      { testerId: tester.id, at: at(TODAY, "03:04"), brief: "Second week of the walk.", costUsd: "0.04" },
      { testerId: tester.id, at: at("2026-12-07", "03:02"), brief: "First week went well." },
    ]);
    await app.db.insert(schema.plannerRuns).values({
      testerId: tester.id, trigger: "nightly", status: "succeeded", startedAt: at(TODAY, "03:00"),
      rejected: [{ moment: "Thu midday check", reason: "she is travelling" }],
    });
    await app.db.insert(schema.memoryChanges).values({ testerId: tester.id, night: "2026-12-07", kind: "added", summary: "Evenings move to 6:30" });

    const body = await page();
    const { upcoming, behind } = parts(body);

    expect(upcoming).toContain("Second week of the walk.");
    for (const text of [
      "Rules", "Evening check-in", "6:00–7:00 pm", "every day", "wake to 60 min before the step", "mon/wed",
      "Considered and rejected", "Thu midday check", "she is travelling",
      "Needs", "declined: rest day she asked for",
      "Last night’s changelog", "Evenings move to 6:30",
      "Past briefs", "First week went well.",
      "Checkpoint copies",
    ]) expect(behind).toContain(text);
    // Folded: no section under it starts open, and the raw window isn't shown.
    expect(behind).not.toMatch(/<details[^>]* open/);
    expect(body).not.toContain("&quot;from&quot;");
  });

  it("says there are no entries yet for a tester with none", async () => {
    const body = await page();
    expect(body).toContain("No entries yet");
    expect(body).toContain("Nothing pending");
  });

  it("puts an entry under its day in the tester's own time zone", async () => {
    const west = await addTester(WESTERN, "America/Los_Angeles");
    // 4:20 pm Eastern is 1:20 pm Pacific; 11:30 pm Pacific tonight is already tomorrow in Eastern and UTC.
    await put({ dueAt: at(TODAY, "23:30", "America/Los_Angeles"), purpose: "Late reminder" }, west);
    await put({ dueAt: at("2026-12-09", "07:30", "America/Los_Angeles"), purpose: "Next morning" }, west);

    const { upcoming } = parts(await page(west));
    const today = upcoming.split("Tomorrow")[0]!;

    expect(today).toContain("Late reminder");
    expect(today).toContain("11:30 pm");
    expect(today).not.toContain("Next morning");
    expect(upcoming).toContain("PST");
  });
});
