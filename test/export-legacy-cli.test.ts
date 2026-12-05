import { describe, it, expect, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import * as schema from "../src/db/schema.js";
import type { Db } from "../src/db/client.js";
import { migrationsFolder } from "../src/db/paths.js";
import { FakeMedia } from "./helpers.js";
import { discoverTables, checkColumnCoverage } from "../src/checkpoint/discover.js";
import { exportTester, readMigrationIdx, cleanup, parseArgs, type Bundle } from "../src/checkpoint/export-legacy-cli.js";

let db: Db;
let client: PGlite;
let media: FakeMedia;

// One PGlite per file (slow to create), truncated between tests.
let shared: Promise<{ db: Db; client: PGlite }> | undefined;
async function getDb(): Promise<{ db: Db; client: PGlite }> {
  shared ??= (async () => {
    const c = new PGlite();
    const d = drizzle({ client: c, schema });
    await migrate(d, { migrationsFolder });
    return { db: d as unknown as Db, client: c };
  })();
  return shared;
}

beforeEach(async () => {
  const handle = await getDb();
  db = handle.db;
  client = handle.client;
  media = new FakeMedia();
  // Truncate all tester data (goals are seed data, keep them)
  await client.exec(
    "TRUNCATE messages, testers, onboarding_calls, plan_inputs, flags, plans, step_days, nudges, " +
    "schedule_entries, schedule_events, schedule_links, schedule_needs, schedule_pointers, " +
    "planner_briefs, planner_runs, memory_changes, rule_defaults, rules CASCADE",
  );
  // Also truncate memory tables
  await client.exec(
    "TRUNCATE memory_pages, memory_entries, memory_entry_people, memory_links, memory_daily, " +
    "memory_forgotten, memory_forget_topics, coaching_guidance, coaching_changes, " +
    "maintenance_checkins, suggestions, console_messages, pauses, takeaways, jumps CASCADE",
  );
});

/** Seed a tester with some representative data. */
async function seedTester() {
  const now = new Date("2026-12-05T10:00:00Z");

  // Tester
  const [tester] = await db
    .insert(schema.testers)
    .values({
      phone: "+12125551234",
      name: "George",
      phase: "active",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      consentAt: now,
      contextStartedAt: now,
    })
    .returning();

  const testerId = tester!.id;
  const phone = tester!.phone;

  // Messages (phone-keyed)
  const [msg1] = await db
    .insert(schema.messages)
    .values({
      contactNumber: phone,
      lineNumber: "+19177412162",
      content: "Hey coach!",
      direction: "inbound",
      sendblueHandle: "in-1",
    })
    .returning();

  const [msg2] = await db
    .insert(schema.messages)
    .values({
      contactNumber: phone,
      lineNumber: "+19177412162",
      content: "Here is my proof",
      direction: "inbound",
      sendblueHandle: "in-2",
      mediaKey: "photos/george-proof.jpg",
    })
    .returning();

  // Put a fake media file
  media.objects.set("photos/george-proof.jpg", {
    bytes: new Uint8Array([0xff, 0xd8, 0xff]),
    contentType: "image/jpeg",
  });

  // Memory pages: need a root page first (tier 0, kind root, no parent)
  const [rootPage] = await db
    .insert(schema.memoryPages)
    .values({ testerId, tier: 0, kind: "root", title: "Root" })
    .returning();

  const [page1] = await db
    .insert(schema.memoryPages)
    .values({ testerId, tier: 1, kind: "area", title: "Rubik's cube", parentId: rootPage!.id })
    .returning();

  const [page2] = await db
    .insert(schema.memoryPages)
    .values({ testerId, tier: 1, kind: "project", title: "Schedule", parentId: rootPage!.id })
    .returning();

  const [entry1] = await db
    .insert(schema.memoryEntries)
    .values({
      testerId,
      pageId: page1!.id,
      type: "fact",
      status: "current",
      text: "Solves white cross in 20 seconds",
      sourceMessageId: msg1!.id,
    })
    .returning();

  // memory_entry_people (child of memory_entries): links an entry to a person page
  // In this test we use page1 as the person reference
  await db.insert(schema.memoryEntryPeople).values({
    entryId: entry1!.id,
    pageId: page1!.id,
  });

  // memory_links (child of memory_pages)
  await db.insert(schema.memoryLinks).values({
    fromPageId: page1!.id,
    toPageId: page2!.id,
    kind: "related",
  });

  // Schedule entries + children
  const [rule] = await db
    .insert(schema.rules)
    .values({
      testerId,
      title: "Practice cubing",
      guidance: "Solve one cube each morning",
      days: "step_days",
      window: { from: "09:00", to: "12:00" },
      required: true,
    })
    .returning();

  const dueAt = new Date("2026-12-05T14:00:00Z");
  const tooLateAt = new Date("2026-12-05T16:00:00Z");

  const [schedEntry] = await db
    .insert(schema.scheduleEntries)
    .values({
      testerId,
      dueAt,
      tooLateAt,
      purpose: "Practice cubing",
      why: "Builds consistency",
      createdBy: "planner",
    })
    .returning();

  // A second schedule entry (needed for schedule_links.otherId)
  const [schedEntry2] = await db
    .insert(schema.scheduleEntries)
    .values({
      testerId,
      dueAt: new Date("2026-12-05T15:00:00Z"),
      tooLateAt: new Date("2026-12-05T17:00:00Z"),
      purpose: "Review cubing",
      why: "Follow up on practice",
      createdBy: "planner",
    })
    .returning();

  // schedule_pointers (child of schedule_entries)
  await db.insert(schema.schedulePointers).values({
    entryId: schedEntry!.id,
    kind: "goal",
    ref: "cubing",
  });

  // schedule_links (child of schedule_entries)
  await db.insert(schema.scheduleLinks).values({
    entryId: schedEntry!.id,
    otherId: schedEntry2!.id,
    kind: "follows",
  });

  // schedule_events (child of schedule_entries)
  await db.insert(schema.scheduleEvents).values({
    entryId: schedEntry!.id,
    kind: "created",
    ruleId: rule!.id,
    at: now,
    by: "planner",
  });

  // Console message (tester_id table, with media_key)
  await db.insert(schema.consoleMessages).values({
    testerId,
    kind: "alert",
    body: "Test alert",
    eventKey: `test_alert_${testerId}`,
  });

  // Onboarding call with recording
  await db.insert(schema.onboardingCalls).values({
    testerId,
    recordingKey: "recordings/george-call.m4a",
    recordingStatus: "ready",
  });

  media.objects.set("recordings/george-call.m4a", {
    bytes: new Uint8Array([1, 2, 3, 4]),
    contentType: "audio/mp4",
  });

  // A forgotten message (should be excluded)
  const [forgottenMsg] = await db
    .insert(schema.messages)
    .values({
      contactNumber: phone,
      lineNumber: "+19177412162",
      content: "Forget this one",
      direction: "inbound",
      sendblueHandle: "in-forgotten",
    })
    .returning();

  await db.insert(schema.memoryForgotten).values({
    testerId,
    messageId: forgottenMsg!.id,
  });

  return { testerId, phone, messageIds: [msg1!.id, msg2!.id], forgottenMsgId: forgottenMsg!.id };
}

describe("export-cli", () => {
  describe("parseArgs", () => {
    it("parses --tester and --consent", () => {
      const args = parseArgs(["node", "cli.js", "--tester", "1234", "--consent", "agreed Dec 5"]);
      expect(args).toEqual({ tester: "1234", consent: "agreed Dec 5", cleanup: false });
    });

    it("parses --cleanup", () => {
      const args = parseArgs(["node", "cli.js", "--cleanup"]);
      expect(args).toEqual({ tester: undefined, consent: undefined, cleanup: true });
    });

    it("returns undefined for missing flags", () => {
      const args = parseArgs(["node", "cli.js"]);
      expect(args.tester).toBeUndefined();
      expect(args.consent).toBeUndefined();
    });
  });

  describe("discoverTables", () => {
    it("finds tester_id tables, phone-keyed tables, and FK children", async () => {
      const { tables, skipped } = await discoverTables(db);
      const names = tables.map((t) => t.tableName);

      // tester_id tables
      expect(names).toContain("testers");
      expect(names).toContain("plans");
      expect(names).toContain("memory_pages");
      expect(names).toContain("schedule_entries");
      expect(names).toContain("rules");
      expect(names).toContain("onboarding_calls");

      // phone-keyed
      expect(names).toContain("messages");
      const msgTable = tables.find((t) => t.tableName === "messages");
      expect(msgTable?.kind).toBe("phone_keyed");

      // child tables
      expect(names).toContain("memory_entry_people");
      expect(names).toContain("memory_links");
      expect(names).toContain("schedule_pointers");
      expect(names).toContain("schedule_links");
      expect(names).toContain("schedule_events");
      for (const child of ["memory_entry_people", "memory_links", "schedule_pointers", "schedule_links", "schedule_events"]) {
        expect(tables.find((t) => t.tableName === child)?.kind).toBe("child");
      }

      // Shared tables NOT included
      expect(names).not.toContain("goals");
      expect(names).not.toContain("rule_defaults");

      // Tables not yet in the DB are skipped (list depends on schema version)
      for (const s of skipped) {
        expect(names, `skipped table "${s}" should not be discovered`).not.toContain(s);
      }
    });
  });

  describe("checkColumnCoverage", () => {
    it("passes for the current schema", async () => {
      const { tables } = await discoverTables(db);
      const names = new Set(tables.map((t) => t.tableName));
      await expect(checkColumnCoverage(db, names)).resolves.toBeUndefined();
    });
  });

  describe("readMigrationIdx", () => {
    it("returns the index of the last applied migration", async () => {
      const idx = await readMigrationIdx(db);
      // The exact number depends on the schema version; just check it's a reasonable positive number
      expect(idx).toBeGreaterThanOrEqual(40);
    });
  });

  describe("exportTester", () => {
    it("exports a valid bundle with all tester data", async () => {
      const { testerId, phone, messageIds } = await seedTester();
      const { tables: discovered } = await discoverTables(db);
      const migrationIdx = await readMigrationIdx(db);
      const takenAt = new Date("2026-12-05T10:00:00Z");

      const bundle = await exportTester(db, media, discovered, testerId, phone, migrationIdx, takenAt);

      // Bundle format
      expect(bundle.version).toBe(1);
      expect(bundle.migrationIdx).toBeGreaterThanOrEqual(40);
      expect(bundle.sourcePhone).toBe(phone);
      expect(bundle.takenAt).toBe(takenAt.toISOString());

      // Tester row
      expect(bundle.tables.testers).toHaveLength(1);
      expect(bundle.tables.testers![0]!.name).toBe("George");

      // Messages (phone-keyed): 2 visible, 1 forgotten excluded
      expect(bundle.tables.messages).toHaveLength(2);
      const bundleMsgIds = bundle.tables.messages!.map((m) => m.id);
      expect(bundleMsgIds).toContain(messageIds[0]);
      expect(bundleMsgIds).toContain(messageIds[1]);

      // Memory pages (root + 2 children)
      expect(bundle.tables.memory_pages).toHaveLength(3);

      // Memory entries
      expect(bundle.tables.memory_entries).toHaveLength(1);

      // Child tables
      expect(bundle.tables.memory_entry_people).toHaveLength(1);
      expect(bundle.tables.memory_links).toHaveLength(1);
      expect(bundle.tables.schedule_pointers).toHaveLength(1);
      expect(bundle.tables.schedule_links).toHaveLength(1);
      expect(bundle.tables.schedule_events).toHaveLength(1);

      // Schedule entries (2: one for cubing, one for review)
      expect(bundle.tables.schedule_entries).toHaveLength(2);

      // Rules
      expect(bundle.tables.rules).toHaveLength(1);

      // Console messages
      expect(bundle.tables.console_messages).toHaveLength(1);

      // Onboarding calls
      expect(bundle.tables.onboarding_calls).toHaveLength(1);

      // Memory forgotten rows are cleared (their FK targets are excluded)
      expect(bundle.tables.memory_forgotten).toHaveLength(0);
    });

    it("excludes forgotten messages from the messages table", async () => {
      const { testerId, phone, forgottenMsgId } = await seedTester();
      const { tables: discovered } = await discoverTables(db);
      const migrationIdx = await readMigrationIdx(db);

      const bundle = await exportTester(db, media, discovered, testerId, phone, migrationIdx, new Date());

      const bundleMsgIds = bundle.tables.messages!.map((m) => m.id);
      expect(bundleMsgIds).not.toContain(forgottenMsgId);
    });

    it("includes pre-signed URLs for media files", async () => {
      const { testerId, phone } = await seedTester();
      const { tables: discovered } = await discoverTables(db);
      const migrationIdx = await readMigrationIdx(db);

      const bundle = await exportTester(db, media, discovered, testerId, phone, migrationIdx, new Date());

      // Two media files: the photo proof and the call recording
      expect(Object.keys(bundle.media)).toHaveLength(2);
      expect(bundle.media["photos/george-proof.jpg"]).toBeDefined();
      expect(bundle.media["photos/george-proof.jpg"]!.url).toContain("presigned=1");
      expect(bundle.media["photos/george-proof.jpg"]!.contentType).toBe("image/jpeg");
      expect(bundle.media["recordings/george-call.m4a"]).toBeDefined();
      expect(bundle.media["recordings/george-call.m4a"]!.url).toContain("presigned=1");
    });

    it("does not include shared tables (goals, rule_defaults)", async () => {
      const { testerId, phone } = await seedTester();
      const { tables: discovered } = await discoverTables(db);
      const migrationIdx = await readMigrationIdx(db);

      const bundle = await exportTester(db, media, discovered, testerId, phone, migrationIdx, new Date());

      expect(bundle.tables.goals).toBeUndefined();
      expect(bundle.tables.rule_defaults).toBeUndefined();
    });

    it("does not write to the database", async () => {
      const { testerId, phone } = await seedTester();
      const { tables: discovered } = await discoverTables(db);
      const migrationIdx = await readMigrationIdx(db);

      // Count rows before
      const before = await client.query("SELECT COUNT(*)::int AS n FROM messages");
      const beforeTesters = await client.query("SELECT COUNT(*)::int AS n FROM testers");

      await exportTester(db, media, discovered, testerId, phone, migrationIdx, new Date());

      // Count rows after — must be identical
      const after = await client.query("SELECT COUNT(*)::int AS n FROM messages");
      const afterTesters = await client.query("SELECT COUNT(*)::int AS n FROM testers");

      expect(after.rows[0]).toEqual(before.rows[0]);
      expect(afterTesters.rows[0]).toEqual(beforeTesters.rows[0]);
    });
  });

  describe("bundle re-inserts into fresh PGlite", () => {
    it("all exported rows insert cleanly at the same schema version", async () => {
      const { testerId, phone } = await seedTester();
      const { tables: discovered } = await discoverTables(db);
      const migrationIdx = await readMigrationIdx(db);

      const bundle = await exportTester(db, media, discovered, testerId, phone, migrationIdx, new Date());

      // Create a fresh PGlite and migrate to the same version
      const fresh = new PGlite();
      try {
        const freshDb = drizzle({ client: fresh, schema });
        await migrate(freshDb, { migrationsFolder });

        // Insert all bundle rows in dependency order.
        // testers first (the row itself), then tester_id tables, phone-keyed, then children.
        const INSERT_ORDER = [
          "testers",
          "messages",
          "onboarding_calls",
          "plans",
          "plan_inputs",
          "tester_goals",
          "suggestions",
          "console_messages",
          "coaching_guidance",
          "coaching_changes",
          "flags",
          "pauses",
          "step_days",
          "maintenance_checkins",
          "takeaways",
          "nudges",
          "memory_forgotten",
          "memory_pages",
          "memory_entries",
          "memory_daily",
          "memory_forget_topics",
          "memory_changes",
          "jumps",
          "rules",
          "schedule_entries",
          "schedule_needs",
          "planner_briefs",
          "planner_runs",
          // child tables
          "memory_entry_people",
          "memory_links",
          "schedule_pointers",
          "schedule_links",
          "schedule_events",
        ];

        // Build set of message IDs in the bundle (forgotten messages excluded)
        const bundleMessageIds = new Set((bundle.tables.messages ?? []).map((m) => m.id as string));

        for (const tableName of INSERT_ORDER) {
          let rows = bundle.tables[tableName];
          if (!rows || rows.length === 0) continue;

          // memory_forgotten references messages excluded from the bundle;
          // skip those rows so FK constraints pass (import handles this in #345)
          if (tableName === "memory_forgotten") {
            rows = rows.filter((r) => bundleMessageIds.has(r.messageId as string));
          }

          for (const row of rows) {
            // Convert camelCase back to snake_case for raw SQL
            const snakeRow: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(row)) {
              snakeRow[key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = value;
            }

            // text[] columns: PGlite returns JS arrays, need Postgres array literal for re-insert
            const TEXT_ARRAY_COLS = new Set(["other_names", "source_message_ids"]);
            // JSONB columns: PGlite deserializes them, need JSON.stringify for re-insert
            const JSONB_COLS = new Set([
              "days", "window", "extra_notes", "plan_changes", "timings", "raw",
              "draft_input", "suggested", "box", "touched", "refs", "rejected",
              "plan_questions", "declined",
            ]);

            const columns = Object.keys(snakeRow);
            const placeholders = columns.map((_, i) => `$${i + 1}`);
            const values = columns.map((c) => {
              const v = snakeRow[c];
              if (v === null || v === undefined) return v;
              if (Array.isArray(v) && TEXT_ARRAY_COLS.has(c)) {
                if (v.length === 0) return "{}";
                return `{${v.map((s: string) => `"${String(s).replace(/"/g, '\\"')}"`).join(",")}}`;
              }
              // JSONB columns: always stringify (even strings like "step_days")
              if (JSONB_COLS.has(c)) return JSON.stringify(v);
              if (typeof v === "object" && !(v instanceof Date)) return JSON.stringify(v);
              return v;
            });

            await fresh.query(
              `INSERT INTO "${tableName}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${placeholders.join(", ")})`,
              values as unknown[],
            );
          }
        }

        // Verify: read back and check counts match
        for (const tableName of INSERT_ORDER) {
          const original = bundle.tables[tableName];
          if (!original || original.length === 0) continue;
          // memory_forgotten: some rows skipped because their message was excluded
          if (tableName === "memory_forgotten") continue;
          const result = await fresh.query(`SELECT COUNT(*)::int AS n FROM "${tableName}"`);
          expect((result.rows[0] as { n: number }).n, `${tableName} row count`).toBe(original.length);
        }
      } finally {
        await fresh.close();
      }
    });
  });

  describe("cleanup", () => {
    it("deletes exports older than 24h, keeps recent ones", async () => {
      // "Old" export (yesterday)
      const yesterday = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const oldName = `exports/export-1234-${yesterday.toISOString().slice(0, 10)}.json`;
      media.objects.set(oldName, { bytes: new Uint8Array([1]), contentType: "application/json" });

      // "Recent" export (today)
      const today = new Date();
      const newName = `exports/export-1234-${today.toISOString().slice(0, 10)}.json`;
      media.objects.set(newName, { bytes: new Uint8Array([2]), contentType: "application/json" });

      await cleanup(media);

      expect(media.objects.has(oldName)).toBe(false);
      expect(media.objects.has(newName)).toBe(true);
    });
  });
});
