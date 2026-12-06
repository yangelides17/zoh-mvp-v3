/**
 * #261: idempotent sync of rule defaults and per-tester rules.
 * Called at startup; also when creating a new tester.
 */

import { eq, and } from "drizzle-orm";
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
      // #314: a default changes when its wording does (or its version is raised by hand); the version counts up on
      // its own. The stored title stays the key, so the next startup finds the row and every copy maps to its moment.
      if (row.version < def.version || row.guidance !== def.guidance) {
        const version = Math.max(def.version, row.version + 1);
        const now = new Date();
        const [updated] = await db
          .update(ruleDefaults)
          .set({ guidance: def.guidance, days: def.days, window: def.window, required: def.required, phase: def.phase, version, updatedAt: now })
          .where(eq(ruleDefaults.id, row.id))
          .returning();
        saved.push(updated!);
        // Uncustomized copies follow the new default entirely.
        await db
          .update(rules)
          .set({ guidance: def.guidance, days: def.days, window: def.window, required: def.required, phase: def.phase, defaultVersion: version, updatedAt: now })
          .where(and(eq(rules.defaultId, row.id), eq(rules.customized, false)));
        // A customized copy whose wording is still the old default's gets the new wording, keeping its own times,
        // days and settings (Yanni, Dec 5); one whose wording was changed keeps it.
        await db
          .update(rules)
          .set({ guidance: def.guidance, defaultVersion: version, updatedAt: now })
          .where(and(eq(rules.defaultId, row.id), eq(rules.customized, true), eq(rules.guidance, row.guidance)));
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
  const allTesters = await db.select({ id: testers.id }).from(testers);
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
