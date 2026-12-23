import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { routingOf, type Logger, type PipelineDeps } from "./pipeline/inbound.js";
import { resumeUnanswered } from "./pipeline/resume.js";
import { TaskQueue } from "./pipeline/task-queue.js";
import type { ConsoleConfig } from "./config.js";
import type { ConsoleCoach } from "./console/chat.js";
import { safeError } from "./errors.js";
import { consoleRoutes, type OnboardingDeps } from "./routes/console.js";
import { healthRoutes, type HealthRouteOptions } from "./routes/health.js";
import { webhookRoutes } from "./routes/webhook.js";
import { xrayRoutes } from "./routes/xray.js";
import type { XrayDeps } from "./xray/xray.js";
import type { Jumper } from "./testers/jump.js";

export interface AppDeps {
  pipeline: Omit<PipelineDeps, "log">;
  webhookSecret?: string;
  /** The founder console; without a password and secret it stays shut. */
  console?: ConsoleConfig;
  /** Answers the founders in the console chat; without it, the chat says it isn't set up. */
  consoleCoach?: ConsoleCoach;
  missingSettings: () => string[];
  /** Test mode (#14): runs a dev account's "jump"; without it, "jump" is an ordinary text. */
  jumper?: (log: Logger) => Jumper;
  /** #442: run the planning pass for a tester on demand. Returns outcome if available. */
  runPlanner?: (tester: import("./db/schema.js").Tester, now: Date, trigger?: import("./db/schema.js").PlannerTrigger) => Promise<"ran" | "skipped_lock" | "failed" | void>;
  /** #261 follow-up #6: shown as a banner on the Schedule tab when rule seeding failed. */
  ruleSeedError?: string;
  /** #282: the onboarding call's recording reader and first-step text. */
  onboarding?: OnboardingDeps;
  /** #465 G8: Haiku model for sensitive checks — required. */
  checker: import("./claude/replier.js").ClaudeModel;
  /** #489: the read-only x-ray endpoint; without it the path does not exist. */
  xray?: XrayDeps;
  version?: string;
  logger?: FastifyServerOptions["logger"];
}

export interface BuiltApp {
  app: FastifyInstance;
  queue: TaskQueue;
  /** #381: picks up texts whose reply was lost to a restart; the app runs it once a minute. */
  resume(): Promise<number>;
}

export async function buildApp(deps: AppDeps): Promise<BuiltApp> {
  const app = Fastify({
    logger: deps.logger ?? false,
    // Railway sits behind a proxy.
    trustProxy: true,
    bodyLimit: 1_000_000,
  });

  const queue = new TaskQueue((err) => app.log.error({ err: safeError(err) }, "Background task failed"));

  // Never let a raw error (which can embed phone numbers or message text) reach the logs or the response.
  app.setErrorHandler((err: unknown, request, reply) => {
    const statusCode = (err as { statusCode?: unknown }).statusCode;
    const status = typeof statusCode === "number" && statusCode < 500 ? statusCode : 500;
    request.log.error({ err: safeError(err), route: request.routeOptions.url }, "Request failed");
    void reply.code(status).send({ error: status === 500 ? "internal error" : safeError(err).message });
  });
  const pipeline: PipelineDeps = { ...deps.pipeline, log: app.log };

  const health: HealthRouteOptions = {
    db: pipeline.db,
    media: pipeline.media,
    transcriber: pipeline.transcriber,
    rewrapper: pipeline.rewrapper,
    watcher: pipeline.watcher,
    replier: pipeline.replier,
    missingSettings: deps.missingSettings,
    version: deps.version,
  };

  app.get("/", async () => ({ name: "zoh-mvp-v3", ok: true }));
  await app.register(healthRoutes, health);
  await app.register(webhookRoutes, { webhookSecret: deps.webhookSecret, pipeline, queue, jumper: deps.jumper?.(app.log) });
  await app.register(consoleRoutes, { names: [], ...deps.console, allowedNumbers: pipeline.allowedNumbers, routing: routingOf(pipeline), build: pipeline.build, db: pipeline.db, media: pipeline.media, sendblue: pipeline.sendblue, chat: deps.consoleCoach, queue, runPlanner: deps.runPlanner, ruleSeedError: deps.ruleSeedError, onboarding: deps.onboarding, lines: pipeline.lines, now: pipeline.now, checker: deps.checker });
  if (deps.xray) await app.register(xrayRoutes, deps.xray);

  return { app, queue, resume: () => resumeUnanswered(pipeline, queue) };
}
