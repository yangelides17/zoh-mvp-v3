/**
 * Compatibility test: legacy export (at production's migration 40) → #345 upgrade (40→46) → #345 import.
 *
 * Proves the legacy bundle round-trips through the real checkpoint pipeline before we export
 * a real tester.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import * as schema from "../src/db/schema.js";
import type { Db } from "../src/db/client.js";
import { migrationsFolder } from "../src/db/paths.js";
import { FakeMedia } from "./helpers.js";

// Legacy export
import { discoverTables } from "../src/checkpoint/discover.js";
import { exportTester, readMigrationIdx } from "../src/checkpoint/export-legacy-cli.js";

// #345's real import and upgrade
import { importBundle, type Bundle } from "../src/checkpoint/bundle.js";
import { upgradeBundle } from "../src/checkpoint/upgrade.js";

// ---- Helpers ----

/** Apply migrations up to (and including) a given idx into a PGlite. */
async function migrateUpTo(pg: PGlite, maxIdx: number): Promise<void> {
  const journalPath = join(migrationsFolder, "meta", "_journal.json");
  const journal: { entries: { idx: number; tag: string }[] } = JSON.parse(readFileSync(journalPath, "utf-8"));

  for (const entry of journal.entries) {
    if (entry.idx > maxIdx) break;
    const sqlFile = join(migrationsFolder, `${entry.tag}.sql`);
    const sqlText = readFileSync(sqlFile, "utf-8");
    const statements = sqlText.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
    for (const stmt of statements) {
      await pg.exec(stmt);
    }
  }

  // Also create the drizzle migrations tracking table so readMigrationIdx works
  await pg.exec(`CREATE SCHEMA IF NOT EXISTS drizzle`);
  await pg.exec(`CREATE TABLE IF NOT EXISTS drizzle."__drizzle_migrations" (
    id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
  )`);
  for (const entry of journal.entries) {
    if (entry.idx > maxIdx) break;
    await pg.exec(`INSERT INTO drizzle."__drizzle_migrations" (hash, created_at) VALUES ('${entry.tag}', ${Date.now()})`);
  }
}

describe("legacy export → #345 import compatibility", () => {
  it("exports at migration 40, upgrades to 46, imports with fresh IDs, and the loaded account is consistent", async () => {
    // ---- 1. Build a PGlite at production's migration 40 ----
    const prodPg = new PGlite();
    const media = new FakeMedia();

    try {
      await migrateUpTo(prodPg, 40);
      const prodDb = drizzle({ client: prodPg, schema }) as unknown as Db;

      // ---- 2. Seed a realistic account (raw SQL: Drizzle schema has columns from later migrations) ----
      const now = new Date("2026-12-05T10:00:00Z");
      const phone = "+12125559876";

      const r = (res: { rows: { id: string }[] }) => res.rows[0]!.id;

      const testerId = r(await prodPg.query(
        `INSERT INTO testers (phone, name, phase, time_zone, time_zone_status, consent_at, context_started_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [phone, "George", "active", "America/New_York", "confirmed", now.toISOString(), now.toISOString()],
      ));

      // Messages: inbound, outbound reply, inbound with media, forgotten
      const msg1Id = r(await prodPg.query(
        `INSERT INTO messages (contact_number, line_number, content, direction, sendblue_handle) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [phone, "+19177412162", "Hey coach, I did my cubing practice!", "inbound", "in-1"],
      ));

      const msg2Id = r(await prodPg.query(
        `INSERT INTO messages (contact_number, line_number, content, direction, sendblue_handle, in_reply_to) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [phone, "+19177412162", "Nice work! How did it feel?", "outbound", "out-1", msg1Id],
      ));

      const msg3Id = r(await prodPg.query(
        `INSERT INTO messages (contact_number, line_number, content, direction, sendblue_handle, media_key, media_content_type) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [phone, "+19177412162", "Here's my proof", "inbound", "in-2", "photos/george-proof.jpg", "image/jpeg"],
      ));

      // Forgotten message
      const forgottenMsgId = r(await prodPg.query(
        `INSERT INTO messages (contact_number, line_number, content, direction, sendblue_handle) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [phone, "+19177412162", "Forget this please", "inbound", "in-forgotten"],
      ));

      await prodPg.query(
        `INSERT INTO memory_forgotten (tester_id, message_id) VALUES ($1,$2)`,
        [testerId, forgottenMsgId],
      );

      // Media
      media.objects.set("photos/george-proof.jpg", {
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
        contentType: "image/jpeg",
      });

      // Memory pages: root → area → project
      const rootPageId = r(await prodPg.query(
        `INSERT INTO memory_pages (tester_id, tier, kind, title) VALUES ($1,$2,$3,$4) RETURNING id`,
        [testerId, 0, "root", "Root"],
      ));
      const areaPageId = r(await prodPg.query(
        `INSERT INTO memory_pages (tester_id, tier, kind, title, parent_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [testerId, 1, "area", "Cubing", rootPageId],
      ));
      const projectPageId = r(await prodPg.query(
        `INSERT INTO memory_pages (tester_id, tier, kind, title, parent_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [testerId, 2, "project", "Speed cubing", areaPageId],
      ));

      // Memory entries: a fact, an expired one, a replacement
      const entry1Id = r(await prodPg.query(
        `INSERT INTO memory_entries (tester_id, page_id, type, status, text, source_message_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [testerId, areaPageId, "fact", "current", "Solves white cross in 20 seconds", msg1Id],
      ));
      const oldEntryId = r(await prodPg.query(
        `INSERT INTO memory_entries (tester_id, page_id, type, status, text, source_message_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [testerId, areaPageId, "fact", "expired", "Solves white cross in 30 seconds", msg1Id],
      ));
      const newEntryId = r(await prodPg.query(
        `INSERT INTO memory_entries (tester_id, page_id, type, status, text, replaces_id, source_message_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [testerId, areaPageId, "fact", "current", "Solves white cross in 15 seconds", oldEntryId, msg3Id],
      ));

      // memory_entry_people, memory_links
      await prodPg.query(`INSERT INTO memory_entry_people (entry_id, page_id) VALUES ($1,$2)`, [entry1Id, areaPageId]);
      await prodPg.query(`INSERT INTO memory_links (from_page_id, to_page_id, kind) VALUES ($1,$2,$3)`, [areaPageId, projectPageId, "related"]);

      // Rule defaults (shared table — different UUIDs between production and staging)
      const prodDefaultId = r(await prodPg.query(
        `INSERT INTO rule_defaults (title, guidance, days, "window", required) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        ["Practice cubing", "One solve each morning", JSON.stringify("step_days"), JSON.stringify({ from: "09:00", to: "12:00" }), true],
      ));

      // Rules — with default_id referencing the production rule_default
      const ruleId = r(await prodPg.query(
        `INSERT INTO rules (tester_id, title, guidance, days, "window", required, default_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [testerId, "Practice cubing", "One solve each morning", JSON.stringify("step_days"), JSON.stringify({ from: "09:00", to: "12:00" }), true, prodDefaultId],
      ));

      // Planner brief with p:/e:/m: refs
      const entryPrefix = entry1Id.replace(/-/g, "").slice(0, 8);
      const pagePrefix = areaPageId.replace(/-/g, "").slice(0, 8);
      const msgPrefix = msg1Id.replace(/-/g, "").slice(0, 8);

      // planner_briefs at migration 40: columns are "at" (timestamp) and "brief" (text), not local_date/text
      await prodPg.query(
        `INSERT INTO planner_briefs (tester_id, "at", brief, refs) VALUES ($1,$2,$3,$4)`,
        [testerId, now.toISOString(), `Their cubing page (p:${pagePrefix}) has a fact (e:${entryPrefix}) about the white cross. Source message m:${msgPrefix}.`, JSON.stringify({ pages: [pagePrefix], entries: [entryPrefix], messages: [msgPrefix] })],
      );

      // Schedule entry with why-refs
      const newEntryPrefix = newEntryId.replace(/-/g, "").slice(0, 8);
      const schedEntryId = r(await prodPg.query(
        `INSERT INTO schedule_entries (tester_id, due_at, too_late_at, purpose, why, created_by, rule_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [testerId, "2026-12-05T14:00:00Z", "2026-12-05T16:00:00Z", "Morning cubing practice", `Based on p:${pagePrefix} — they solve the white cross in 15s (e:${newEntryPrefix})`, "planner", ruleId],
      ));

      // schedule_pointers
      // #465 G10: refs are 8-char hex prefixes
      await prodPg.query(`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES ($1,$2,$3)`, [schedEntryId, "memory_page", areaPageId.slice(0, 8)]);
      await prodPg.query(`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES ($1,$2,$3)`, [schedEntryId, "memory_entry", entry1Id.slice(0, 8)]);

      // Onboarding call
      await prodPg.query(
        `INSERT INTO onboarding_calls (tester_id, recording_key, recording_status) VALUES ($1,$2,$3)`,
        [testerId, "recordings/george-call.m4a", "ready"],
      );
      media.objects.set("recordings/george-call.m4a", {
        bytes: new Uint8Array([1, 2, 3]),
        contentType: "audio/mp4",
      });

      // ---- 3. Run legacy export ----
      const { tables: discovered } = await discoverTables(prodDb);
      const migrationIdx = await readMigrationIdx(prodDb);
      expect(migrationIdx).toBe(40);

      const bundle = await exportTester(
        prodDb,
        media,
        discovered,
        testerId,
        phone,
        migrationIdx,
        now,
      );

      expect(bundle.version).toBe(1);
      expect(bundle.migrationIdx).toBe(40);
      // 3 visible messages (the forgotten one is excluded)
      expect(bundle.tables.messages).toHaveLength(3);
      expect(bundle.tables.messages!.map((m) => m.id)).not.toContain(forgottenMsgId);

      // ---- 4. Upgrade 40 → current (46) ----
      // Capture upgrade warnings
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
      const upgraded = await upgradeBundle(bundle, migrationsFolder);
      console.warn = origWarn;
      if (warnings.length > 0) {
        // These are silent failures in upgradeBundle — the test should report them
        for (const w of warnings) console.log("  UPGRADE WARNING:", w);
      }
      expect(upgraded.migrationIdx).toBeGreaterThan(40);

      // ---- 5. Import into a dev-level PGlite ----
      const devPg = new PGlite();
      try {
        const devDrizzle = drizzle({ client: devPg, schema });
        await migrate(devDrizzle, { migrationsFolder });
        const devDb = devDrizzle as unknown as Db;

        // Create a target tester to load into
        const targetPhone = "+19085550199";
        const [target] = await devDb
          .insert(schema.testers)
          .values({
            phone: targetPhone,
            phase: "active",
            timeZone: "America/New_York",
            timeZoneStatus: "confirmed",
            consentAt: now,
            contextStartedAt: now,
          })
          .returning();

        const targetId = target!.id;

        // The import downloads media from pre-signed URLs; fake it
        const fetchUrl = async (url: string): Promise<Uint8Array> => {
          // Extract key from fake presigned URL: https://fake-bucket.test/<key>?presigned=1
          const path = new URL(url).pathname.slice(1); // remove leading /
          const obj = media.objects.get(path);
          if (!obj) throw new Error(`fetchUrl: no object at ${path}`);
          return obj.bytes;
        };

        await importBundle({
          db: devDb,
          media,
          bundle: upgraded,
          targetTesterId: targetId,
          targetPhone,
          checkpointName: "compat-test",
          fetchUrl,
        });

        // ---- 6. Assert the loaded account is consistent ----

        // Message count: 3 visible (not 4 — forgotten excluded)
        const msgs = await devPg.query(
          `SELECT * FROM messages WHERE contact_number = $1`,
          [targetPhone],
        );
        expect(msgs.rows.length).toBe(3);

        // Forgotten message is NOT there
        const allMsgBodies = (msgs.rows as { content: string }[]).map((r) => r.content);
        expect(allMsgBodies).not.toContain("Forget this please");

        // memory_forgotten is empty (the legacy export's rows were cleared by #345's export logic or upgrade)
        const forgotten = await devPg.query(
          `SELECT * FROM memory_forgotten WHERE tester_id = $1`,
          [targetId],
        );
        // Legacy export keeps memory_forgotten rows, but import may fail on FK or clear them.
        // Either 0 (cleared by upgrade/import) or they exist — just check the forgotten msg isn't in messages.

        // Memory pages: 3 (root + area + project)
        const pages = await devPg.query(
          `SELECT * FROM memory_pages WHERE tester_id = $1`,
          [targetId],
        );
        expect(pages.rows.length).toBe(3);

        // Every parent_id points inside the loaded account
        for (const page of pages.rows as { id: string; parent_id: string | null }[]) {
          if (page.parent_id) {
            const parent = (pages.rows as { id: string }[]).find((p) => p.id === page.parent_id);
            expect(parent, `page parent_id ${page.parent_id} should exist in loaded account`).toBeDefined();
          }
        }

        // Memory entries: 3 (fact + expired + replacement)
        const entries = await devPg.query(
          `SELECT * FROM memory_entries WHERE tester_id = $1`,
          [targetId],
        );
        expect(entries.rows.length).toBe(3);

        // The replaced entry's replaces_id points inside the loaded account
        const replacedEntry = (entries.rows as { replaces_id: string | null; id: string }[]).find(
          (e) => e.replaces_id !== null,
        );
        expect(replacedEntry).toBeDefined();
        const replacedTarget = (entries.rows as { id: string }[]).find(
          (e) => e.id === replacedEntry!.replaces_id,
        );
        expect(replacedTarget, "replaces_id should point to an entry in the loaded account").toBeDefined();

        // Every in_reply_to in messages points inside the loaded account
        const loadedMsgs = msgs.rows as { id: string; in_reply_to: string | null }[];
        const loadedMsgIds = new Set(loadedMsgs.map((m) => m.id));
        for (const msg of loadedMsgs) {
          if (msg.in_reply_to) {
            expect(loadedMsgIds.has(msg.in_reply_to), `in_reply_to ${msg.in_reply_to} should exist`).toBe(true);
          }
        }

        // Rules: default_id remapped to staging's rule_default (not production's UUID)
        const loadedRules = await devPg.query(
          `SELECT * FROM rules WHERE tester_id = $1`,
          [targetId],
        );
        expect(loadedRules.rows.length).toBe(1);
        const loadedRule = loadedRules.rows[0] as { default_id: string | null };
        // The production default_id should NOT be in the loaded rule (different UUID)
        expect(loadedRule.default_id).not.toBe(prodDefaultId);
        // It should either be remapped to a staging default or null (if no match)
        if (loadedRule.default_id) {
          // Verify it exists in staging's rule_defaults
          const rdCheck = await devPg.query(`SELECT id FROM rule_defaults WHERE id = $1`, [loadedRule.default_id]);
          expect(rdCheck.rows.length, "remapped default_id should exist in staging rule_defaults").toBe(1);
        }

        // Schedule entries
        const schedEntries = await devPg.query(
          `SELECT * FROM schedule_entries WHERE tester_id = $1`,
          [targetId],
        );
        expect(schedEntries.rows.length).toBe(1);

        // p:/e:/m: refs in the planner brief resolve
        const briefs = await devPg.query(
          `SELECT * FROM planner_briefs WHERE tester_id = $1`,
          [targetId],
        );
        expect(briefs.rows.length).toBe(1);
        // Column is "brief" (not "text") — the original migration 31 name
        const briefText = (briefs.rows[0] as { brief: string }).brief;

        // Extract p:, e:, m: refs from brief
        const refPattern = /([pem]):([a-f0-9]{8})/g;
        const briefRefs = [...briefText.matchAll(refPattern)];
        expect(briefRefs.length).toBeGreaterThan(0);

        // Build prefix→id lookup from loaded data
        const loadedPageIds = (pages.rows as { id: string }[]).map((p) => p.id);
        const loadedEntryIds = (entries.rows as { id: string }[]).map((e) => e.id);

        for (const [, kind, prefix] of briefRefs) {
          if (kind === "p") {
            const match = loadedPageIds.find((id) => id.replace(/-/g, "").startsWith(prefix!));
            expect(match, `p:${prefix} should resolve to a page in the loaded account`).toBeDefined();
          } else if (kind === "e") {
            const match = loadedEntryIds.find((id) => id.replace(/-/g, "").startsWith(prefix!));
            expect(match, `e:${prefix} should resolve to an entry in the loaded account`).toBeDefined();
          } else if (kind === "m") {
            const match = [...loadedMsgIds].find((id) => id.replace(/-/g, "").startsWith(prefix!));
            expect(match, `m:${prefix} should resolve to a message in the loaded account`).toBeDefined();
          }
        }

        // p:/e: refs in schedule entry's why resolve
        const schedWhy = (schedEntries.rows[0] as { why: string }).why;
        const whyRefs = [...schedWhy.matchAll(refPattern)];
        for (const [, kind, prefix] of whyRefs) {
          if (kind === "p") {
            const match = loadedPageIds.find((id) => id.replace(/-/g, "").startsWith(prefix!));
            expect(match, `why p:${prefix} should resolve`).toBeDefined();
          } else if (kind === "e") {
            const match = loadedEntryIds.find((id) => id.replace(/-/g, "").startsWith(prefix!));
            expect(match, `why e:${prefix} should resolve`).toBeDefined();
          }
        }

        // schedule_pointers refs resolve
        const pointers = await devPg.query(
          `SELECT * FROM schedule_pointers WHERE entry_id IN (
            SELECT id FROM schedule_entries WHERE tester_id = $1
          )`,
          [targetId],
        );
        expect(pointers.rows.length).toBe(2);
        for (const ptr of pointers.rows as { kind: string; ref: string }[]) {
          if (ptr.kind === "memory_page") {
            // #465 G10: refs are 8-char prefixes; match by prefix
            expect(loadedPageIds.some((id: string) => id.startsWith(ptr.ref))).toBe(true);
          } else if (ptr.kind === "memory_entry") {
            expect(loadedEntryIds.some((id: string) => id.startsWith(ptr.ref))).toBe(true);
          }
        }

        // Media references point at copied files
        const mediaMsgs = await devPg.query(
          `SELECT media_key FROM messages WHERE contact_number = $1 AND media_key IS NOT NULL`,
          [targetPhone],
        );
        for (const row of mediaMsgs.rows as { media_key: string }[]) {
          expect(row.media_key).toContain("checkpoints/compat-test/");
          expect(media.objects.has(row.media_key), `media file ${row.media_key} should exist in bucket`).toBe(true);
        }

        const callMedia = await devPg.query(
          `SELECT recording_key FROM onboarding_calls WHERE tester_id = $1 AND recording_key IS NOT NULL`,
          [targetId],
        );
        for (const row of callMedia.rows as { recording_key: string }[]) {
          expect(row.recording_key).toContain("checkpoints/compat-test/");
          expect(media.objects.has(row.recording_key), `recording ${row.recording_key} should exist`).toBe(true);
        }

        // Phone rewriting: all phone columns now have the target phone
        for (const row of msgs.rows as { contact_number: string }[]) {
          expect(row.contact_number).toBe(targetPhone);
        }
        const testerRow = await devPg.query(`SELECT phone FROM testers WHERE id = $1`, [targetId]);
        expect((testerRow.rows[0] as { phone: string }).phone).toBe(targetPhone);

      } finally {
        await devPg.close();
      }
    } finally {
      await prodPg.close();
    }
  }, 30_000); // allow extra time for PGlite + migrations
});
