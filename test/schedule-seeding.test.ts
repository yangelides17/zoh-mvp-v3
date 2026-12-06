import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { ruleDefaults, rules, testers } from "../src/db/schema.js";
import { syncRuleDefaults, copyRulesForTester } from "../src/schedule/seed.js";
import { RULE_DEFAULTS } from "../src/schedule/rule-defaults.js";
import { loadVoiceDoc, splitVoicePage } from "../src/coach/voice.js";
import { and, eq, sql } from "drizzle-orm";

let db: Db;

beforeEach(async () => {
  ({ db } = await makeDb());
});

async function insertTester(phone: string): Promise<string> {
  const [t] = await db.insert(testers).values({
    phone,
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  return t!.id;
}

describe("schedule seeding", () => {
  it("upserts all defaults from the seed file", async () => {
    const saved = await syncRuleDefaults(db);
    expect(saved.length).toBe(RULE_DEFAULTS.length);
    // Verify they're in the database
    const rows = await db.select().from(ruleDefaults);
    expect(rows.length).toBe(RULE_DEFAULTS.length);
  });

  it("copies every default to all testers", async () => {
    const id1 = await insertTester("+19085550100");
    const id2 = await insertTester("+19085550101");
    await syncRuleDefaults(db);

    const rules1 = await db.select().from(rules).where(eq(rules.testerId, id1));
    const rules2 = await db.select().from(rules).where(eq(rules.testerId, id2));
    expect(rules1.length).toBe(RULE_DEFAULTS.length);
    expect(rules2.length).toBe(RULE_DEFAULTS.length);
  });

  it("new tester gets rules on creation", async () => {
    await syncRuleDefaults(db);
    const id = await insertTester("+19085550102");
    // copyRulesForTester is called by getOrCreateTester, but we can test directly
    await copyRulesForTester(db, id);
    const testerRules = await db.select().from(rules).where(eq(rules.testerId, id));
    expect(testerRules.length).toBe(RULE_DEFAULTS.length);
  });

  it("uncustomized copy follows default version bump", async () => {
    const id = await insertTester("+19085550100");
    await syncRuleDefaults(db);

    // Bump a default's version
    const [def] = await db.select().from(ruleDefaults).limit(1);
    await db.update(ruleDefaults).set({ version: 0 }).where(eq(ruleDefaults.id, def!.id));

    // Re-sync with the seed file (version 1 > 0 → updates)
    await syncRuleDefaults(db);

    const [rule] = await db.select().from(rules).where(eq(rules.defaultId, def!.id));
    expect(rule).toBeDefined();
    expect(rule!.defaultVersion).toBe(RULE_DEFAULTS[0]!.version);
  });

  it("customized copy keeps its version", async () => {
    const id = await insertTester("+19085550100");
    await syncRuleDefaults(db);

    // Customize a rule
    const [rule] = await db.select().from(rules).where(eq(rules.testerId, id));
    await db.update(rules).set({ customized: true, guidance: "My custom guidance" }).where(eq(rules.id, rule!.id));

    // Set the default's version back to 0, then re-sync to version 1
    await db.update(ruleDefaults).set({ version: 0 }).where(eq(ruleDefaults.id, rule!.defaultId!));
    await syncRuleDefaults(db);

    // The customized rule should keep its own guidance
    const [after] = await db.select().from(rules).where(eq(rules.id, rule!.id));
    expect(after!.guidance).toBe("My custom guidance");
    expect(after!.customized).toBe(true);
  });

  // #314: a changed default (new wording) reaches the testers and never duplicates the default or relabels a copy.
  it("a changed default updates in place across restarts, and every copy still maps to its moment", async () => {
    const id = await insertTester("+19085550100");
    await syncRuleDefaults(db);
    // The stored defaults hold older wording, as after a deploy that changes RULE_DEFAULTS.
    await db.update(ruleDefaults).set({ guidance: "Old wording." });
    await db.update(rules).set({ guidance: "Old wording." });
    await syncRuleDefaults(db);
    await syncRuleDefaults(db);
    await syncRuleDefaults(db);

    const defaults = await db.select().from(ruleDefaults);
    expect(defaults.length).toBe(RULE_DEFAULTS.length);
    expect(defaults.every((d) => d.version >= 2)).toBe(true);
    const copies = await db.select().from(rules).where(eq(rules.testerId, id));
    expect(copies.length).toBe(RULE_DEFAULTS.length);
    for (const def of RULE_DEFAULTS) {
      const copy = copies.find((r) => defaults.find((d) => d.id === r.defaultId)?.title === def.key);
      expect(copy?.guidance).toBe(def.guidance);
    }
    const { ruleMoment } = await import("../src/schedule/moments.js");
    const restDay = copies.find((r) => defaults.find((d) => d.id === r.defaultId)?.title === "rest_day")!;
    expect(await ruleMoment(db, restDay)).toBe("rest_day");
    const lookback = copies.find((r) => defaults.find((d) => d.id === r.defaultId)?.title === "week_lookback")!;
    expect(await ruleMoment(db, lookback)).toBe("lookback");
  });

  // #314 PR 3: one copy of each scheduled text's goal: the voice page's, which the planner (through the rule) and the
  // coach (through the moment's part) both read; the setup reminder has its own (it read as a kickoff before).
  it("each scheduled default's guidance is its goal on the voice page, and the setup reminder is its own moment", async () => {
    const page = splitVoicePage(loadVoiceDoc()).rules;
    const goals: Record<string, string> = { kickoff: page.kickoff, checkin: page.checkin, followup: page.followup, rest_day: page.restDay, week_lookback: page.lookbackText, setup_reminder: page.setupReminder };
    for (const [key, goal] of Object.entries(goals)) expect(RULE_DEFAULTS.find((d) => d.key === key)!.guidance, key).toBe(goal);
    const id = await insertTester("+19085550100");
    await syncRuleDefaults(db);
    const [setup] = await db.select().from(ruleDefaults).where(eq(ruleDefaults.title, "setup_reminder"));
    const [copy] = await db.select().from(rules).where(and(eq(rules.testerId, id), eq(rules.defaultId, setup!.id)));
    expect(copy!.guidance).toBe(page.setupReminder);
    const { ruleMoment } = await import("../src/schedule/moments.js");
    expect(await ruleMoment(db, copy!)).toBe("setup_reminder");
  });

  it("a customized copy still in the old default wording gets the new wording and keeps its own times", async () => {
    const id = await insertTester("+19085550100");
    await syncRuleDefaults(db);
    const [kickoff] = await db.select().from(ruleDefaults).where(eq(ruleDefaults.title, "kickoff"));
    await db.update(ruleDefaults).set({ guidance: "Old wording." }).where(eq(ruleDefaults.id, kickoff!.id));
    const window = { from: "09:30", to: "10:00" };
    await db.update(rules).set({ guidance: "Old wording.", customized: true, window, days: ["mon"] }).where(eq(rules.defaultId, kickoff!.id));

    await syncRuleDefaults(db);
    const [after] = await db.select().from(rules).where(and(eq(rules.testerId, id), eq(rules.defaultId, kickoff!.id)));
    expect(after!.guidance).toBe(RULE_DEFAULTS.find((d) => d.key === "kickoff")!.guidance);
    expect(after!.window).toEqual(window);
    expect(after!.days).toEqual(["mon"]);
    expect(after!.customized).toBe(true);
  });

  it("is idempotent (running twice doesn't duplicate)", async () => {
    const id = await insertTester("+19085550100");
    await syncRuleDefaults(db);
    await syncRuleDefaults(db);
    const testerRules = await db.select().from(rules).where(eq(rules.testerId, id));
    expect(testerRules.length).toBe(RULE_DEFAULTS.length);
  });


  it("a seeding failure does not prevent new testers from being created", async () => {
    // Simulate: rule_defaults table exists but seeding failed (table is empty).
    // A new tester's copyRulesForTester should succeed (no defaults to copy, no crash).
    const id = await insertTester("+19085550100");
    // Don't call syncRuleDefaults — simulating a failed seed.
    await copyRulesForTester(db, id);
    const testerRules = await db.select().from(rules).where(eq(rules.testerId, id));
    expect(testerRules.length).toBe(0); // No defaults to copy, but no error either.
  });

  it("syncRuleDefaults failure is catchable and the app can continue", async () => {
    // Drop the rule_defaults table to force a failure, then verify the error is catchable
    // and the rest of the app (testers, messages) still works.
    await db.execute(sql`DROP TABLE IF EXISTS rules CASCADE`);
    await db.execute(sql`DROP TABLE IF EXISTS rule_defaults CASCADE`);

    let caught = false;
    try {
      await syncRuleDefaults(db);
    } catch {
      caught = true;
    }
    expect(caught).toBe(true);

    // The app should still be able to create testers and handle texts.
    // (Testers table is unaffected.)
    const [t] = await db.insert(testers).values({
      phone: "+19085550199",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      consentAt: new Date(),
      contextStartedAt: new Date(),
    }).returning();
    expect(t).toBeDefined();
  });
});
