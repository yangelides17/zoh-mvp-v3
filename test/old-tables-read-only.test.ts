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
};

/** Still to remove in 5b (each line here is work owed, and comes off as it's done). */
const STILL_TO_REMOVE: Record<string, number> = {
  // proof_unclear, save_reflection, save_takeaway and mark_agreed still write step days and takeaways (founder decision pending).
  "src/coach/tools.ts": 4,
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
