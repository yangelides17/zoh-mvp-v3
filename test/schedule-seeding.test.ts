import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { ruleDefaults, rules, testers } from "../src/db/schema.js";
import { syncRuleDefaults, copyRulesForTester } from "../src/schedule/seed.js";
import { RULE_DEFAULTS } from "../src/schedule/rule-defaults.js";
import { eq, sql } from "drizzle-orm";

let db: Db;

beforeEach(async () => {
  ({ db } = await makeDb());
});

async function insertTester(phone: string, memoryVersion = "v2"): Promise<string> {
  const [t] = await db.insert(testers).values({
    phone,
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    memoryVersion,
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

  it("copies every default to all testers (not only v2)", async () => {
    const id1 = await insertTester("+19085550100", "v1");
    const id2 = await insertTester("+19085550101", "v2");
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

  it("is idempotent (running twice doesn't duplicate)", async () => {
    const id = await insertTester("+19085550100");
    await syncRuleDefaults(db);
    await syncRuleDefaults(db);
    const testerRules = await db.select().from(rules).where(eq(rules.testerId, id));
    expect(testerRules.length).toBe(RULE_DEFAULTS.length);
  });

  it("#268: new tester defaults to memory v2", async () => {
    const [t] = await db.insert(testers).values({
      phone: "+19085550200",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      consentAt: new Date(),
      contextStartedAt: new Date(),
    }).returning();
    expect(t!.memoryVersion).toBe("v2");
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
