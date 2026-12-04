import { z } from "zod";
import { APP_ENVS, type AppEnv } from "./testers/env.js";

/** Treat empty strings (common for unset Railway variables) as missing. */
const optionalString = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().trim().optional(),
);

const withDefault = (fallback: string) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().default(fallback),
  );

const intWithDefault = (fallback: number) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().positive().default(fallback),
  );

const boolWithDefault = (fallback: boolean) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z
      .enum(["true", "false", "1", "0"])
      .default(fallback ? "true" : "false")
      .transform((v) => v === "true" || v === "1"),
  );

const phoneList = z.preprocess(
  (v) => (typeof v === "string" ? v : ""),
  z.string().transform((s) =>
    s
      .split(",")
      .map((p) => normalizePhone(p))
      .filter((p) => p.length > 0),
  ),
);

/** ALLOWED_NUMBERS: like phoneList, but "*" means everyone (after launch). */
const allowList = z.preprocess(
  (v) => (typeof v === "string" ? v : ""),
  z.string().transform((s) =>
    s
      .split(",")
      .map((p) => (p.trim() === EVERYONE ? EVERYONE : normalizePhone(p)))
      .filter((p) => p.length > 0),
  ),
);

const envSchema = z.object({
  /** Staging and production (#82): "staging" on the staging app; production otherwise. */
  APP_ENV: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(APP_ENVS).default("production"),
  ),
  /** Dev accounts' "reset" and "jump": on/off. Unset means on for staging, off for production. */
  DEV_COMMANDS: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(["on", "off", "true", "false", "1", "0"]).optional(),
  ),
  PORT: intWithDefault(3000),
  HOST: withDefault("::"),
  LOG_LEVEL: withDefault("info"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  SENDBLUE_BASE_URL: withDefault("https://api.sendblue.com"),
  SENDBLUE_API_KEY_ID: optionalString,
  SENDBLUE_API_KEY_SECRET: optionalString,
  SENDBLUE_NUMBER: optionalString,
  SENDBLUE_WEBHOOK_SECRET: optionalString,
  TYPING_INDICATOR: boolWithDefault(true),
  /** #16: longest a ready reply waits while the tester is typing, in seconds; 0 turns the hold off. */
  TYPING_HOLD_SECONDS: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(0).max(120).default(30),
  ),
  /** #132: seconds a ready reply waits for typing or another text before it goes out (decimals allowed); 0 turns it off. */
  REPLY_GRACE_SECONDS: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().min(0).max(10).default(2.5),
  ),

  ANTHROPIC_API_KEY: optionalString,
  CLAUDE_MODEL: withDefault("claude-sonnet-5-5"),
  CLAUDE_MAX_TOKENS: intWithDefault(400),
  // #312: the step designer's model and effort (Yanni picks between Sonnet at high and Opus at medium at review).
  STEP_DESIGNER_MODEL: withDefault("claude-sonnet-5-5"),
  STEP_DESIGNER_EFFORT: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.enum(["low", "medium", "high"]).default("high")),

  /** Comma-separated E.164 numbers that get replies, or "*" for everyone (launched). */
  ALLOWED_NUMBERS: allowList,
  /** Comma-separated E.164 dev accounts (test users who can text "reset"). */
  DEV_NUMBERS: phoneList,

  BUCKET_ENDPOINT: optionalString,
  BUCKET_NAME: optionalString,
  BUCKET_REGION: withDefault("auto"),
  BUCKET_ACCESS_KEY_ID: optionalString,
  BUCKET_SECRET_ACCESS_KEY: optionalString,
  BUCKET_FORCE_PATH_STYLE: boolWithDefault(false),

  SPEACHES_URL: optionalString,
  SPEACHES_API_KEY: optionalString,
  SPEACHES_MODEL: withDefault("Systran/faster-distil-whisper-small.en"),

  /** #163: Gemini watches videos testers send; without it the coach is told it can't watch them. */
  GEMINI_API_KEY: optionalString,
  GEMINI_MODEL: withDefault("gemini-3.8-flash"),
  /** #282: Gemini transcribes onboarding-call recordings (same key). */
  GEMINI_TRANSCRIBE_MODEL: withDefault("gemini-3.5-transcribe"),

  /** The founder console's one shared password; without it (and the secret) the console stays shut. */
  CONSOLE_PASSWORD: optionalString,
  /** Signs console session cookies. */
  CONSOLE_SESSION_SECRET: optionalString,
  /** Comma-separated names to pick from, once per device. */
  CONSOLE_NAMES: withDefault("Yanni,Stamati"),

  /** Goals a tester can have at once: one focus plus maintenance goals (spec #9, rule 6). */
  GOAL_CAP: intWithDefault(3),
});

export type Env = z.infer<typeof envSchema>;

export interface Config {
  /** Staging and production (#82). */
  appEnv: AppEnv;
  /** Whether dev accounts can text "reset" and "jump" here: off on production unless DEV_COMMANDS turns them on. */
  devCommands: boolean;
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  allowedNumbers: string[];
  devNumbers: string[];
  typingIndicator: boolean;
  /** #16: longest hold while they type, in seconds (0: off). */
  typingHoldSeconds: number;
  /** #132: grace before a ready reply goes out, in seconds (0: off). */
  replyGraceSeconds: number;
  /** Focus plus maintenance goals a tester can have at once. */
  goalCap: number;
  sendblue: {
    baseUrl: string;
    apiKeyId?: string;
    apiKeySecret?: string;
    number?: string;
    webhookSecret?: string;
  };
  claude: {
    apiKey?: string;
    model: string;
    maxTokens: number;
    /** #312: the step designer's model and effort. */
    designerModel: string;
    designerEffort: "low" | "medium" | "high";
  };
  bucket: {
    endpoint?: string;
    name?: string;
    region: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    forcePathStyle: boolean;
  };
  speaches: {
    url?: string;
    apiKey?: string;
    model: string;
  };
  gemini: {
    apiKey?: string;
    model: string;
    /** #282: call recordings. */
    transcribeModel: string;
  };
  console: ConsoleConfig;
}

export interface ConsoleConfig {
  password?: string;
  sessionSecret?: string;
  names: string[];
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Invalid configuration:\n${problems}`);
  }
  const e = parsed.data;
  return {
    appEnv: e.APP_ENV,
    devCommands: e.DEV_COMMANDS === undefined ? e.APP_ENV === "staging" : ["on", "true", "1"].includes(e.DEV_COMMANDS),
    port: e.PORT,
    host: e.HOST,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    allowedNumbers: e.ALLOWED_NUMBERS,
    devNumbers: e.DEV_NUMBERS,
    typingIndicator: e.TYPING_INDICATOR,
    typingHoldSeconds: e.TYPING_HOLD_SECONDS,
    replyGraceSeconds: e.REPLY_GRACE_SECONDS,
    goalCap: e.GOAL_CAP,
    sendblue: {
      baseUrl: e.SENDBLUE_BASE_URL.replace(/\/+$/, ""),
      apiKeyId: e.SENDBLUE_API_KEY_ID,
      apiKeySecret: e.SENDBLUE_API_KEY_SECRET,
      number: e.SENDBLUE_NUMBER ? normalizePhone(e.SENDBLUE_NUMBER) : undefined,
      webhookSecret: e.SENDBLUE_WEBHOOK_SECRET,
    },
    claude: {
      apiKey: e.ANTHROPIC_API_KEY,
      model: e.CLAUDE_MODEL,
      maxTokens: e.CLAUDE_MAX_TOKENS,
      designerModel: e.STEP_DESIGNER_MODEL,
      designerEffort: e.STEP_DESIGNER_EFFORT,
    },
    bucket: {
      endpoint: e.BUCKET_ENDPOINT,
      name: e.BUCKET_NAME,
      region: e.BUCKET_REGION,
      accessKeyId: e.BUCKET_ACCESS_KEY_ID,
      secretAccessKey: e.BUCKET_SECRET_ACCESS_KEY,
      forcePathStyle: e.BUCKET_FORCE_PATH_STYLE,
    },
    speaches: {
      url: e.SPEACHES_URL?.replace(/\/+$/, ""),
      apiKey: e.SPEACHES_API_KEY,
      model: e.SPEACHES_MODEL,
    },
    gemini: { apiKey: e.GEMINI_API_KEY, model: e.GEMINI_MODEL, transcribeModel: e.GEMINI_TRANSCRIBE_MODEL },
    console: {
      password: e.CONSOLE_PASSWORD,
      sessionSecret: e.CONSOLE_SESSION_SECRET,
      names: e.CONSOLE_NAMES.split(",")
        .map((n) => n.trim())
        .filter(Boolean),
    },
  };
}

/** Keep digits and a leading "+"; Sendblue already sends E.164. */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/[^\d]/g, "");
  if (!digits) return "";
  return trimmed.startsWith("+") ? `+${digits}` : digits.length === 10 ? `+1${digits}` : `+${digits}`;
}

/** In ALLOWED_NUMBERS, answers every number (launched); staging still only answers its own dev numbers (#82). */
export const EVERYONE = "*";

/** True when the allowlist is open to everyone. */
export function allowsEveryone(allowed: readonly string[]): boolean {
  return allowed.includes(EVERYONE);
}

/** True when this number gets replies, nudges and memory. */
export function isAllowed(allowed: readonly string[], phone: string): boolean {
  return allowsEveryone(allowed) || allowed.includes(phone);
}

/** Names of settings that are still missing, for /health and startup logs. Never values. */
export function missingSettings(config: Config): string[] {
  const missing: string[] = [];
  if (!config.sendblue.apiKeyId) missing.push("SENDBLUE_API_KEY_ID");
  if (!config.sendblue.apiKeySecret) missing.push("SENDBLUE_API_KEY_SECRET");
  if (!config.sendblue.number) missing.push("SENDBLUE_NUMBER");
  if (!config.sendblue.webhookSecret) missing.push("SENDBLUE_WEBHOOK_SECRET");
  if (!config.claude.apiKey) missing.push("ANTHROPIC_API_KEY");
  if (config.allowedNumbers.length === 0) missing.push("ALLOWED_NUMBERS");
  if (!config.bucket.endpoint || !config.bucket.name || !config.bucket.accessKeyId || !config.bucket.secretAccessKey) {
    missing.push("BUCKET_*");
  }
  if (!config.speaches.url) missing.push("SPEACHES_URL");
  if (!config.gemini.apiKey) missing.push("GEMINI_API_KEY");
  if (!config.console.password || !config.console.sessionSecret) missing.push("CONSOLE_*");
  return missing;
}
