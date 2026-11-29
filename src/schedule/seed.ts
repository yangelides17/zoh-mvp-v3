/**
 * #261: idempotent sync of rule defaults and per-tester rules.
 * Called at startup; also when creating a new tester.
 */

import { eq, isNull, and } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { ruleDefaults, rules, testers, type RuleDefault } from "../db/schema.js";
import { RULE_DEFAULTS, type RuleDefaultDef } from "./rule-defaults.js";

/** Upsert rule_defaults from the seed file. Returns the saved rows. */
export async function syncRuleDefaults(db: Db): Promise<RuleDefault[]> {
  const saved: RuleDefault[] = [];
  for (const def of RULE_DEFAULTS) {
    const existing = await db
      .select()
      .from(ruleDefaults)
      .where(eq(ruleDefaults.title, def.key))
      .limit(1);
    if (existing.length > 0) {
      const row = existing[0]!;
      if (row.version < def.version) {
        const [updated] = await db
          .update(ruleDefaults)
          .set({
            title: def.title,
            guidance: def.guidance,
            days: def.days,
            window: def.window,
            required: def.required,
            phase: def.phase,
            version: def.version,
            updatedAt: new Date(),
          })
          .where(eq(ruleDefaults.id, row.id))
          .returning();
        saved.push(updated!);
        // Update uncustomized copies to follow the new version.
        await db
          .update(rules)
          .set({
            title: def.title,
            guidance: def.guidance,
            days: def.days,
            window: def.window,
            required: def.required,
            phase: def.phase,
            defaultVersion: def.version,
            updatedAt: new Date(),
          })
          .where(and(eq(rules.defaultId, row.id), eq(rules.customized, false)));
      } else {
        saved.push(row);
      }
    } else {
      const [inserted] = await db
        .insert(ruleDefaults)
        .values({
          title: def.key,
          guidance: def.guidance,
          days: def.days,
          window: def.window,
          required: def.required,
          phase: def.phase,
          version: def.version,
        })
        .returning();
      saved.push(inserted!);
    }
  }
  // Copy missing rules to every tester.
  await copyMissingRules(db, saved);
  return saved;
}

/** Copy any defaults a tester doesn't have yet. Called at startup and on tester creation. */
export async function copyMissingRules(db: Db, defaults?: RuleDefault[]): Promise<void> {
  const defs = defaults ?? await db.select().from(ruleDefaults);
  if (defs.length === 0) return;
  const allTesters = await db.select({ id: testers.id }).from(testers).where(isNull(testers.scenario));
  for (const tester of allTesters) {
    await copyRulesForTester(db, tester.id, defs);
  }
}

/** Copy defaults into rules for one tester, skipping ones they already have. */
export async function copyRulesForTester(db: Db, testerId: string, defaults?: RuleDefault[]): Promise<void> {
  const defs = defaults ?? await db.select().from(ruleDefaults);
  const existing = await db.select({ defaultId: rules.defaultId }).from(rules).where(eq(rules.testerId, testerId));
  const hasDefault = new Set(existing.map((r) => r.defaultId).filter(Boolean));
  for (const def of defs) {
    if (hasDefault.has(def.id)) continue;
    await db.insert(rules).values({
      testerId,
      defaultId: def.id,
      defaultVersion: def.version,
      customized: false,
      title: def.title,
      guidance: def.guidance,
      days: def.days as string | string[],
      window: def.window as { from: string; to: string },
      required: def.required,
      phase: def.phase,
      active: true,
    });
  }
}
