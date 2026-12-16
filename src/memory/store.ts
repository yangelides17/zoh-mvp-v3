import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  ACCOUNTABILITY_ENTRY_TYPES,
  goals,
  memoryForgotten,
  memoryChanges,
  memoryDaily,
  memoryEntries,
  memoryEntryAccountability,
  memoryEntryPeople,
  memoryEntrySources,
  memoryForgetTopics,
  memoryLinks,
  memoryPages,
  personNotes,
  messages,
  scheduleEntries,
  schedulePointers,
  testers,
  type MemoryChangeKind,
  type MemoryDaily,
  type MemoryEntry,
  type MemoryEntryAccountability,
  type MemoryEntryStatus,
  type MemoryEntryType,
  type MemoryLink,
  type MemoryOrigin,
  type MemoryPage,
  type MemoryPageKind,
  type MemoryPageStatus,
  type MemorySourceKind,
  type Message,
  type Tester,
} from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { memoryStart, sentTime } from "./helpers.js";
import { addDays, zonedTime } from "../time.js";

/**
 * Memory data layer (#250). Every write path is here, with the store-layer checks the
 * spec requires. The database handles type/status pairs, tier range and parent presence;
 * this code handles parent–tier consistency, placement rules and protected pages.
 */

/** Characters of a uuid in a short ref. */
export const REF_LENGTH = 8;
export const pageRef = (id: string) => `p:${id.slice(0, REF_LENGTH)}`;
export const entryRef = (id: string) => `e:${id.slice(0, REF_LENGTH)}`;
export const messageRef = (id: string) => `m:${id.slice(0, REF_LENGTH)}`;

/** Required page kinds — one of each per tester, created by code. */
const REQUIRED_KINDS: MemoryPageKind[] = ["root", "coaching", "people", "places"];

/** Kinds that can't be deleted. */
const PROTECTED_KINDS: MemoryPageKind[] = ["root", "coaching", "people", "places"];

// ─── Changelog (#261) ─────────────────────────────────────────────────

/**
 * Record a change in memory_changes so the planner's sweep can read it.
 * Called from every write function below; covers both nightly and live writes.
 */
export async function recordChange(
  db: Db,
  testerId: string,
  timeZone: string,
  kind: MemoryChangeKind,
  summary: string,
  at: Date,
  refs?: { entryId?: string; pageId?: string },
): Promise<void> {
  const night = localDate(at, timeZone);
  await db.insert(memoryChanges).values({
    testerId,
    night,
    kind,
    entryId: refs?.entryId ?? null,
    pageId: refs?.pageId ?? null,
    summary,
    createdAt: at,
  });
}

/** #302: memory changes for the inspector's timeline. Newest night first. */
export async function getChanges(db: Db, testerId: string, limit = 30): Promise<typeof memoryChanges.$inferSelect[]> {
  return db
    .select()
    .from(memoryChanges)
    .where(eq(memoryChanges.testerId, testerId))
    .orderBy(desc(memoryChanges.night), desc(memoryChanges.createdAt))
    .limit(limit);
}

/** #268: deduplicate other_names on every write path. */
function dedupNames(names: string[]): string[] {
  return [...new Set(names.map((n) => n.trim()).filter(Boolean))];
}

// ─── Refs ───────────────────────────────────────────────────────────────

function prefixOf(ref: string, kind: "p" | "e" | "m"): string | undefined {
  const raw = ref.trim().toLowerCase().replace(new RegExp(`^${kind}:`), "");
  return /^[0-9a-f-]{4,36}$/.test(raw) ? raw : undefined;
}

export async function findPage(db: Db, testerId: string, ref: string): Promise<MemoryPage | undefined> {
  const prefix = prefixOf(ref, "p");
  if (!prefix) return undefined;
  const rows = await db
    .select()
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), sql`${memoryPages.id}::text like ${`${prefix}%`}`))
    .limit(2);
  return rows.length === 1 ? rows[0] : undefined;
}

export async function findEntry(db: Db, testerId: string, ref: string): Promise<MemoryEntry | undefined> {
  const prefix = prefixOf(ref, "e");
  if (!prefix) return undefined;
  const rows = await db
    .select()
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, testerId), sql`${memoryEntries.id}::text like ${`${prefix}%`}`))
    .limit(2);
  return rows.length === 1 ? rows[0] : undefined;
}

export async function findMessage(db: Db, tester: Tester, ref: string): Promise<Message | undefined> {
  const prefix = prefixOf(ref, "m");
  if (!prefix) return undefined;
  const start = memoryStart(tester);
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), sql`${messages.createdAt} >= ${start}`, sql`${messages.id}::text like ${`${prefix}%`}`))
    .limit(2);
  return rows.length === 1 ? rows[0] : undefined;
}

// ─── Pages ──────────────────────────────────────────────────────────────

export async function getPage(db: Db, pageId: string): Promise<MemoryPage | undefined> {
  const [row] = await db.select().from(memoryPages).where(eq(memoryPages.id, pageId)).limit(1);
  return row;
}

export async function getPages(db: Db, testerId: string): Promise<MemoryPage[]> {
  return db.select().from(memoryPages).where(eq(memoryPages.testerId, testerId)).orderBy(asc(memoryPages.tier), asc(memoryPages.title));
}

export async function getPagesByKind(db: Db, testerId: string, kind: MemoryPageKind): Promise<MemoryPage[]> {
  return db
    .select()
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), eq(memoryPages.kind, kind)));
}

export async function getChildren(db: Db, pageId: string): Promise<MemoryPage[]> {
  return db.select().from(memoryPages).where(eq(memoryPages.parentId, pageId)).orderBy(asc(memoryPages.title));
}

/** Store-layer validation for page creation. Returns an error string or null. */
function validatePagePlacement(parent: MemoryPage | undefined, kind: MemoryPageKind, tier: number): string | null {
  if (kind === "root") return null; // root has no parent
  if (!parent) return "Non-root pages must have a parent.";
  // Parent's tier must be tier - 1
  if (parent.tier !== tier - 1) return `Parent tier ${parent.tier} doesn't match child tier ${tier} (must be tier - 1).`;
  // Person pages must sit under People
  if (kind === "person" && parent.kind !== "people") return "Person pages must sit under People.";
  // Place pages must sit under Places
  if (kind === "place" && parent.kind !== "places") return "Place pages must sit under Places.";
  // Goal pages must be tier 2 under an area
  if (kind === "goal" && parent.kind !== "area") return "Goal pages must sit under an area page.";
  return null;
}

export interface CreatePageInput {
  kind: MemoryPageKind;
  title: string;
  about?: string;
  otherNames?: string[];
  status?: MemoryPageStatus;
  goalSlug?: string;
  parentId?: string;
}

type StoreResult<T> = { ok: true; value: T } | { ok: false; error: string };

export async function createPage(
  db: Db,
  testerId: string,
  input: CreatePageInput,
  at: Date,
  changelog?: ChangelogCtx,
): Promise<StoreResult<MemoryPage>> {
  const tier = REQUIRED_KINDS.includes(input.kind) ? (input.kind === "root" ? 0 : 1) : input.kind === "area" || input.kind === "project" ? 1 : 2;
  let parent: MemoryPage | undefined;
  if (input.parentId) {
    parent = await getPage(db, input.parentId);
    if (!parent) return { ok: false, error: "Parent page not found." };
  }
  const err = validatePagePlacement(parent, input.kind, tier);
  if (err) return { ok: false, error: err };

  const [page] = await db
    .insert(memoryPages)
    .values({
      testerId,
      parentId: input.parentId ?? null,
      tier,
      kind: input.kind,
      title: input.title,
      about: input.about ?? "",
      otherNames: dedupNames(input.otherNames ?? []),
      status: input.status ?? "active",
      goalSlug: input.goalSlug,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!page) throw new Error("createPage returned no row");
  // #261: changelog
  if (changelog) {
    await recordChange(db, testerId, changelog.timeZone, "page_created", `${input.kind}: ${input.title}`, at, { pageId: page.id });
  }
  return { ok: true, value: page };
}

export async function updatePage(
  db: Db,
  page: MemoryPage,
  patch: Partial<Pick<MemoryPage, "title" | "about" | "status" | "otherNames">>,
  at: Date,
): Promise<MemoryPage> {
  const fixedPatch = patch.otherNames ? { ...patch, otherNames: dedupNames(patch.otherNames) } : patch;
  const [updated] = await db
    .update(memoryPages)
    .set({ ...fixedPatch, updatedAt: at })
    .where(eq(memoryPages.id, page.id))
    .returning();
  if (!updated) throw new Error("updatePage found no row");
  return updated;
}

/** #444: move a page under another parent, under the same placement rules as creating it there. Its entries and subpages come with it. */
export async function movePage(db: Db, page: MemoryPage, parent: MemoryPage, at: Date, changelog?: ChangelogCtx): Promise<StoreResult<MemoryPage>> {
  if (PROTECTED_KINDS.includes(page.kind)) return { ok: false, error: `Cannot move a ${page.kind} page (protected).` };
  const err = page.testerId !== parent.testerId ? "That parent belongs to someone else." : validatePagePlacement(parent, page.kind, page.tier);
  if (err) return { ok: false, error: err };
  // Cycle check: walk up from the proposed parent — if we meet the page itself, it's a cycle.
  let ancestor: MemoryPage | undefined = parent;
  while (ancestor) {
    if (ancestor.id === page.id) return { ok: false, error: "Moving a page under itself or one of its descendants would create a cycle." };
    ancestor = ancestor.parentId ? await getPage(db, ancestor.parentId) : undefined;
  }
  const [moved] = await db.update(memoryPages).set({ parentId: parent.id, updatedAt: at }).where(eq(memoryPages.id, page.id)).returning();
  if (!moved) throw new Error("movePage found no row");
  if (changelog) {
    await recordChange(db, page.testerId, changelog.timeZone, "corrected", `moved page "${page.title}" under "${parent.title}"`, at, { pageId: page.id });
  }
  return { ok: true, value: moved };
}

/** #444: move an entry, with its history, to another of the tester's pages. Its source and dates are unchanged. */
export async function moveEntry(db: Db, entry: MemoryEntry, target: MemoryPage, at: Date, changelog?: ChangelogCtx): Promise<void> {
  if (entry.testerId !== target.testerId) throw new Error("Cannot move an entry to a page belonging to another tester.");
  const ids = [entry.id, ...(await getReplacesChain(db, entry.id))];
  await db.update(memoryEntries).set({ pageId: target.id, updatedAt: at }).where(inArray(memoryEntries.id, ids));
  if (changelog) {
    await recordChange(db, entry.testerId, changelog.timeZone, "corrected", `moved to ${target.title}: ${entry.text.slice(0, 150)}`, at, { entryId: entry.id, pageId: target.id });
  }
}

export async function deletePage(db: Db, page: MemoryPage): Promise<StoreResult<void>> {
  if (PROTECTED_KINDS.includes(page.kind)) {
    return { ok: false, error: `Cannot delete ${page.kind} page (protected). Delete its entries instead.` };
  }
  // Cascade deletes children, entries and links via FK
  await db.delete(memoryPages).where(eq(memoryPages.id, page.id));
  return { ok: true, value: undefined };
}

/** Create the four required pages (root, Coaching, People, Places) for a tester. */
export async function ensureRequiredPages(
  db: Db,
  tester: Tester,
  at: Date,
): Promise<{ root: MemoryPage; coaching: MemoryPage; people: MemoryPage; places: MemoryPage }> {
  const existing = await db
    .select()
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, tester.id), inArray(memoryPages.kind, REQUIRED_KINDS)));
  const byKind = new Map(existing.map((p) => [p.kind, p]));

  let root = byKind.get("root");
  if (!root) {
    const name = tester.name ?? "The tester";
    const result = await createPage(db, tester.id, { kind: "root", title: `${name}` }, at);
    if (!result.ok) throw new Error(result.error);
    root = result.value;
    root = await updatePage(db, root, { about: `${name} as a whole` }, at);
  }

  let coaching = byKind.get("coaching");
  if (!coaching) {
    const result = await createPage(db, tester.id, { kind: "coaching", title: "Coaching", about: "How they like to be coached", parentId: root.id }, at);
    if (!result.ok) throw new Error(result.error);
    coaching = result.value;
  }

  let people = byKind.get("people");
  if (!people) {
    const result = await createPage(db, tester.id, { kind: "people", title: "People", about: "Everyone in their life", parentId: root.id }, at);
    if (!result.ok) throw new Error(result.error);
    people = result.value;
  }

  let places = byKind.get("places");
  if (!places) {
    const result = await createPage(db, tester.id, { kind: "places", title: "Places", about: "Places that matter to them", parentId: root.id }, at);
    if (!result.ok) throw new Error(result.error);
    places = result.value;
  }

  return { root, coaching, people, places };
}

/** Get the goal page for a tester and goal slug. */
export async function getGoalPage(db: Db, testerId: string, goalSlug: string): Promise<MemoryPage | undefined> {
  const [row] = await db
    .select()
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), eq(memoryPages.kind, "goal"), eq(memoryPages.goalSlug, goalSlug)))
    .limit(1);
  return row;
}

/** Get all goal slugs that have a goal page for this tester. */
export async function getGoalSlugs(db: Db, testerId: string): Promise<string[]> {
  const rows = await db
    .select({ goalSlug: memoryPages.goalSlug })
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), eq(memoryPages.kind, "goal")));
  return rows.flatMap((r) => (r.goalSlug ? [r.goalSlug] : []));
}

// ─── Entries ────────────────────────────────────────────────────────────

export interface CreateEntryInput {
  pageId: string;
  testerId: string;
  type: MemoryEntryType;
  text: string;
  detail?: string;
  when?: string;
  asOf?: string;
  origin?: MemoryOrigin;
  /** Where it came from: one of their texts, or (#284) their onboarding call. Exactly one. */
  sourceMessageId?: string;
  sourceCallId?: string;
  replacesId?: string;
  learnedOn?: string;
  people?: string[]; // person page IDs
  /** #410: result entries: optional structured value. */
  value?: string;
  outOf?: string;
  unit?: string;
}

/** Optional context for recording a changelog row (#261). */
export interface ChangelogCtx {
  timeZone: string;
}

export async function addEntry(db: Db, input: CreateEntryInput, at: Date, changelog?: ChangelogCtx): Promise<MemoryEntry> {
  // #420: accountability kinds (commitment, rhythm, step, log) use open/done/dropped; judgment uses current/expired
  const openTypes = ["todo", "event", "followup", "milestone", "commitment", "rhythm", "step", "log"];
  const status: MemoryEntryStatus = openTypes.includes(input.type) ? "open" : "current";
  const [entry] = await db
    .insert(memoryEntries)
    .values({
      pageId: input.pageId,
      testerId: input.testerId,
      type: input.type,
      status,
      text: input.text,
      detail: input.detail,
      when: input.when,
      asOf: input.asOf,
      origin: input.origin ?? "stated",
      sourceMessageId: input.sourceMessageId,
      sourceCallId: input.sourceCallId,
      replacesId: input.replacesId,
      learnedOn: input.learnedOn,
      value: input.value ?? null,
      outOf: input.outOf ?? null,
      unit: input.unit ?? null,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!entry) throw new Error("addEntry returned no row");
  // Link people
  for (const personPageId of input.people ?? []) {
    await db.insert(memoryEntryPeople).values({ entryId: entry.id, pageId: personPageId }).onConflictDoNothing();
  }
  // Touch the page
  await db.update(memoryPages).set({ updatedAt: at }).where(eq(memoryPages.id, input.pageId));
  // #261: changelog
  if (changelog) {
    const kind = input.replacesId ? "replaced" : "added";
    await recordChange(db, input.testerId, changelog.timeZone, kind, input.text.slice(0, 200), at, { entryId: entry.id, pageId: input.pageId });
  }
  return entry;
}

/** #410: add an extra source row for file, step_day, or design_run citations. */
export async function addEntrySource(
  db: Db,
  entryId: string,
  testerId: string,
  kind: MemorySourceKind,
  refId: string,
  opts?: { pages?: string; note?: string },
): Promise<void> {
  await db.insert(memoryEntrySources).values({
    entryId,
    testerId,
    kind,
    refId,
    pages: opts?.pages ?? null,
    note: opts?.note ?? null,
  });
}

/** #410: get source rows for an entry. */
export async function getEntrySources(db: Db, entryId: string): Promise<(typeof memoryEntrySources.$inferSelect)[]> {
  return db.select().from(memoryEntrySources).where(eq(memoryEntrySources.entryId, entryId));
}

/** #422 fix: batch-load source rows for many entries at once (one query instead of N). */
export async function getEntrySourcesBatch(db: Db, entryIds: string[]): Promise<Map<string, (typeof memoryEntrySources.$inferSelect)[]>> {
  if (entryIds.length === 0) return new Map();
  const rows = await db.select().from(memoryEntrySources).where(inArray(memoryEntrySources.entryId, entryIds));
  const map = new Map<string, (typeof memoryEntrySources.$inferSelect)[]>();
  for (const r of rows) {
    const existing = map.get(r.entryId) ?? [];
    existing.push(r);
    map.set(r.entryId, existing);
  }
  return map;
}

/** Correct an entry in place (the entry was wrong, e.g. "Anna not Ana"). No history kept.
 *  #465 G9: accountability kinds are refused unless `allowAccountability`. */
export async function correctEntry(
  db: Db,
  entry: MemoryEntry,
  patch: { text?: string; detail?: string; when?: string; asOf?: string; people?: string[] },
  at: Date,
  changelog?: ChangelogCtx,
  opts?: { allowAccountability?: boolean },
): Promise<MemoryEntry> {
  if (ACCOUNTABILITY_ENTRY_TYPES.has(entry.type as MemoryEntryType) && !opts?.allowAccountability) {
    throw new Error(`Cannot correct an accountability entry (${entry.type}) through a generic tool.`);
  }
  const updates: Record<string, unknown> = { updatedAt: at };
  if (patch.text !== undefined) updates.text = patch.text;
  if (patch.detail !== undefined) updates.detail = patch.detail;
  if (patch.when !== undefined) updates.when = patch.when;
  if (patch.asOf !== undefined) updates.asOf = patch.asOf;
  const [updated] = await db.update(memoryEntries).set(updates).where(eq(memoryEntries.id, entry.id)).returning();
  if (!updated) throw new Error("correctEntry found no row");
  if (patch.people) {
    await db.delete(memoryEntryPeople).where(eq(memoryEntryPeople.entryId, entry.id));
    for (const pid of patch.people) {
      await db.insert(memoryEntryPeople).values({ entryId: entry.id, pageId: pid }).onConflictDoNothing();
    }
  }
  await db.update(memoryPages).set({ updatedAt: at }).where(eq(memoryPages.id, entry.pageId));
  // #261: changelog
  if (changelog) {
    await recordChange(db, entry.testerId, changelog.timeZone, "corrected", (patch.text ?? entry.text).slice(0, 200), at, { entryId: entry.id, pageId: entry.pageId });
  }
  return updated;
}

/** #334: optional callback when the schedule needs to know about a memory or plan change. */
export interface ScheduleHook {
  onReplace?: (db: Db, testerId: string, oldEntryId: string, newEntryId: string, now: Date) => Promise<void>;
  onClose?: (db: Db, testerId: string, entryId: string, now: Date) => Promise<void>;
  onPlanChange?: (db: Db, testerId: string, now: Date) => Promise<void>;
  /** #442: fires when a commitment, milestone, or rhythm is created, replaced, or closed. Triggers an immediate review run. */
  onAccountabilityChange?: (db: Db, testerId: string, now: Date) => Promise<void>;
}

/** Replace an entry (the world changed). New entry with replaces_id; old one becomes history.
 *  Commitments and rhythms use "expired" (a version change, not an ending — scoped rules stay).
 *  Other open types use "dropped". Knowledge types use "expired".
 *  #465 G9: accountability kinds are refused unless `allowAccountability`. */
export async function replaceEntry(
  db: Db,
  oldEntry: MemoryEntry,
  newInput: Omit<CreateEntryInput, "replacesId">,
  at: Date,
  changelog?: ChangelogCtx,
  scheduleHook?: ScheduleHook,
  opts?: { allowAccountability?: boolean },
): Promise<MemoryEntry> {
  if (ACCOUNTABILITY_ENTRY_TYPES.has(oldEntry.type as MemoryEntryType) && !opts?.allowAccountability) {
    throw new Error(`Cannot replace an accountability entry (${oldEntry.type}) through a generic tool.`);
  }
  // #443: commitment and rhythm version changes use "expired" (history, not an ending).
  // A real end (done/dropped/forgotten) goes through closeEntry, which stops scoped rules.
  const VERSION_CHANGE_TYPES = new Set(["commitment", "rhythm"]);
  const openDroppedTypes = ["todo", "event", "followup", "milestone", "step", "log"];
  const closeStatus = VERSION_CHANGE_TYPES.has(oldEntry.type) ? "expired"
    : openDroppedTypes.includes(oldEntry.type) ? "dropped"
    : "expired";
  await db.update(memoryEntries).set({ status: closeStatus, updatedAt: at }).where(eq(memoryEntries.id, oldEntry.id));
  const newEntry = await addEntry(db, { ...newInput, replacesId: oldEntry.id }, at, changelog);

  // #443: for commitment/rhythm version changes, move everything that points at the old entry.
  if (VERSION_CHANGE_TYPES.has(oldEntry.type)) {
    await migrateReferences(db, oldEntry, newEntry);
  }

  // #334: notify the schedule about the replacement.
  await scheduleHook?.onReplace?.(db, oldEntry.testerId, oldEntry.id, newEntry.id, at);
  // #442: accountability kind changes trigger a review run of the planning pass.
  const ACCOUNTABILITY_CHANGE_TYPES = new Set(["commitment", "milestone", "rhythm"]);
  if (ACCOUNTABILITY_CHANGE_TYPES.has(oldEntry.type)) {
    await scheduleHook?.onAccountabilityChange?.(db, oldEntry.testerId, at);
  }
  // #443: no stopScopedRules on replace — only closeEntry (a real end) stops them.
  return newEntry;
}

/**
 * #443: move all references from the old commitment/rhythm to the new version.
 * Runs inside replaceEntry so the old version's milestones, rhythms, steps, rules
 * and needs all point at the new version.
 */
async function migrateReferences(db: Db, oldEntry: MemoryEntry, newEntry: MemoryEntry): Promise<void> {
  if (oldEntry.type === "commitment") {
    // All commitment_id references (milestones, steps, etc.) — move all, including closed
    // steps, since the commitment_id is useful for history queries.
    await db.update(memoryEntryAccountability)
      .set({ commitmentId: newEntry.id })
      .where(and(eq(memoryEntryAccountability.commitmentId, oldEntry.id)));

    // Rhythms: serves_commitments array
    const { rhythmNeeds: rnTable, silenceNeeds: snTable } = await import("../db/schema.js");
    const rhythmRows = await db.select({ entryId: memoryEntryAccountability.entryId, serves: memoryEntryAccountability.servesCommitments })
      .from(memoryEntryAccountability)
      .where(sql`${oldEntry.id} = ANY(${memoryEntryAccountability.servesCommitments})`);
    for (const r of rhythmRows) {
      const updated = (r.serves ?? []).map((id: string) => id === oldEntry.id ? newEntry.id : id);
      await db.update(memoryEntryAccountability).set({ servesCommitments: updated }).where(eq(memoryEntryAccountability.entryId, r.entryId));
    }

    // Scoped rules
    const { rules } = await import("../db/schema.js");
    await db.update(rules).set({ scope: newEntry.id }).where(eq(rules.scope, oldEntry.id));

    // Silence needs
    await db.update(snTable).set({ commitmentId: newEntry.id }).where(eq(snTable.commitmentId, oldEntry.id));

    // Rhythm needs
    await db.update(rnTable).set({ commitmentId: newEntry.id }).where(eq(rnTable.commitmentId, oldEntry.id));

    // route_version is carried by the caller (changeCommitment) after creating the detail row,
    // since the detail doesn't exist yet at this point.
  }

  if (oldEntry.type === "rhythm") {
    // Rhythm needs: rhythm_id
    const { rhythmNeeds: rnTable } = await import("../db/schema.js");
    await db.update(rnTable).set({ rhythmId: newEntry.id }).where(eq(rnTable.rhythmId, oldEntry.id));

    // Serves_commitments stays on the new version's detail (the coach provides it)
    // Open steps keep their recorded rhythm_version_id (by design — judged against their version)
  }
}


/** Close a dated entry (todo/event/followup): done or dropped.
 *  #465 G9: accountability kinds (commitment, rhythm, step, log, judgment) are refused
 *  unless the caller passes `allowAccountability: true`. */
export async function closeEntry(
  db: Db,
  entry: MemoryEntry,
  status: "done" | "dropped",
  at: Date,
  changelog?: ChangelogCtx,
  scheduleHook?: ScheduleHook,
  opts?: { allowAccountability?: boolean },
): Promise<StoreResult<MemoryEntry>> {
  // #420: step status is derived from its judgment — refuse direct close
  if (entry.type === "step") {
    return { ok: false, error: "Step status is derived from its judgment. Use a judgment entry to change it." };
  }
  // #465 G9: accountability kinds need their own tools; generic callers can't close them.
  if (ACCOUNTABILITY_ENTRY_TYPES.has(entry.type as MemoryEntryType) && !opts?.allowAccountability) {
    return { ok: false, error: `Cannot close an accountability entry (${entry.type}) through a generic tool.` };
  }
  // #420: accountability kinds with open/done/dropped status can also be closed
  const closableTypes = ["todo", "event", "followup", "milestone", "commitment", "rhythm", "log"];
  if (!closableTypes.includes(entry.type)) {
    return { ok: false, error: `Only closable types can be closed, not ${entry.type}.` };
  }
  if (entry.status !== "open" && entry.status !== "paused") {
    return { ok: false, error: `Entry is already ${entry.status}, not open or paused.` };
  }
  const [updated] = await db
    .update(memoryEntries)
    .set({ status, updatedAt: at })
    .where(eq(memoryEntries.id, entry.id))
    .returning();
  if (!updated) throw new Error("closeEntry found no row");
  await db.update(memoryPages).set({ updatedAt: at }).where(eq(memoryPages.id, entry.pageId));
  // #261: changelog
  if (changelog) {
    await recordChange(db, entry.testerId, changelog.timeZone, "closed", `${entry.text.slice(0, 150)} → ${status}`, at, { entryId: entry.id, pageId: entry.pageId });
  }
  // #334: notify the schedule about the close.
  await scheduleHook?.onClose?.(db, entry.testerId, entry.id, at);
  // #442: accountability kind changes trigger a review run.
  if (["commitment", "milestone", "rhythm"].includes(entry.type)) {
    await scheduleHook?.onAccountabilityChange?.(db, entry.testerId, at);
  }
  // #442: stop scoped rules when a commitment ends
  if (entry.type === "commitment") {
    const { stopScopedRules } = await import("../planning/rules.js");
    await stopScopedRules(db, entry.testerId, entry.id, at);
    // #443: cancel pending wake-ups pointing at this commitment, its milestones, or its steps.
    await cancelCommitmentWakeups(db, entry.testerId, entry.id, at);
  }
  return { ok: true, value: updated };
}

/**
 * #443: cancel pending schedule entries whose pointers reference a commitment,
 * any of its milestones, or any of its steps.
 */
async function cancelCommitmentWakeups(db: Db, testerId: string, commitmentId: string, at: Date): Promise<void> {
  // Collect the commitment ref + all milestone and step refs under it
  const refs = new Set<string>();
  refs.add(commitmentId.slice(0, REF_LENGTH));
  const linked = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntryAccountability.commitmentId, commitmentId),
      inArray(memoryEntries.type, ["milestone", "step"]),
    ));
  for (const r of linked) refs.add(r.id.slice(0, REF_LENGTH));

  if (refs.size === 0) return;

  // Find pending entries with pointers matching any of these refs
  const pending = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, testerId), eq(scheduleEntries.status, "pending")));

  const { cancelEntry } = await import("../schedule/store.js");
  for (const entry of pending) {
    const pointers = await db.select().from(schedulePointers).where(eq(schedulePointers.entryId, entry.id));
    const matchesCommitment = pointers.some((p) =>
      p.kind === "memory_entry" && refs.has(p.ref.slice(0, REF_LENGTH)),
    );
    if (matchesCommitment) {
      await cancelEntry(db, entry.id, "commitment ended", "system", at);
    }
  }
}

export async function getEntries(db: Db, pageId: string): Promise<MemoryEntry[]> {
  return db.select().from(memoryEntries).where(eq(memoryEntries.pageId, pageId)).orderBy(asc(memoryEntries.createdAt));
}

export async function getEntriesByTester(db: Db, testerId: string): Promise<MemoryEntry[]> {
  return db.select().from(memoryEntries).where(eq(memoryEntries.testerId, testerId)).orderBy(asc(memoryEntries.createdAt));
}

/** All open dated entries (todo/event/followup) for a tester. */
export async function getOpenDated(db: Db, testerId: string): Promise<(MemoryEntry & { pagePath: string })[]> {
  const entries = await db
    .select()
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.testerId, testerId),
        inArray(memoryEntries.type, ["todo", "event", "followup"]),
        eq(memoryEntries.status, "open"),
      ),
    )
    .orderBy(asc(memoryEntries.when));
  // Resolve page paths for context
  const pageIds = [...new Set(entries.map((e) => e.pageId))];
  const pages = pageIds.length > 0 ? await db.select().from(memoryPages).where(inArray(memoryPages.id, pageIds)) : [];
  const pageMap = new Map(pages.map((p) => [p.id, p]));
  return entries.map((e) => ({ ...e, pagePath: pageMap.get(e.pageId)?.title ?? "unknown" }));
}

/** #410: all open items grouped by urgency (overdue, today, this-week, undated). Includes milestones. */
export async function getOpenItems(db: Db, testerId: string, today: string): Promise<{ overdue: (MemoryEntry & { pagePath: string })[]; today: (MemoryEntry & { pagePath: string })[]; thisWeek: (MemoryEntry & { pagePath: string })[]; undated: (MemoryEntry & { pagePath: string })[] }> {
  const entries = await db
    .select()
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.testerId, testerId),
        inArray(memoryEntries.type, ["todo", "event", "followup", "milestone"]),
        eq(memoryEntries.status, "open"),
      ),
    )
    .orderBy(asc(memoryEntries.when));
  const pageIds = [...new Set(entries.map((e) => e.pageId))];
  const pages = pageIds.length > 0 ? await db.select().from(memoryPages).where(inArray(memoryPages.id, pageIds)) : [];
  const pageMap = new Map(pages.map((p) => [p.id, p]));
  const withPath = entries.map((e) => ({ ...e, pagePath: pageMap.get(e.pageId)?.title ?? "unknown" }));

  const { addDays: add } = await import("../time.js");
  const weekEnd = add(today, 7);
  return {
    overdue: withPath.filter((e) => e.when && e.when < today),
    today: withPath.filter((e) => e.when === today),
    thisWeek: withPath.filter((e) => e.when && e.when > today && e.when <= weekEnd),
    undated: withPath.filter((e) => !e.when),
  };
}

/** #410, #445: what they've logged toward a goal, newest first: logs with their labelled amounts, and any result entries still filed. */
export async function getResults(
  db: Db,
  testerId: string,
  goalSlug: string,
): Promise<{ date: string; kind: "result" | "log"; text: string; source: string }[]> {
  // Get the goal page and its subpages. A goal page made with their first commitment has no slug: its p: ref finds it.
  const byRef = await findPage(db, testerId, goalSlug);
  const goalPage = (await getGoalPage(db, testerId, goalSlug)) ?? (byRef?.kind === "goal" ? byRef : undefined);
  const goalPageIds = goalPage ? [goalPage.id, ...(await getChildren(db, goalPage.id)).map((c) => c.id)] : [];
  if (goalPageIds.length === 0) return [];

  const entries = await db.select().from(memoryEntries)
    .where(and(inArray(memoryEntries.pageId, goalPageIds), or(and(eq(memoryEntries.type, "result"), eq(memoryEntries.status, "current")), eq(memoryEntries.type, "log"))))
    .orderBy(desc(memoryEntries.createdAt));
  const details = await getAccountabilityDetailBatch(db, entries.filter((e) => e.type === "log").map((e) => e.id));

  const results: { date: string; kind: "result" | "log"; text: string; source: string }[] = [];
  for (const e of entries) {
    if (e.type === "log") {
      const d = details.get(e.id);
      const amount = d?.amountLabel ? ` (${[d.amountValue, d.amountLabel].filter(Boolean).join(" ")})` : "";
      // utc-ok: #465 N6 log date fallback PR5
      results.push({ date: d?.logAsOf ?? e.when ?? e.learnedOn ?? e.createdAt.toISOString().slice(0, 10), kind: "log", text: `${e.text}${amount}`, source: entryRef(e.id) });
    } else {
      const val = e.value ? `${e.value}${e.outOf ? `/${e.outOf}` : ""}${e.unit ?? ""}` : "";
      results.push({ date: e.when ?? e.learnedOn ?? "", kind: "result", text: `${e.text}${val ? ` (${val})` : ""}`, source: entryRef(e.id) });
    }
  }
  results.sort((a, b) => b.date.localeCompare(a.date));
  return results.slice(0, 50);
}

/** #410: an entry's replacement chain (history tool). */
export async function getEntryHistory(db: Db, testerId: string, entryId: string): Promise<MemoryEntry[]> {
  const chain = await getReplacesChain(db, entryId);
  if (chain.length === 0) return [];
  return db.select().from(memoryEntries).where(and(eq(memoryEntries.testerId, testerId), inArray(memoryEntries.id, chain))).orderBy(asc(memoryEntries.createdAt));
}

/** People (person pages) linked to an entry. */
export async function getEntryPeople(db: Db, entryId: string): Promise<MemoryPage[]> {
  const links = await db.select().from(memoryEntryPeople).where(eq(memoryEntryPeople.entryId, entryId));
  if (links.length === 0) return [];
  const pageIds = links.map((l) => l.pageId);
  return db.select().from(memoryPages).where(inArray(memoryPages.id, pageIds));
}

/** The full replaces chain of an entry (walking replaces_id backwards). */
export async function getReplacesChain(db: Db, entryId: string): Promise<string[]> {
  const chain: string[] = [];
  let current = entryId;
  const seen = new Set<string>();
  for (;;) {
    const [entry] = await db.select({ id: memoryEntries.id, replacesId: memoryEntries.replacesId }).from(memoryEntries).where(eq(memoryEntries.id, current)).limit(1);
    if (!entry?.replacesId || seen.has(entry.replacesId)) break;
    seen.add(entry.replacesId);
    chain.push(entry.replacesId);
    current = entry.replacesId;
  }
  // Also find entries that replace this one (walk forward)
  const forward: string[] = [];
  current = entryId;
  const seenFwd = new Set<string>();
  for (;;) {
    const [child] = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.replacesId, current)).limit(1);
    if (!child || seenFwd.has(child.id)) break;
    seenFwd.add(child.id);
    forward.push(child.id);
    current = child.id;
  }
  return [...chain, ...forward];
}

/**
 * #307: scrub memory_changes summaries for entries that are about to be deleted.
 * Must be called BEFORE the entry delete (which sets entry_id to null via FK).
 */
export async function scrubChangesForEntries(db: Db, entryIds: string[]): Promise<void> {
  if (!entryIds.length) return;
  await db
    .update(memoryChanges)
    .set({ summary: "(forgotten)" })
    .where(inArray(memoryChanges.entryId, entryIds));
}

/**
 * #307: scrub memory_changes summaries for a page that is about to be deleted.
 * Covers page_created rows (whose summary holds the page title) and any other
 * change row referencing this page. Must be called BEFORE deletePage.
 */
export async function scrubChangesForPage(db: Db, pageId: string): Promise<void> {
  await db
    .update(memoryChanges)
    .set({ summary: "(forgotten)" })
    .where(eq(memoryChanges.pageId, pageId));
}

/**
 * #443: Collects the source message IDs from an entry's replace chain WITHOUT deleting anything.
 * Used by the forget tool to know which messages will be forgotten before any destructive work,
 * so endForgottenCommitmentsAndRhythms can run first (all-or-nothing for quoted yeses).
 */
export async function collectEntryMessageIds(db: Db, entryId: string): Promise<string[]> {
  const allIds = [entryId, ...(await getReplacesChain(db, entryId))];
  const msgIds: string[] = [];
  for (const id of allIds) {
    const [e] = await db.select({ sourceMessageId: memoryEntries.sourceMessageId }).from(memoryEntries).where(eq(memoryEntries.id, id)).limit(1);
    if (e?.sourceMessageId) msgIds.push(e.sourceMessageId);
  }
  return msgIds;
}

/**
 * Deletes an entry with its whole history (what it replaced and what replaced it), as "forget" does. A text it came
 * from is marked forgotten, so the overnight pass never files it again; an entry from the onboarding call (#284) has
 * no text to mark, since the call is filed only once. Returns the texts marked.
 */
export async function deleteEntryWithHistory(db: Db, testerId: string, entryId: string): Promise<string[]> {
  const marked: string[] = [];
  const allIds = [entryId, ...(await getReplacesChain(db, entryId))];
  // #307: scrub change summaries before delete (entry_id becomes null via FK cascade)
  await scrubChangesForEntries(db, allIds);
  for (const id of allIds) {
    const [e] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, id)).limit(1);
    if (e?.sourceMessageId) {
      await db.insert(memoryForgotten).values({ testerId, messageId: e.sourceMessageId }).onConflictDoNothing();
      marked.push(e.sourceMessageId);
    }
    await db.delete(memoryEntries).where(eq(memoryEntries.id, id));
  }
  return marked;
}

// ─── Links ──────────────────────────────────────────────────────────────

export async function addLink(db: Db, fromPageId: string, toPageId: string, kind: "related" | "leads_to"): Promise<void> {
  if (fromPageId === toPageId) return;
  await db.insert(memoryLinks).values({ fromPageId, toPageId, kind }).onConflictDoNothing();
}

export async function getLinks(db: Db, pageId: string): Promise<MemoryLink[]> {
  return db
    .select()
    .from(memoryLinks)
    .where(sql`${memoryLinks.fromPageId} = ${pageId} or ${memoryLinks.toPageId} = ${pageId}`);
}

// ─── Daily summaries ────────────────────────────────────────────────────

export async function writeDaily(
  db: Db,
  testerId: string,
  date: string,
  summary: string,
  sourceMessageIds: string[],
  at: Date,
  metadata?: { atoms: { index: number; disposition: string; text: string; source: string; targetPage?: string; existingRef?: string; citedText?: string; note?: string }[]; counts: { total: number; new: number; partial: number; update: number; held: number } },
): Promise<MemoryDaily> {
  const [row] = await db
    .insert(memoryDaily)
    .values({ testerId, date, summary, sourceMessageIds, metadata: metadata ?? null, createdAt: at, updatedAt: at })
    .onConflictDoUpdate({
      target: [memoryDaily.testerId, memoryDaily.date],
      set: { summary, sourceMessageIds, ...(metadata !== undefined ? { metadata } : {}), updatedAt: at },
    })
    .returning();
  if (!row) throw new Error("writeDaily returned no row");
  return row;
}

export async function getDailies(db: Db, testerId: string, limit = 7): Promise<MemoryDaily[]> {
  return db
    .select()
    .from(memoryDaily)
    .where(eq(memoryDaily.testerId, testerId))
    .orderBy(desc(memoryDaily.date))
    .limit(limit);
}

/** All daily summaries whose source_message_ids include any of the given message IDs. */
export async function getDailiesWithMessages(db: Db, testerId: string, messageIds: string[]): Promise<MemoryDaily[]> {
  if (messageIds.length === 0) return [];
  return db
    .select()
    .from(memoryDaily)
    .where(
      and(
        eq(memoryDaily.testerId, testerId),
        sql`${memoryDaily.sourceMessageIds} && ${sql.raw(`ARRAY[${messageIds.map((id) => `'${id}'`).join(",")}]::text[]`)}`,
      ),
    );
}

export async function updateDailySummary(db: Db, daily: MemoryDaily, summary: string, at: Date): Promise<void> {
  await db.update(memoryDaily).set({ summary, updatedAt: at }).where(eq(memoryDaily.id, daily.id));
}

// ─── Forget topics ──────────────────────────────────────────────────────

export async function addForgetTopic(db: Db, testerId: string, topic: string, at: Date): Promise<void> {
  await db.insert(memoryForgetTopics).values({ testerId, topic, at });
}

export async function getForgetTopics(db: Db, testerId: string): Promise<string[]> {
  const rows = await db.select({ topic: memoryForgetTopics.topic }).from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, testerId));
  return rows.map((r) => r.topic);
}

/** #302: forget topics with their dates, for the inspector's Forget view. */
export async function getForgetTopicsWithDates(db: Db, testerId: string): Promise<{ topic: string; at: Date }[]> {
  return db
    .select({ topic: memoryForgetTopics.topic, at: memoryForgetTopics.at })
    .from(memoryForgetTopics)
    .where(eq(memoryForgetTopics.testerId, testerId))
    .orderBy(desc(memoryForgetTopics.at));
}

export async function clearForgetTopics(db: Db, testerId: string): Promise<void> {
  await db.delete(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, testerId));
}

// ─── Texts on a day ─────────────────────────────────────────────────────

/** All texts (both ways) on one local day, oldest first; forgotten messages excluded. */
export async function textsOn(db: Db, tester: Tester, date: string): Promise<Message[]> {
  // Reuse the v1 implementation — same query, same tables
  const { textsOn } = await import("./helpers.js");
  return textsOn(db, tester, date);
}

/** All message IDs on a local day (both directions), for filling daily source_message_ids. */
export async function allMessageIdsOn(db: Db, tester: Tester, date: string): Promise<string[]> {
  const start = zonedTime(date, "00:00", tester.timeZone);
  const end = zonedTime(addDays(date, 1), "00:00", tester.timeZone);
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), sql`${messages.createdAt} >= ${memoryStart(tester)}`, sql`${sentTime} >= ${start}`, sql`${sentTime} < ${end}`));
  return rows.map((r) => r.id);
}

/** Find the most recent inbound message for a tester, to use as source for notes without a specific text. */
export async function findMessageForSource(db: Db, tester: Tester): Promise<string | undefined> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row?.id;
}

// ─── Bulk delete for rebuild ────────────────────────────────────────────

/** Delete all memory for a tester (for rebuild). Never touches v1 tables. */
export async function deleteMemory(db: Db, testerId: string): Promise<void> {
  // #311: the person notes are rebuilt from memory, so they go with it.
  await db.delete(personNotes).where(eq(personNotes.testerId, testerId));
  await db.delete(memoryLinks).where(
    sql`${memoryLinks.fromPageId} in (select id from memory_pages where tester_id = ${testerId})`,
  );
  await db.delete(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, testerId));
  await db.delete(memoryDaily).where(eq(memoryDaily.testerId, testerId));
  // Entries and entry_people cascade from pages
  await db.delete(memoryPages).where(eq(memoryPages.testerId, testerId));
}

/** Delete memory for rebuild, but keep forget topics and memory_forgotten (#268). */
export async function deleteMemoryKeepForget(db: Db, testerId: string): Promise<void> {
  // #311: the person notes are rebuilt from memory, so they go with it.
  await db.delete(personNotes).where(eq(personNotes.testerId, testerId));
  await db.delete(memoryLinks).where(
    sql`${memoryLinks.fromPageId} in (select id from memory_pages where tester_id = ${testerId})`,
  );
  // Keep memoryForgetTopics (the tester's forget topics survive the rebuild)
  await db.delete(memoryDaily).where(eq(memoryDaily.testerId, testerId));
  // #307: delete stale memory_changes — a rebuilt memory's timeline starts at the rebuild
  await db.delete(memoryChanges).where(eq(memoryChanges.testerId, testerId));
  // Entries and entry_people cascade from pages
  await db.delete(memoryPages).where(eq(memoryPages.testerId, testerId));
}

// ─── Goal lookup ────────────────────────────────────────────────────────

/** Get the goal title from the catalog for prompt fallback. */
export async function getGoalTitle(db: Db, goalSlug: string): Promise<string | undefined> {
  const [row] = await db.select({ title: goals.title }).from(goals).where(eq(goals.slug, goalSlug)).limit(1);
  return row?.title;
}

// ─── #420: Accountability detail CRUD ───────────────────────────────────

export type AccountabilityDetailInput = Omit<MemoryEntryAccountability, "entryId" | "testerId" | "createdAt">;

/** Insert the detail row alongside an accountability entry. */
export async function addAccountabilityDetail(
  db: Db,
  entryId: string,
  testerId: string,
  fields: Partial<AccountabilityDetailInput>,
): Promise<MemoryEntryAccountability> {
  const [row] = await db
    .insert(memoryEntryAccountability)
    .values({ entryId, testerId, ...fields })
    .returning();
  if (!row) throw new Error("addAccountabilityDetail returned no row");
  return row;
}

/** Fetch the detail row for an entry (null if not an accountability kind). */
export async function getAccountabilityDetail(
  db: Db,
  entryId: string,
): Promise<MemoryEntryAccountability | null> {
  const [row] = await db
    .select()
    .from(memoryEntryAccountability)
    .where(eq(memoryEntryAccountability.entryId, entryId))
    .limit(1);
  return row ?? null;
}

/** Batch fetch detail rows for many entries (one query instead of N). */
export async function getAccountabilityDetailBatch(
  db: Db,
  entryIds: string[],
): Promise<Map<string, MemoryEntryAccountability>> {
  if (entryIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(memoryEntryAccountability)
    .where(inArray(memoryEntryAccountability.entryId, entryIds));
  return new Map(rows.map((r) => [r.entryId, r]));
}

/** Update specific fields on a detail row. */
export async function updateAccountabilityDetail(
  db: Db,
  entryId: string,
  patch: Partial<AccountabilityDetailInput>,
): Promise<MemoryEntryAccountability> {
  const [row] = await db
    .update(memoryEntryAccountability)
    .set(patch)
    .where(eq(memoryEntryAccountability.entryId, entryId))
    .returning();
  if (!row) throw new Error(`updateAccountabilityDetail: no row for entry ${entryId}`);
  return row;
}

/**
 * #420: Write a judgment for a step, deriving the step's status in the same operation.
 * Any verdict → step status "done". Replaces any existing current judgment (via replace chain).
 * Atomic: judgment + step status update happen in a single transaction.
 * Returns the new judgment entry.
 */
export async function writeJudgment(
  db: Db,
  opts: {
    stepEntryId: string;
    goalPageId: string;
    testerId: string;
    verdict: string;
    verdictReason: string;
    verdictLogIds?: string[];
    rhythmQuote?: string;
    constraintBreakNotes?: string;
    sourceMessageId?: string;
    judgedBy?: "coach" | "planning_pass";
    /** #465 N25 (DEC-8): how the missed verdict was reached. */
    missedBasis?: "said_no" | "no_word";
    /** #465 N25 (DEC-9): what code showed the judge. */
    judgeEvidence?: string;
  },
  at: Date,
  changelog?: ChangelogCtx,
): Promise<MemoryEntry> {
  const verdict = opts.verdict as MemoryEntryAccountability["verdict"];

  // ── #444 Structural checks (like quoted-yes: code-enforced, not prompt-only) ──

  // 1. kept/partly_kept require at least one log
  if ((verdict === "kept" || verdict === "partly_kept") && (!opts.verdictLogIds || opts.verdictLogIds.length === 0)) {
    throw new Error(`${verdict} requires at least one log (verdictLogIds)`);
  }

  // #465 N25: missed requires a basis (said_no or no_word), never assumed.
  if (verdict === "missed" && !opts.missedBasis) {
    throw new Error("missed requires missed_basis ('said_no' or 'no_word')");
  }
  // #465 N25: said_no must cite at least one log or source message as evidence.
  if (verdict === "missed" && opts.missedBasis === "said_no") {
    if ((!opts.verdictLogIds || opts.verdictLogIds.length === 0) && !opts.sourceMessageId) {
      throw new Error("said_no requires at least one log or source_message citing where they said it");
    }
  }

  const [stepRow] = await db
    .select({ period: memoryEntryAccountability.period, when: memoryEntries.when, rhythmVersionId: memoryEntryAccountability.rhythmVersionId })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(eq(memoryEntryAccountability.entryId, opts.stepEntryId))
    .limit(1);

  // 2. Each log belongs to this tester and is linked to this step, or falls within its period
  //    (the step's day, or any day of its week).
  if (opts.verdictLogIds?.length) {
    const periodStart = stepRow?.when;
    const periodEnd = periodStart && stepRow?.period === "week" ? addDays(periodStart, 6) : periodStart;
    for (const logId of opts.verdictLogIds) {
      const [log] = await db.select({
        testerId: memoryEntries.testerId, stepId: memoryEntryAccountability.stepId, when: memoryEntries.when,
      })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(eq(memoryEntries.id, logId), eq(memoryEntries.type, "log")))
        .limit(1);
      if (!log) throw new Error(`Log ${logId} not found`);
      if (log.testerId !== opts.testerId) throw new Error(`Log ${logId} belongs to another tester`);
      const linkedToStep = log.stepId === opts.stepEntryId;
      const withinPeriod = !!periodStart && !!periodEnd && !!log.when && log.when >= periodStart && log.when <= periodEnd;
      if (!linkedToStep && !withinPeriod) {
        throw new Error(`Log ${logId} is not linked to this step and not within its period`);
      }

      // #465 N19 (DEC-2): a log used to prove one step can't prove another.
      // Re-judging the same step with the same log is fine.
      const [usedByOther] = await db.select({ stepId: memoryEntryAccountability.judgmentStepId })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(
          eq(memoryEntries.type, "judgment"),
          eq(memoryEntries.status, "current"),
          sql`${logId} = ANY(${memoryEntryAccountability.verdictLogIds})`,
          sql`${memoryEntryAccountability.judgmentStepId} != ${opts.stepEntryId}`,
        ))
        .limit(1);
      if (usedByOther) {
        throw new Error(`Log ${logId} is already used to prove step ${usedByOther.stepId?.slice(0, 8)} — one log proves one step only`);
      }
    }
  }

  // 3. A rhythm_quote must appear in the step's rhythm version text. A step with no rhythm has nothing to quote.
  if (opts.rhythmQuote) {
    if (!stepRow?.rhythmVersionId) throw new Error("rhythm_quote given, but this step has no rhythm to quote");
    const [rhythm] = await db.select({ text: memoryEntries.text })
      .from(memoryEntries).where(eq(memoryEntries.id, stepRow.rhythmVersionId)).limit(1);
    const normalize = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
    if (!rhythm || !normalize(rhythm.text).includes(normalize(opts.rhythmQuote))) {
      throw new Error("rhythm_quote is not a substring of the step's rhythm version text");
    }
  }

  // 4. Excused needs a verified rhythm_quote, or a message from the person themselves within a window.
  if (verdict === "excused" && !opts.rhythmQuote) {
    const [msg] = opts.sourceMessageId
      ? await db.select({ direction: messages.direction, sentAt: messages.sentAt, createdAt: messages.createdAt })
          .from(messages)
          .innerJoin(testers, eq(testers.phone, messages.contactNumber))
          .where(and(eq(messages.id, opts.sourceMessageId), eq(testers.id, opts.testerId)))
          .limit(1)
      : [];
    if (msg?.direction !== "inbound") {
      throw new Error("Excused requires either a rhythm_quote (citing the rhythm's exception text) or a source_message from the person");
    }
    // The message must fall within 14 days before the step's period starts to 7 days after it ends.
    if (stepRow?.when) {
      const periodStart = stepRow.when;
      const periodEnd = stepRow.period === "week" ? addDays(periodStart, 6) : periodStart;
      const windowStart = addDays(periodStart, -14);
      const windowEnd = addDays(periodEnd, 7);
      const msgDate = (msg.sentAt ?? msg.createdAt).toISOString().slice(0, 10); // utc-ok: #465 N6 message date PR5
      if (msgDate < windowStart || msgDate > windowEnd) {
        throw new Error(`Excused message is outside the allowed window (${windowStart} to ${windowEnd})`);
      }
    }
  }

  // #465 N25 (DEC-3): refuse "missed" when an unused log fits this commitment's period,
  // unless the judge cites the log as saying the person didn't do it (basis = said_no).
  if (verdict === "missed" && opts.missedBasis !== "said_no") {
    const commitmentId = stepRow
      ? (await db.select({ commitmentId: memoryEntryAccountability.commitmentId })
          .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, opts.stepEntryId)).limit(1))[0]?.commitmentId
      : null;
    if (commitmentId) {
      const periodStart = stepRow?.when;
      const periodEnd = periodStart && stepRow?.period === "week" ? addDays(periodStart, 6) : periodStart;
      if (periodStart && periodEnd) {
        // Find logs for this commitment within the period that aren't used by another step's current judgment
        const candidateLogs = await db.select({ id: memoryEntries.id })
          .from(memoryEntries)
          .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
          .where(and(
            eq(memoryEntries.type, "log"),
            eq(memoryEntries.testerId, opts.testerId),
            sql`(${memoryEntryAccountability.commitmentId} = ${commitmentId} OR ${memoryEntryAccountability.stepId} = ${opts.stepEntryId})`,
            sql`${memoryEntries.when} >= ${periodStart}`,
            sql`${memoryEntries.when} <= ${periodEnd}`,
          ));
        for (const cl of candidateLogs) {
          const [usedByOther] = await db.select({ id: memoryEntries.id })
            .from(memoryEntries)
            .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
            .where(and(
              eq(memoryEntries.type, "judgment"),
              eq(memoryEntries.status, "current"),
              sql`${cl.id} = ANY(${memoryEntryAccountability.verdictLogIds})`,
            ))
            .limit(1);
          if (!usedByOther) {
            throw new Error(`Missed refused: an unused log (${cl.id.slice(0, 8)}) fits this commitment's period — judge it or cite it as saying they didn't do it (missed_basis: said_no)`);
          }
        }
      }
    }
  }

  return db.transaction(async (tx) => {
    // Check if there's an existing current judgment to replace
    const [existingJudgment] = await tx
      .select()
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(
        and(
          eq(memoryEntries.type, "judgment"),
          eq(memoryEntries.status, "current"),
          eq(memoryEntryAccountability.judgmentStepId, opts.stepEntryId),
        ),
      )
      .limit(1);

    // 5. Changing a judgment needs at least one piece of evidence the old one didn't use
    if (existingJudgment) {
      const oldLogIds = new Set(existingJudgment.memory_entry_accountability.verdictLogIds ?? []);
      const oldSourceMsg = existingJudgment.memory_entries.sourceMessageId;
      const newLogs = (opts.verdictLogIds ?? []).filter((id) => !oldLogIds.has(id));
      const newSource = opts.sourceMessageId && opts.sourceMessageId !== oldSourceMsg;
      if (newLogs.length === 0 && !newSource) {
        throw new Error("Changing a judgment requires at least one new piece of evidence (a log or message the old judgment didn't use)");
      }
    }

    const detailFields = {
      judgmentStepId: opts.stepEntryId,
      verdict,
      verdictReason: opts.verdictReason,
      verdictLogIds: opts.verdictLogIds ?? null,
      rhythmQuote: opts.rhythmQuote ?? null,
      constraintBreakNotes: opts.constraintBreakNotes ?? null,
      judgedBy: opts.judgedBy ?? null,
      missedBasis: opts.missedBasis ?? null,
      judgeEvidence: opts.judgeEvidence ?? null,
    };

    let judgmentEntry: MemoryEntry;
    if (existingJudgment) {
      judgmentEntry = await replaceEntry(tx, existingJudgment.memory_entries, {
        pageId: opts.goalPageId,
        testerId: opts.testerId,
        type: "judgment",
        text: `${opts.verdict}: ${opts.verdictReason}`,
        sourceMessageId: opts.sourceMessageId,
      }, at, changelog, undefined, { allowAccountability: true });
      await addAccountabilityDetail(tx, judgmentEntry.id, opts.testerId, detailFields);
    } else {
      judgmentEntry = await addEntry(tx, {
        pageId: opts.goalPageId,
        testerId: opts.testerId,
        type: "judgment",
        text: `${opts.verdict}: ${opts.verdictReason}`,
        sourceMessageId: opts.sourceMessageId,
      }, at, changelog);
      await addAccountabilityDetail(tx, judgmentEntry.id, opts.testerId, detailFields);
    }

    // Derive step status: any verdict → done
    await tx
      .update(memoryEntries)
      .set({ status: "done", updatedAt: at })
      .where(eq(memoryEntries.id, opts.stepEntryId));

    return judgmentEntry;
  });
}

// ─── #420: Replace chain ────────────────────────────────────────────────

/**
 * Walk the replace chain forward from an old entry ID to find the current (latest) version.
 * Entries point backward via replacesId; we walk forward by finding successors.
 */
export async function resolveToCurrentVersion(db: Db, entryId: string): Promise<string> {
  let currentId = entryId;
  for (let i = 0; i < 100; i++) { // safety cap
    const [successor] = await db
      .select({ id: memoryEntries.id })
      .from(memoryEntries)
      .where(eq(memoryEntries.replacesId, currentId))
      .limit(1);
    if (!successor) return currentId;
    currentId = successor.id;
  }
  return currentId;
}

// ─── #420: Rebuild partition by kind ────────────────────────────────────

/**
 * Delete memory for rebuild, keeping accountability kinds and goal pages intact.
 * Knowledge entries are deleted and re-filed from texts. Accountability entries
 * (commitments, milestones, rhythms, steps, logs, judgments) and their goal pages
 * are preserved with their IDs. Linked to-dos are also preserved.
 */
export async function deleteMemoryKeepAccountability(db: Db, testerId: string): Promise<void> {
  // #311: person notes are rebuilt from memory
  await db.delete(personNotes).where(eq(personNotes.testerId, testerId));

  // Delete memory_links (non-accountability; will be re-filed)
  await db.delete(memoryLinks).where(
    sql`${memoryLinks.fromPageId} in (select id from memory_pages where tester_id = ${testerId})`,
  );

  // Delete memory_changes (timeline restarts at rebuild)
  await db.delete(memoryChanges).where(eq(memoryChanges.testerId, testerId));

  // Delete memory_daily (summaries will be re-filed)
  await db.delete(memoryDaily).where(eq(memoryDaily.testerId, testerId));

  // Find entries with detail rows (accountability kinds with structured data)
  const detailEntryIds = new Set(
    (await db
      .select({ entryId: memoryEntryAccountability.entryId })
      .from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.testerId, testerId))
    ).map((r) => r.entryId),
  );

  // Find linked to-dos (to-dos with a commitment link in the detail table)
  const linkedTodoIds = await db
    .select({ entryId: memoryEntryAccountability.entryId })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.testerId, testerId),
        eq(memoryEntries.type, "todo"),
        sql`${memoryEntryAccountability.commitmentId} is not null`,
      ),
    );
  const linkedTodoIdSet = new Set(linkedTodoIds.map((r) => r.entryId));

  // Find goal pages to keep: only those with at least one surviving entry
  // (accountability entries with detail rows, or linked to-dos)
  const goalPages = await db
    .select({ id: memoryPages.id, parentId: memoryPages.parentId })
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), eq(memoryPages.kind, "goal")));
  const allEntries = await db
    .select({ id: memoryEntries.id, type: memoryEntries.type, pageId: memoryEntries.pageId })
    .from(memoryEntries)
    .where(eq(memoryEntries.testerId, testerId));
  const keepPageIds = new Set<string>();
  for (const gp of goalPages) {
    const hasKeptEntry = allEntries.some((e) =>
      e.pageId === gp.id && (
        (ACCOUNTABILITY_ENTRY_TYPES.has(e.type as MemoryEntryType) && detailEntryIds.has(e.id)) ||
        (e.type === "todo" && linkedTodoIdSet.has(e.id)) ||
        (e.type === "milestone" && detailEntryIds.has(e.id))
      ),
    );
    if (hasKeptEntry) keepPageIds.add(gp.id);
  }

  // Keep ancestor pages of kept goal pages (so the tree stays connected)
  const allPages = await db
    .select({ id: memoryPages.id, parentId: memoryPages.parentId, tier: memoryPages.tier })
    .from(memoryPages)
    .where(eq(memoryPages.testerId, testerId));
  const pageMap = new Map(allPages.map((p) => [p.id, p.parentId]));
  for (const gp of goalPages) {
    if (!keepPageIds.has(gp.id)) continue;
    let pid = gp.parentId;
    while (pid && !keepPageIds.has(pid)) {
      keepPageIds.add(pid);
      pid = pageMap.get(pid) ?? null;
    }
  }

  // Decide which entries to delete (allEntries already loaded above)
  const deleteEntryIds: string[] = [];
  for (const e of allEntries) {
    // Keep accountability kinds that have a detail row
    if (ACCOUNTABILITY_ENTRY_TYPES.has(e.type as MemoryEntryType) && detailEntryIds.has(e.id)) continue;
    // Keep linked to-dos
    if (e.type === "todo" && linkedTodoIdSet.has(e.id)) continue;
    // Keep route milestones (milestones with a detail row); legacy milestones without detail rows are knowledge
    if (e.type === "milestone" && detailEntryIds.has(e.id)) continue;
    deleteEntryIds.push(e.id);
  }

  // Delete knowledge entries in batches (entry_people and sources cascade)
  for (let i = 0; i < deleteEntryIds.length; i += 500) {
    const batch = deleteEntryIds.slice(i, i + 500);
    await db.delete(memoryEntries).where(inArray(memoryEntries.id, batch));
  }

  // Delete pages that aren't kept and have no remaining entries
  const pagesWithEntries = new Set(
    (await db
      .select({ pageId: memoryEntries.pageId })
      .from(memoryEntries)
      .where(eq(memoryEntries.testerId, testerId))
    ).map((r) => r.pageId),
  );

  // Delete leaf-first to respect parent FK. Sort by tier descending.
  const pagesToCheck = allPages
    .filter((p) => !keepPageIds.has(p.id))
    .sort((a, b) => b.tier - a.tier);

  const deletedPageIds = new Set<string>();
  for (const p of pagesToCheck) {
    if (!pagesWithEntries.has(p.id)) {
      // Check no child pages remain (excluding pages we already deleted this pass)
      const hasChild = allPages.some((cp) => cp.parentId === p.id && !deletedPageIds.has(cp.id) && (keepPageIds.has(cp.id) || pagesWithEntries.has(cp.id)));
      if (!hasChild) {
        await db.delete(memoryPages).where(eq(memoryPages.id, p.id));
        deletedPageIds.add(p.id);
      }
    }
  }
}
