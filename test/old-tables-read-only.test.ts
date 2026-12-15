/**
 * #445: the old plan tables are history. Nothing inserts into or updates them outside the migration and the
 * checkpoint tools; the only deletes are a forget and a dev reset, which must still remove what a person asked gone.
 * A source check, as the plan asks: the old table objects appear in no insert, update or delete call.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const OLD_TABLES = ["plans", "stepDays", "testerGoals", "takeaways", "stepDesigns", "maintenanceCheckins", "planInputs"];
const WRITE = new RegExp(`\\.(insert|update|delete)\\((${OLD_TABLES.join("|")})\\)`);
/** Where the old data is moved or carried whole: the migration, and checkpoint export and import. */
const EXEMPT = ["src/migration/", "src/checkpoint/"];

/** Deletes that stay until the tables are dropped: a forget or a dev reset has to remove the old rows too. */
const DELETES_THAT_STAY: Record<string, string[]> = {
  // A dev reset starts the account over; rows left behind would be migrated again as if current.
  "src/testers/testers.ts": ["planInputs", "testerGoals", "maintenanceCheckins", "stepDays", "takeaways", "plans", "stepDesigns"],
  // Any forget clears the old step-design log, which quotes their texts.
  "src/schedule/hooks.ts": ["stepDesigns"],
  // #465 N13: forget everything clears old tables (pauses stays: only its reason text is cleared).
  "src/memory/coach-tools.ts": ["planInputs", "testerGoals", "maintenanceCheckins", "stepDays", "takeaways", "plans", "stepDesigns"],
};

/** Still to remove in 5b (each line here is work owed, and comes off as it's done). */
const STILL_TO_REMOVE: Record<string, number> = {
  // The synthetic testers for the memory lab are still built in the old shape.
  "src/synthetic/loader.ts": 7,
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("the old plan tables are read-only (#445)", () => {
  const found = sources("src")
    .filter((file) => !EXEMPT.some((dir) => file.startsWith(dir)))
    .flatMap((file) => readFileSync(file, "utf8").split("\n").flatMap((line) => {
      const hit = WRITE.exec(line);
      return hit ? [{ file, verb: hit[1]!, table: hit[2]! }] : [];
    }));

  it("nothing inserts into or updates them, and the only deletes are a dev reset's and a forget's", () => {
    const unexpected = found.filter((w) => !(w.verb === "delete" && DELETES_THAT_STAY[w.file]?.includes(w.table)) && !(w.file in STILL_TO_REMOVE));
    expect(unexpected).toEqual([]);
  });

  it("the writes still owed are exactly the ones listed, so the list can only shrink", () => {
    const owed = Object.fromEntries(Object.keys(STILL_TO_REMOVE).map((file) => [file, found.filter((w) => w.file === file).length]));
    expect(owed).toEqual(STILL_TO_REMOVE);
  });
});

// ── #465 N14: ban reads of old tables outside migration, checkpoints and planning ──

const READ = new RegExp(`\\.from\\((${OLD_TABLES.join("|")})\\)`);

/** Files that still read old tables during the transition. Each entry is work owed. */
const READS_STILL_TO_REMOVE: Record<string, number> = {
  // Console files (N14: these move to commitments, steps, logs and verdicts)
  "src/console/metrics.ts": 6,
  "src/console/data.ts": 5,
  "src/console/artifacts-view.ts": 1,
  "src/console/coaching-card.ts": 1,
  "src/console/chat.ts": 1,
  "src/testers/goals.ts": 3,
};

/** Files exempt from the read ban: infrastructure, planning (session C), and files that only delete. */
const READ_EXEMPT = [
  ...EXEMPT, "src/db/", "src/testers/testers.ts", "src/memory/coach-tools.ts",
  "src/wiring.ts", "src/onboarding/", "src/synthetic/",
  // Planning and schedule still read the old tables (session C moves them)
  "src/planning/", "src/schedule/", "src/tracker/", "src/coach/today.ts",
  "src/coach/week.ts", "src/coach/state.ts", "src/coach/accountability-context.ts",
  // Pauses and person notes serve the planner; their migration is part of session C
  "src/testers/pauses.ts", "src/memory/person.ts",
];

describe("old plan table reads are listed and can only shrink (#465 N14)", () => {
  const readHits = sources("src")
    .filter((file) => !READ_EXEMPT.some((dir) => file.startsWith(dir)))
    .flatMap((file) => {
      const content = readFileSync(file, "utf8");
      const count = (content.match(new RegExp(READ.source, "g")) ?? []).length;
      return count > 0 ? [{ file, count }] : [];
    });

  it("the reads still owed are exactly the ones listed, so the list can only shrink", () => {
    const actual = Object.fromEntries(readHits.map((h) => [h.file, h.count]));
    expect(actual).toEqual(READS_STILL_TO_REMOVE);
  });
});
