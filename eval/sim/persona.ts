/**
 * The persona model: a Sonnet-powered simulated person who texts ZOH through
 * the real pipeline. Decides what to do at each moment and uses tools to act.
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
  recentReplies: string[];
  conversationSoFar: string;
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
      },
      required: ["transcript"],
    },
  },
  {
    name: "stay_silent",
    description:
      "Do nothing until a specific time. Use this during work, sleep, or when you just don't want to respond yet.",
    input_schema: {
      type: "object" as const,
      properties: {
        until_hhmm: {
          type: "string",
          description: "Time to wake up at (HH:MM in 24h format, e.g. '17:30')",
        },
        reason: {
          type: "string",
          description: "Brief reason (for the log)",
        },
      },
      required: ["until_hhmm"],
    },
  },
  {
    name: "log_truth",
    description:
      "Private journal entry about what ACTUALLY happened (not what you told ZOH). Used for founder review.",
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
  return `You are ${persona.name}, a real person texting a coaching app called ZOH through iMessage. You are NOT an AI — you are simulating a real human being with real feelings, real schedule constraints, and real texting habits.

ABOUT YOU:
${persona.profile}

YOUR TEXTING STYLE:
${persona.style}

RULES:
1. Stay completely in character. Never mention you're an AI or a simulation.
2. Text like a real person — short, messy, with typos when rushed. No formal grammar.
3. Respond to what ZOH says naturally. If ZOH asks a question, answer it (or dodge it like a real person would).
4. Use stay_silent to skip time when you're busy, sleeping, or just not checking your phone.
5. Use log_truth to privately record what actually happened — this is your honest journal, not what you tell ZOH.
6. When sending proof photos, describe what a real workout app screenshot would look like.
7. You can send multiple texts in a row (call send_text multiple times).
8. For the onboarding call response: ZOH will text you a summary of what was discussed. Reply naturally — confirm, add color, be yourself.

IMPORTANT — time awareness:
- You know what time it is. During work (9am-5pm), you're mostly silent.
- You reply to texts within 5-30 minutes when free, but can go hours during work.
- You sleep roughly 11pm to 7:30am.
- You don't text during sleep hours unless something wakes you up.`;
}

// ---- Persona model ----

export interface Persona {
  /** Ask the persona what to do at this moment. Returns actions (may be multiple). */
  decide(turn: PersonaTurn): Promise<PersonaAction[]>;
  usage(): PersonaUsage;
}

export function createPersona(
  apiKey: string,
  profile: PersonaProfile,
  model = "claude-sonnet-4-20250514",
): Persona {
  const client = new Anthropic({ apiKey });
  const totalUsage: PersonaUsage = { input: 0, output: 0 };

  return {
    async decide(turn: PersonaTurn): Promise<PersonaAction[]> {
      const userMessage = `
CURRENT STATE:
- Day ${turn.day} of your coaching journey
- Local time: ${turn.localTime}
- Today's arc: ${turn.arcToday}

${turn.recentReplies.length > 0 ? `NEW MESSAGES FROM ZOH (most recent):\n${turn.recentReplies.join("\n")}` : "No new messages from ZOH."}

CONVERSATION SO FAR TODAY:
${turn.conversationSoFar || "(nothing yet today)"}

What do you do right now? Use the tools to act. You can call multiple tools (e.g. send two texts in a row, or send a text then log_truth). If this isn't a good time to respond, use stay_silent.`;

      const response = await client.messages.create({
        model,
        max_tokens: 1024,
        system: systemPrompt(profile),
        tools: PERSONA_TOOLS,
        messages: [{ role: "user", content: userMessage }],
      });

      totalUsage.input += response.usage.input_tokens;
      totalUsage.output += response.usage.output_tokens;

      const actions: PersonaAction[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const input = block.input as Record<string, unknown>;
        switch (block.name) {
          case "send_text":
            actions.push({ kind: "send_text", text: String(input.text ?? "") });
            break;
          case "send_photo":
            actions.push({
              kind: "send_photo",
              description: String(input.description ?? ""),
              imageKind: (input.kind as ImageKind) ?? "valid_proof",
              text: input.caption ? String(input.caption) : undefined,
            });
            break;
          case "send_voice_note":
            actions.push({
              kind: "send_voice_note",
              transcript: String(input.transcript ?? ""),
            });
            break;
          case "stay_silent":
            actions.push({
              kind: "stay_silent",
              untilHhmm: String(input.until_hhmm ?? ""),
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

      // If the model returned only text (no tool use), treat it as silence
      if (actions.length === 0) {
        actions.push({ kind: "stay_silent", untilHhmm: undefined, details: "No action chosen" });
      }

      return actions;
    },

    usage() {
      return { ...totalUsage };
    },
  };
}
