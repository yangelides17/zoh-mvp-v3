import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { allowsEveryone } from "../config.js";
import type { Db } from "../db/client.js";
import { blasts, messages, scheduleEntries, testers, type Blast, type BlastFile, type Tester } from "../db/schema.js";
import { BLAST_FOLDER, type MediaStore } from "../media/storage.js";
import { maskNumber } from "../pipeline/inbound.js";
import { createSendTextEntry } from "../schedule/founder-entries.js";
import { MAY_HAVE_GONE } from "./alerts.js";
import type { SendblueClient } from "../sendblue/client.js";
import { testerNow } from "../testers/clock.js";
import { owns, routeOf, type Routing } from "../testers/env.js";
import { extOf, kindOf } from "./attachments.js";
import { founderTime } from "./requests.js";

/**
 * #435: one text from the founders to many testers (a release newsletter). A blast is a row here plus, per person,
 * an ordinary founder word-for-word schedule entry that names it, so quiet hours, stop and breaks hold it as they
 * hold any founder text. Its files are stored once, in its own folder, and go up to Sendblue once.
 */

/** Files are held in memory on their way up (100 MB each at most). */
export const MAX_BLAST_FILES = 5;
/** Active: they've texted within this long. */
export const ACTIVE_MS = 3 * 24 * 60 * 60_000;

const REF = "blast:";
export const blastRef = (id: string) => `${REF}${id}`;
/** The blast a schedule entry belongs to, if it's a blast's. */
export const blastOf = (ref: string | null | undefined) => (ref?.startsWith(REF) ? ref.slice(REF.length) : undefined);

export const whoIs = (t: Pick<Tester, "name" | "phone">) => `${t.name ?? "Unnamed"} (${maskNumber(t.phone)})`;

export interface Audience {
  to: Tester[];
  /** Who's left out, and why. */
  out: { who: string; why: string }[];
}

export interface AudienceOptions {
  routing: Routing;
  allowedNumbers: readonly string[];
  /** Names and numbers the founders typed; empty: every active tester. */
  named?: string | null;
  now: Date;
}

const digitsOf = (s: string) => s.replace(/\D/g, "");

/**
 * Who a blast goes to. By default every active tester: done onboarding, not stopped, texted in the last 3 days.
 * Named people skip "active" (the founders chose them) but never stop or a number this app doesn't text.
 */
export async function audience(db: Db, opts: AudienceOptions): Promise<Audience> {
  const everyone = await db.select().from(testers).where(isNull(testers.scenario)).orderBy(testers.createdAt);
  const never = (t: Tester): string | undefined =>
    t.stoppedAt
      ? "texted stop"
      : !owns(opts.routing, t.phone, t.route)
        ? `on ${routeOf(opts.routing, t.phone, t.route)}`
        : !allowsEveryone(opts.allowedNumbers) && !opts.allowedNumbers.includes(t.phone)
          ? "not a number this app texts"
          : undefined;
  const result: Audience = { to: [], out: [] };
  const add = (t: Tester, why: string | undefined) => {
    if (why) result.out.push({ who: whoIs(t), why });
    else if (!result.to.some((r) => r.id === t.id)) result.to.push(t);
  };

  const tokens = (opts.named ?? "").split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
  if (tokens.length) {
    for (const token of tokens) {
      const digits = digitsOf(token);
      const byNumber = digits.length >= 4 && !/[a-z]/i.test(token);
      const matches = everyone.filter((t) => {
        if (!byNumber) return (t.name ?? "").trim().toLowerCase() === token.toLowerCase();
        const phone = digitsOf(t.phone);
        return phone === digits || phone === `1${digits}` || (digits.length === 4 && phone.endsWith(digits));
      });
      if (matches.length === 0) result.out.push({ who: token, why: "no tester found" });
      else if (matches.length > 1) result.out.push({ who: token, why: `${matches.length} testers match: use the full number` });
      else add(matches[0]!, never(matches[0]!));
    }
    return result;
  }

  const sentTime = sql<string>`max(coalesce(${messages.sentAt}, ${messages.createdAt}))`;
  const heard = new Map(
    (await db.select({ phone: messages.contactNumber, at: sentTime }).from(messages).where(eq(messages.direction, "inbound")).groupBy(messages.contactNumber)).map((r) => [r.phone, new Date(r.at)]),
  );
  for (const t of everyone) {
    const last = heard.get(t.phone);
    add(
      t,
      never(t) ??
        (t.phase === "call" || t.phase === "onboarding"
          ? "still onboarding"
          : !last
            ? "hasn't texted yet"
            : testerNow(t, opts.now).getTime() - last.getTime() > ACTIVE_MS
              ? `no text from them since ${founderTime(last)}`
              : undefined),
    );
  }
  return result;
}

export interface UploadedFile {
  bytes: Uint8Array;
  contentType: string;
  name: string;
}

/** Why a blast can't be drafted as written, or nothing. */
export function refusal(body: string, files: UploadedFile[], maxChars: number): string | undefined {
  if (!body) return "A blast needs words: say what you're sending.";
  if (body.length > maxChars) return `That's over ${maxChars} characters.`;
  if (files.length > MAX_BLAST_FILES) return `At most ${MAX_BLAST_FILES} files a blast.`;
  const audio = files.find((f) => kindOf(f.contentType, f.name) === "audio");
  if (audio) return `"${audio.name}" is an audio file, which ZOH can't send yet.`;
  return undefined;
}

/** Saves a blast as a draft: its words, and its files in its own folder, each read once so the coach knows what went out. */
export async function draftBlast(
  db: Db,
  deps: { media?: MediaStore; read?: (file: { key: string; contentType: string; name: string }) => Promise<string> },
  input: { author: string; body: string; named: string | null; files: UploadedFile[]; now: Date },
): Promise<Blast> {
  const [row] = await db.insert(blasts).values({ author: input.author, body: input.body, named: input.named, createdAt: input.now }).returning();
  const files: BlastFile[] = [];
  for (const file of input.files) {
    if (!deps.media) throw new Error("files can't be attached here (no bucket set up)");
    const ext = extOf(file.name);
    const key = `${BLAST_FOLDER}${row!.id}/${randomUUID()}${ext ? `.${ext}` : ""}`;
    await deps.media.put(key, file.bytes, file.contentType);
    const account = deps.read ? await deps.read({ key, contentType: file.contentType, name: file.name }) : null;
    files.push({ key, name: file.name, contentType: file.contentType, account: account?.startsWith("Couldn't") ? null : account });
  }
  const [saved] = await db.update(blasts).set({ files }).where(eq(blasts.id, row!.id)).returning();
  return saved!;
}

/** Drops a draft the founders backed out of, and its files. */
export async function cancelBlast(db: Db, media: MediaStore | undefined, id: string): Promise<void> {
  const [gone] = await db.delete(blasts).where(and(eq(blasts.id, id), eq(blasts.status, "draft"))).returning();
  for (const file of gone?.files ?? []) await media?.delete(file.key).catch(() => undefined);
}

export interface SendDeps extends Omit<AudienceOptions, "named" | "now"> {
  media?: MediaStore;
  sendblue?: SendblueClient;
}

/**
 * Sends a drafted blast: its files go up to Sendblue once, then each person gets a word-for-word text on their
 * schedule. A file that can't go up stops the whole blast before anyone is texted: the words may promise it.
 */
export async function sendBlast(db: Db, deps: SendDeps, id: string, now: Date): Promise<{ ok: true; queued: number } | { ok: false; error: string }> {
  // Taken once, so a double click can't send it twice.
  const [blast] = await db.update(blasts).set({ status: "sending" }).where(and(eq(blasts.id, id), eq(blasts.status, "draft"))).returning();
  if (!blast) return { ok: false, error: "That blast was already sent or cancelled." };
  const back = async (error: string) => {
    await db.update(blasts).set({ status: "draft" }).where(eq(blasts.id, id));
    return { ok: false as const, error };
  };
  const { to } = await audience(db, { ...deps, named: blast.named, now });
  if (to.length === 0) return back("There's nobody to send it to.");

  const files: BlastFile[] = [];
  for (const file of blast.files) {
    try {
      const object = await deps.media?.get(file.key);
      if (!object || !deps.sendblue) throw new Error("the file isn't in storage");
      files.push({ ...file, url: await deps.sendblue.uploadFile({ bytes: object.bytes, contentType: file.contentType, name: file.name }) });
    } catch (err) {
      return back(`"${file.name}" couldn't be uploaded (${err instanceof Error ? err.message : String(err)}), so nothing was sent.`);
    }
  }
  // The links are saved before anyone's text is queued: the dispatcher reads them from here.
  await db.update(blasts).set({ files }).where(eq(blasts.id, id));

  const notQueued: string[] = [];
  for (const tester of to) {
    // One person's text failing to queue is theirs alone: the rest still go, and a second send would text them twice.
    const result = await createSendTextEntry(db, { tester, body: blast.body, reason: `Blast from ${blast.author}`, now: testerNow(tester, now), createdByRef: blastRef(id) }).catch((err: unknown) => ({
      error: `couldn't be queued (${err instanceof Error ? err.message : String(err)})`,
    }));
    if (!("entry" in result)) notQueued.push(`${whoIs(tester)}: ${result.error}`);
  }
  await db.update(blasts).set({ status: "sent", sentAt: now, notQueued }).where(eq(blasts.id, id));
  return { ok: true, queued: to.length - notQueued.length };
}

/** A blast's files as uploaded, for the dispatcher. */
export async function blastFiles(db: Db, id: string): Promise<BlastFile[]> {
  const [row] = await db.select({ files: blasts.files }).from(blasts).where(eq(blasts.id, id));
  return row?.files ?? [];
}

export interface BlastLine {
  blast: Blast;
  /** People it was queued for. */
  to: number;
  /** Still to go out (their quiet hours, a break). */
  waiting: number;
  /** Who didn't get it, and why. Empty when all went well. */
  failures: string[];
  /** #494: who may have got it, and what's known. */
  unknown: string[];
}

/** Blasts past the draft, newest first, each with who didn't get it. One cut off mid-send shows too: some people have it. */
export async function blastLines(db: Db, limit = 30): Promise<BlastLine[]> {
  const sent = await db.select().from(blasts).where(ne(blasts.status, "draft")).orderBy(desc(blasts.createdAt)).limit(limit);
  if (sent.length === 0) return [];
  const entries = await db
    .select({ ref: scheduleEntries.createdByRef, status: scheduleEntries.status, outcome: scheduleEntries.outcome, name: testers.name, phone: testers.phone })
    .from(scheduleEntries)
    .innerJoin(testers, eq(testers.id, scheduleEntries.testerId))
    .where(inArray(scheduleEntries.createdByRef, sent.map((b) => blastRef(b.id))));
  const unknown = (e: { status: string; outcome: string | null }) => e.status === "failed" && !!e.outcome?.startsWith(MAY_HAVE_GONE);
  return sent.map((blast) => {
    const mine = entries.filter((e) => e.ref === blastRef(blast.id));
    return {
      blast,
      to: mine.length,
      waiting: mine.filter((e) => e.status === "pending" || e.status === "claimed").length,
      unknown: mine.filter(unknown).map((e) => `${whoIs(e)}${e.outcome!.slice(MAY_HAVE_GONE.length)}`),
      failures: [...blast.notQueued, ...mine.filter((e) => (e.status === "failed" || e.status === "missed") && !unknown(e)).map((e) => `${whoIs(e)}: ${e.outcome ?? "didn't send"}`)],
    };
  });
}
