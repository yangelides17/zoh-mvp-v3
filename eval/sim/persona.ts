/**
 * The persona model: a Claude-powered person who texts ZOH through the real
 * pipeline. Decides what to do at each moment and uses tools to act.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { ImageKind } from "./images.js";

// ---- Types ----

export interface PersonaAction {
  kind: "send_text" | "send_photo" | "send_voice_note" | "stay_silent" | "log_truth";
  text?: string;
  description?: string;
  imageKind?: ImageKind;
  transcript?: string;
  untilHhmm?: string;
  date?: string;
  didIt?: boolean;
  details?: string;
  /** How many minutes until the person checks their phone again after this action. */
  checkPhoneInMinutes?: number;
}

export interface PersonaProfile {
  name: string;
  profile: string;
  style: string;
  arc: { day: number; description: string }[];
}

export interface PersonaTurn {
  day: number;
  localTime: string;
  /** Today's date and weekday, e.g. "2026-12-15 (Monday)". */
  today: string;
  recentReplies: string[];
  conversationSoFar: string;
  /** All previous days' exchanges. */
  conversationHistory: string;
  /** The onboarding call transcript (what was actually said). */
  callTranscript: string;
  /** The person's private journal entries (log_truth). */
  journal: string;
  arcToday: string;
}

interface PersonaUsage {
  input: number;
  output: number;
}

// ---- Tools ----

const PERSONA_TOOLS: Anthropic.Tool[] = [
  {
    name: "send_text",
    description: "Send a text message to ZOH, as yourself.",
    input_schema: {
      type: "object" as const,
      properties: {
        text: { type: "string", description: "The text message to send" },
        check_phone_in_minutes: {
          type: "number",
          description: "How many minutes until you check your phone again (e.g. 2 mid-conversation, 30 if going back to work, 60+ if busy). Defaults to 5.",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "send_photo",
    description:
      "Send a photo to ZOH. For proof photos, describe what a real workout screenshot would show. For unrelated photos, describe what the photo is of.",
    input_schema: {
      type: "object" as const,
      properties: {
        description: {
          type: "string",
          description: "What the photo shows (used to generate a realistic image)",
        },
        kind: {
          type: "string",
          enum: ["valid_proof", "weak_proof", "unrelated"],
          description:
            "valid_proof: clear workout screenshot. weak_proof: blurry/cropped. unrelated: not a workout.",
        },
        caption: {
          type: "string",
          description: "Optional text to send alongside the photo",
        },
        check_phone_in_minutes: {
          type: "number",
          description: "How many minutes until you check your phone again. Defaults to 5.",
        },
      },
      required: ["description", "kind"],
    },
  },
  {
    name: "send_voice_note",
    description: "Send a voice note to ZOH (the transcript is what you'd say).",
    input_schema: {
      type: "object" as const,
      properties: {
        transcript: {
          type: "string",
          description: "What you say in the voice note",
        },
        check_phone_in_minutes: {
          type: "number",
          description: "How many minutes until you check your phone again. Defaults to 5.",
        },
      },
      required: ["transcript"],
    },
  },
  {
    name: "stay_silent",
    description:
      "Do nothing until a specific time, or until the next time you'd naturally check your phone. Use this during work, sleep, or when you just don't want to respond yet.",
    input_schema: {
      type: "object" as const,
      properties: {
        until_hhmm: {
          type: "string",
          description: "Time to check phone again (HH:MM in 24h format, e.g. '17:30'). Leave empty to wait for the next natural check-in (morning, lunch, after work, evening).",
        },
        reason: {
          type: "string",
          description: "Brief reason (for your private log)",
        },
      },
    },
  },
  {
    name: "log_truth",
    description:
      "Private journal entry about what ACTUALLY happened (not what you told ZOH). Used for your own record.",
    input_schema: {
      type: "object" as const,
      properties: {
        date: {
          type: "string",
          description: "Date (YYYY-MM-DD)",
        },
        did_it: {
          type: "boolean",
          description: "Did you actually do the step?",
        },
        details: {
          type: "string",
          description: "What really happened, honest account",
        },
      },
      required: ["date", "did_it", "details"],
    },
  },
];

// ---- System prompt ----

function systemPrompt(persona: PersonaProfile): string {
  return `You are ${persona.name}, a real person texting a coaching app called ZOH through iMessage.

ABOUT YOU:
${persona.profile}

YOUR TEXTING STYLE:
${persona.style}

HOW TO ACT:
1. Stay completely in character. Text like a real person — short, messy, with typos when rushed. No formal grammar.
2. Respond to what ZOH says naturally. If ZOH asks a question, answer it (or dodge it like a real person would).
3. Use stay_silent to skip time when you're busy, sleeping, or just not checking your phone.
4. Use log_truth to privately record what actually happened — this is your honest journal, not what you tell ZOH.
5. You can send multiple texts in a row (call send_text multiple times) — they'll arrive as a burst, like a real person double-texting.
6. When sending proof photos, describe what a real workout app screenshot or photo would look like.
7. Set check_phone_in_minutes on send actions: 2-5 when mid-conversation, 15-30 when heading back to work, 60+ when busy.

TIME AND EVENTS:
- You know what time it is. During work (9am-5pm), you're mostly silent.
- You reply to texts within 5-30 minutes when free, but can go hours during work.
- You sleep roughly 11pm to 7:30am.
- Today's events described in the arc haven't happened yet until you reach the right time of day. Don't report doing something before you'd actually do it.`;
}

// ---- Persona model ----

export interface Persona {
  /** Ask the persona what to do at this moment. Returns actions (may be multiple). */
  decide(turn: PersonaTurn): Promise<PersonaAction[]>;
  usage(): PersonaUsage;
}

const MAX_TOKENS = 4096;

export function createPersona(
  apiKey: string,
  profile: PersonaProfile,
  model = "claude-sonnet-5-5",
): Persona {
  const client = new Anthropic({ apiKey });
  const totalUsage: PersonaUsage = { input: 0, output: 0 };

  return {
    async decide(turn: PersonaTurn): Promise<PersonaAction[]> {
      const historySection = turn.conversationHistory
        ? `\nPREVIOUS DAYS:\n${turn.conversationHistory}`
        : "";
      const callSection = turn.callTranscript
        ? `\nWHAT WAS SAID ON YOUR ONBOARDING CALL:\n${turn.callTranscript}`
        : "";
      const journalSection = turn.journal
        ? `\nYOUR PRIVATE JOURNAL (only you can see this):\n${turn.journal}`
        : "";

      const userMessage = `${historySection}${callSection}${journalSection}

TODAY: ${turn.today}
Local time: ${turn.localTime}
What's happening today: ${turn.arcToday || "(nothing specific planned)"}

${turn.recentReplies.length > 0 ? `NEW MESSAGES FROM ZOH (unread):\n${turn.recentReplies.join("\n")}` : "No new messages from ZOH."}

CONVERSATION SO FAR TODAY:
${turn.conversationSoFar || "(nothing yet today)"}

What do you do right now? Use the tools to act. You can call multiple tools (e.g. send two texts in a row, or send a text then log_truth). If this isn't a good time to respond, use stay_silent.`;

      // Retry up to 3 times on failure (network, API error, cut-off).
      // A failed persona call must never end the whole run.
      let response: Anthropic.Message | undefined;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const r = await client.messages.create({
            model,
            max_tokens: MAX_TOKENS,
            system: systemPrompt(profile),
            tools: PERSONA_TOOLS,
            messages: [{ role: "user", content: userMessage }],
          });
          totalUsage.input += r.usage.input_tokens;
          totalUsage.output += r.usage.output_tokens;
          if (r.stop_reason === "max_tokens" && attempt < 3) {
            console.error(`[persona] Response cut off (attempt ${attempt}/${3}). Retrying.`);
            continue;
          }
          response = r;
          break;
        } catch (err) {
          console.error(`[persona] API call failed (attempt ${attempt}/3): ${err instanceof Error ? err.message : err}`);
          if (attempt === 3) {
            console.error(`[persona] All 3 attempts failed. Treating as silence.`);
            return [{ kind: "stay_silent", details: `API error after 3 attempts: ${err instanceof Error ? err.message : err}` }];
          }
        }
      }
      if (!response) {
        return [{ kind: "stay_silent", details: "No response after retries" }];
      }

      const actions: PersonaAction[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const input = block.input as Record<string, unknown>;
        const checkPhone = typeof input.check_phone_in_minutes === "number" ? input.check_phone_in_minutes : undefined;
        switch (block.name) {
          case "send_text":
            actions.push({ kind: "send_text", text: String(input.text ?? ""), checkPhoneInMinutes: checkPhone });
            break;
          case "send_photo":
            actions.push({
              kind: "send_photo",
              description: String(input.description ?? ""),
              imageKind: (input.kind as ImageKind) ?? "valid_proof",
              text: input.caption ? String(input.caption) : undefined,
              checkPhoneInMinutes: checkPhone,
            });
            break;
          case "send_voice_note":
            actions.push({
              kind: "send_voice_note",
              transcript: String(input.transcript ?? ""),
              checkPhoneInMinutes: checkPhone,
            });
            break;
          case "stay_silent":
            actions.push({
              kind: "stay_silent",
              untilHhmm: input.until_hhmm ? String(input.until_hhmm) : undefined,
              details: input.reason ? String(input.reason) : undefined,
            });
            break;
          case "log_truth":
            actions.push({
              kind: "log_truth",
              date: String(input.date ?? ""),
              didIt: Boolean(input.did_it),
              details: String(input.details ?? ""),
            });
            break;
        }
      }

      // If the model returned only text (no tool use), log it and treat as silence.
      if (actions.length === 0) {
        const textContent = response.content.filter((b) => b.type === "text").map((b) => b.text).join(" ");
        console.error(`[persona] No tool use in response (stop_reason: ${response.stop_reason}). Text: ${textContent.slice(0, 200)}`);
        actions.push({ kind: "stay_silent", untilHhmm: undefined, details: "No action chosen" });
      }

      return actions;
    },

    usage() {
      return { ...totalUsage };
    },
  };
}
