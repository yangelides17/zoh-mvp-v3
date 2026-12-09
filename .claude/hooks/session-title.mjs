#!/usr/bin/env node
// Names the Claude Code session after the flow command it runs: "<command> <title> (#<n>)", e.g. "/build 316" →
// "build Prompt architecture cleanup (Phase 3) (#316)", and for a group "/build 80 90 120" → "build <one short name
// Haiku gives the group> (#80 #90 #120)", so each terminal running a spec, plan, build or review is easy to tell apart.
// Issue titles come from `gh`; if a lookup fails it falls back to the bare numbers, and if the group name fails, to the
// first title plus "+2". Anything other than issue numbers (a /spec idea, "the nudges one") gets a short name from
// Haiku too, or its first few words. A command with issue numbers inside a sentence counts ("post the spec and /plan
// 312 when ready").
//
// Two hooks in .claude/settings.json run it. UserPromptSubmit names the session from a command typed into the prompt.
// When Claude starts a command itself (the Skill tool), PreToolUse notes it, since only UserPromptSubmit and
// SessionStart hooks may set a session's title; the next prompt then names the session from it. Any other prompt
// leaves the name as it is. It never blocks a prompt or a tool.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv, promisify } from "node:util";

const run = promisify(execFile);

const COMMANDS = ["spec", "plan", "build", "review"];
const MAX_CHARS = 80;
const NAME_MODEL = "claude-haiku-5-5";
// Tests set this so the hook never calls GitHub or Claude.
const OFFLINE = process.env.SESSION_TITLE_OFFLINE === "1";
const PENDING_DIR = process.env.SESSION_TITLE_DIR || join(tmpdir(), "zoh-session-titles");

const clip = (text, max) => (text.length > max ? `${text.slice(0, Math.max(max - 1, 0)).trimEnd()}…` : text);
const firstWords = (text) => clip(text.split(" ").slice(0, 6).join(" "), 40);

/**
 * The session title for a prompt, or null when it isn't one of the flow commands. `deps.issueTitle(n)` gives an
 * issue's title (or null); `deps.groupName(titles)` one short name for several; `deps.shortName(text)` one for an idea.
 */
export async function titleFor(prompt, deps) {
  const parsed = parseCommand(prompt ?? "");
  if (!parsed) return null;
  const { command, args, numbers } = parsed;
  if (numbers.length === 0) {
    if (!args) return command;
    const name = (await deps.shortName(args).catch(() => null)) ?? firstWords(args);
    return clip(`${command} ${name}`, MAX_CHARS);
  }

  const tags = `(${numbers.map((n) => `#${n}`).join(" ")})`;
  const titles = await Promise.all(numbers.map((n) => deps.issueTitle(n).catch(() => null)));
  let name = null;
  if (titles.every(Boolean)) {
    name = titles.length === 1 ? titles[0] : ((await deps.groupName(titles).catch(() => null)) ?? `${titles[0]} +${titles.length - 1}`);
  }
  if (!name) return `${command} ${tags}`;
  // Shorten the name, never the numbers.
  return `${command} ${clip(name, MAX_CHARS - command.length - tags.length - 2)} ${tags}`;
}

const COMMAND = `\\/(${COMMANDS.join("|")})`;

/**
 * The flow command in a prompt: the whole prompt when it starts with one ("/build 80 90", "/spec an idea"), or a
 * command followed by issue numbers anywhere in a sentence ("post the spec and /plan 312 when ready"). A command
 * mentioned mid-sentence without numbers ("did /review finish?") doesn't count.
 */
function parseCommand(prompt) {
  const start = new RegExp(`^\\s*${COMMAND}(?:\\s+([\\s\\S]*))?$`).exec(prompt);
  if (start) {
    const args = (start[2] ?? "").replace(/\s+/g, " ").trim();
    const tokens = args.split(/[\s,]+/).filter(Boolean);
    const numbers = tokens.every((t) => /^#?\d+$/.test(t)) ? tokens.map((t) => t.replace("#", "")) : [];
    return { command: start[1], args, numbers };
  }
  const inside = new RegExp(`(?:^|\\s)${COMMAND}((?:[\\s,]+(?:and\\s+)?#?\\d+\\b)+)`).exec(prompt);
  if (!inside) return null;
  return { command: inside[1], args: "", numbers: inside[2].match(/\d+/g) };
}

/** An issue's title from GitHub, or null. */
async function issueTitle(n, cwd) {
  if (OFFLINE) return null;
  const { stdout } = await run("gh", ["issue", "view", n, "--json", "title", "-q", ".title"], { cwd, timeout: 8000 });
  return stdout.trim() || null;
}

/** The Anthropic key the eval uses: from the environment, else this folder's .env or the main checkout's. */
async function apiKey(cwd) {
  const pick = (env) => env.ANTHROPIC_API_KEY?.trim() || env.EVAL_ANTHROPIC_API_KEY?.trim() || null;
  const fromEnv = pick(process.env);
  if (fromEnv) return fromEnv;
  const dirs = [cwd];
  try {
    const { stdout } = await run("git", ["worktree", "list", "--porcelain"], { cwd, timeout: 3000 });
    const main = stdout.split("\n").find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (main) dirs.push(main);
  } catch {
    /* not a git folder */
  }
  for (const dir of dirs) {
    const file = join(dir, ".env");
    if (existsSync(file)) {
      const key = pick(parseEnv(readFileSync(file, "utf8")));
      if (key) return key;
    }
  }
  return null;
}

/** A short name (at most 6 words) from Haiku for what `ask` describes, or null. */
async function haikuName(ask, cwd) {
  if (OFFLINE) return null;
  const key = await apiKey(cwd);
  if (!key) return null;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: NAME_MODEL,
      max_tokens: 40,
      messages: [{ role: "user", content: `${ask}\n\nGive one short name (at most 6 words) for it, in sentence case. Reply with the name only.` }],
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const text = body.content?.find((c) => c.type === "text")?.text ?? "";
  return text.trim().split("\n")[0].replace(/^["'*]+|["'.*]+$/g, "").trim() || null;
}

const pendingFile = (sessionId) => join(PENDING_DIR, `${String(sessionId).replace(/[^\w-]/g, "")}.json`);

/** The command Claude started in this session since the last prompt, as a prompt ("/spec an idea"), or null. Clears it. */
function takePending(sessionId) {
  if (!sessionId) return null;
  const file = pendingFile(sessionId);
  try {
    return JSON.parse(readFileSync(file, "utf8")).prompt ?? null;
  } catch {
    return null;
  } finally {
    rmSync(file, { force: true });
  }
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let hook;
  try {
    hook = JSON.parse(input);
  } catch {
    return;
  }
  const cwd = hook.cwd || process.cwd();

  if (hook.hook_event_name === "PreToolUse") {
    const skill = String(hook.tool_input?.skill ?? "").replace(/^\//, "");
    if (hook.tool_name !== "Skill" || !COMMANDS.includes(skill) || !hook.session_id) return;
    mkdirSync(PENDING_DIR, { recursive: true });
    writeFileSync(pendingFile(hook.session_id), JSON.stringify({ prompt: `/${skill} ${hook.tool_input?.args ?? ""}` }));
    return;
  }

  const deps = {
    issueTitle: (n) => issueTitle(n, cwd),
    groupName: (titles) => haikuName(`These issues are being worked on together:\n${titles.map((t) => `- ${t}`).join("\n")}`, cwd),
    shortName: (text) => haikuName(`Someone is starting work on this:\n${text}`, cwd),
  };
  const pending = takePending(hook.session_id);
  const title =
    (await titleFor(hook.prompt ?? "", deps).catch(() => null)) ?? (pending ? await titleFor(pending, deps).catch(() => null) : null);
  if (title) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", sessionTitle: title } }));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
