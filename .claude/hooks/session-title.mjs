#!/usr/bin/env node
// Names the Claude Code session after the flow command typed into it and what it's working on, e.g.
// "/build 316" → "build Prompt architecture cleanup (Phase 3) #316", and for a group "/build 80 90 120" →
// "build <a short name Haiku gives the group> #80 #90 #120", so each terminal running a spec, plan, build or review
// is easy to tell apart. Issue titles come from `gh`; if a lookup fails it falls back to the bare numbers, and if the
// group name fails, to the first title plus "+2". Anything other than issue numbers (a /spec idea, "the nudges one")
// is used as typed. A command with issue numbers inside a sentence counts too ("post the spec and /plan 312 when
// ready" → "plan <title> #312"). Wired up as a UserPromptSubmit hook in .claude/settings.json. Any other prompt leaves the name
// as it is. It never blocks a prompt.

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv, promisify } from "node:util";

const run = promisify(execFile);

const COMMANDS = ["spec", "plan", "build", "review"];
const MAX_CHARS = 80;
const GROUP_MODEL = "claude-haiku-5-5";

const clip = (text, max) => (text.length > max ? `${text.slice(0, Math.max(max - 1, 0)).trimEnd()}…` : text);

/**
 * The session title for a prompt, or null when it isn't one of the flow commands.
 * `deps.issueTitle(n)` gives an issue's title (or null); `deps.groupName(titles)` one short name for several.
 */
export async function titleFor(prompt, deps) {
  const parsed = parseCommand(prompt ?? "");
  if (!parsed) return null;
  const { command, args, numbers } = parsed;
  if (numbers.length === 0) return clip(`${command} ${args}`.trim(), MAX_CHARS);

  const tags = numbers.map((n) => `#${n}`).join(" ");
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

/** One short name covering several issue titles, from Haiku, or null. */
async function groupName(titles, cwd) {
  const key = await apiKey(cwd);
  if (!key) return null;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: GROUP_MODEL,
      max_tokens: 40,
      messages: [
        {
          role: "user",
          content: `These issues are being built together:\n${titles.map((t) => `- ${t}`).join("\n")}\n\nGive one short name (at most 6 words) that covers them all, in sentence case. Reply with the name only.`,
        },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const text = body.content?.find((c) => c.type === "text")?.text ?? "";
  return text.trim().split("\n")[0].replace(/^["'*]+|["'.*]+$/g, "").trim() || null;
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let prompt = "";
  let cwd = process.cwd();
  try {
    const parsed = JSON.parse(input);
    prompt = parsed.prompt ?? "";
    if (parsed.cwd) cwd = parsed.cwd;
  } catch {
    return;
  }
  const title = await titleFor(prompt, {
    issueTitle: (n) => issueTitle(n, cwd),
    groupName: (titles) => groupName(titles, cwd),
  }).catch(() => null);
  if (title) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", sessionTitle: title } }));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
