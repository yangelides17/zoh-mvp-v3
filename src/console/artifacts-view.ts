import { and, eq, isNotNull } from "drizzle-orm";
import { localDate } from "../coach/state.js";
import type { Db } from "../db/client.js";
import { memoryEntries, messages, type Message, type OnboardingCall, type Tester } from "../db/schema.js";
import { messageTime } from "../memory/helpers.js";
import { getCall } from "../onboarding/call.js";

/** #98: one thing sent in their thread with media, by them or by us (#168). */
export interface MediaItem {
  message: Message;
  at: Date;
  day: string;
  stepDay: boolean;
  search: string;
}

/** The Artifacts tab (#324): everything with media, newest first, and their onboarding call once its card is approved. */
export interface ArtifactsData {
  media: MediaItem[];
  call?: OnboardingCall;
  timeZone: string;
}

export async function artifactsData(db: Db, tester: Tester): Promise<ArtifactsData> {
  const sent = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), isNotNull(messages.mediaUrl)));
  const stepDates = new Set(
    (await db.select({ date: memoryEntries.when }).from(memoryEntries).where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step"), isNotNull(memoryEntries.when)))).map((d) => d.date!),
  );
  const media = sent
    .map((message) => {
      const at = messageTime(message);
      const day = localDate(at, tester.timeZone);
      const search = [message.description, message.transcript, message.content].filter(Boolean).join(" ").toLowerCase();
      return { message, at, day, stepDay: stepDates.has(day), search };
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const call = await getCall(db, tester.id);
  return { media, ...(call?.cardApprovedAt ? { call } : {}), timeZone: tester.timeZone };
}
