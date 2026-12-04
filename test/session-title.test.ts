import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The hook that names each Claude Code session after the flow command it runs (.claude/settings.json).
const HOOK_URL = new URL("../.claude/hooks/session-title.mjs", import.meta.url);
const HOOK = fileURLToPath(HOOK_URL);

type Deps = {
  issueTitle: (n: string) => Promise<string | null>;
  groupName: (titles: string[]) => Promise<string | null>;
  shortName: (text: string) => Promise<string | null>;
};
// A plain .mjs hook has no types; this is the shape it exports.
const { titleFor } = (await import(HOOK_URL.href)) as { titleFor: (prompt: string, deps: Deps) => Promise<string | null> };

const TITLES: Record<string, string> = {
  "80": "Streak nudges",
  "90": "Nudge timing by time zone",
  "120": "Quiet-hours check",
  "316": "Prompt architecture cleanup (Phase 3)",
};

function fakes(overrides: Partial<Deps> = {}): Deps & { groups: string[][] } {
  const groups: string[][] = [];
  return {
    groups,
    issueTitle: async (n) => TITLES[n] ?? null,
    groupName: async (titles) => {
      groups.push(titles);
      return "Smarter nudges";
    },
    shortName: async () => "Quiet tester nudge",
    ...overrides,
  };
}

// The real hook, offline (no GitHub, no Claude), with its own folder for commands Claude started.
const PENDING = mkdtempSync(join(tmpdir(), "session-title-test-"));
function hook(input: object | string): string {
  return execFileSync("node", [HOOK], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    env: { ...process.env, SESSION_TITLE_OFFLINE: "1", SESSION_TITLE_DIR: PENDING },
  }).toString();
}
const run = (prompt: string, session_id = "s-typed") => hook({ hook_event_name: "UserPromptSubmit", session_id, prompt });
const titleOf = (out: string) => (JSON.parse(out) as { hookSpecificOutput: { sessionTitle: string } }).hookSpecificOutput.sessionTitle;

describe("session title hook", () => {
  it("names the session command, issue title, then number", async () => {
    expect(await titleFor("/build 316", fakes())).toBe("build Prompt architecture cleanup (Phase 3) (#316)");
    expect(await titleFor("/review #316", fakes())).toBe("review Prompt architecture cleanup (Phase 3) (#316)");
  });

  it("gives a group one overall name and every number", async () => {
    const deps = fakes();
    expect(await titleFor("/build 80 90 120", deps)).toBe("build Smarter nudges (#80 #90 #120)");
    expect(await titleFor("/plan  80,\n90 ", deps)).toBe("plan Smarter nudges (#80 #90)");
    expect(deps.groups[0]).toEqual(["Streak nudges", "Nudge timing by time zone", "Quiet-hours check"]);
  });

  it("falls back to the first title when the group name fails, and to bare numbers when a title does", async () => {
    expect(await titleFor("/build 80 90", fakes({ groupName: async () => null }))).toBe("build Streak nudges +1 (#80 #90)");
    expect(await titleFor("/build 80 90", fakes({ groupName: () => Promise.reject(new Error("offline")) }))).toBe(
      "build Streak nudges +1 (#80 #90)",
    );
    expect(await titleFor("/build 80 999", fakes())).toBe("build (#80 #999)");
    expect(await titleFor("/build 80", fakes({ issueTitle: () => Promise.reject(new Error("no gh")) }))).toBe("build (#80)");
  });

  it("shortens a long title but keeps the numbers", async () => {
    const t = (await titleFor("/build 80", fakes({ issueTitle: async () => "a very long issue title ".repeat(6) })))!;
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.startsWith("build a very long issue title")).toBe(true);
    expect(t.endsWith("… (#80)")).toBe(true);
  });

  it("gives anything other than issue numbers a short name, not the whole text", async () => {
    const asked: string[] = [];
    const deps = fakes({
      issueTitle: () => Promise.reject(new Error("should not look up")),
      shortName: async (text) => {
        asked.push(text);
        return "Quiet tester nudge";
      },
    });
    expect(await titleFor("/spec", deps)).toBe("spec");
    expect(await titleFor("/spec a nudge when they go quiet for a few days, maybe with a photo", deps)).toBe(
      "spec Quiet tester nudge",
    );
    expect(asked).toEqual(["a nudge when they go quiet for a few days, maybe with a photo"]);
  });

  it("uses the first few words when no short name comes back", async () => {
    const deps = fakes({ shortName: async () => null });
    expect(await titleFor("/plan the nudges one", deps)).toBe("plan the nudges one");
    expect(await titleFor(`/spec ${"a nudge when they go quiet ".repeat(5)}`, deps)).toBe("spec a nudge when they go quiet");
  });

  it("finds a command with issue numbers inside a sentence", async () => {
    expect(await titleFor("post the spec and /plan 316 when ready", fakes())).toBe(
      "plan Prompt architecture cleanup (Phase 3) (#316)",
    );
    expect(await titleFor("looks good, /build #80, 90 and 120 next", fakes())).toBe("build Smarter nudges (#80 #90 #120)");
    expect(await titleFor("please /review 316", fakes())).toBe("review Prompt architecture cleanup (Phase 3) (#316)");
  });

  it("leaves the name alone for anything else", async () => {
    expect(run("merge")).toBe("");
    expect(run("/status")).toBe("");
    expect(run("/release")).toBe("");
    expect(run("did the /review finish?")).toBe("");
    expect(run("see docs/plan 12")).toBe("");
    expect(await titleFor("run /status 12 then decide", fakes())).toBe(null);
  });

  it("names the session from the real hook for a typed idea", () => {
    expect(titleOf(run("/spec a nudge when they go quiet"))).toBe("spec a nudge when they go quiet");
  });

  it("names the session on the next prompt when Claude starts a command itself", () => {
    const skill = (skill: string, args: string, session_id = "s-skill") =>
      hook({ hook_event_name: "PreToolUse", session_id, tool_name: "Skill", tool_input: { skill, args } });
    expect(skill("spec", "a nudge when they go quiet")).toBe("");
    expect(titleOf(run("yes, that's it", "s-skill"))).toBe("spec a nudge when they go quiet");
    // Once only, and only in that session.
    expect(run("and one more thing", "s-skill")).toBe("");
    skill("plan", "#80");
    expect(run("ok", "s-other")).toBe("");
    // A command typed into the prompt wins over one Claude started.
    expect(titleOf(run("/build 90", "s-skill"))).toBe("build (#90)");
    expect(run("ok", "s-skill")).toBe("");
    // Other skills and tools leave it alone.
    skill("status", "");
    hook({ hook_event_name: "PreToolUse", session_id: "s-skill", tool_name: "Bash", tool_input: { command: "ls" } });
    expect(run("ok", "s-skill")).toBe("");
  });

  it("never fails on input it doesn't understand", () => {
    expect(hook("not json")).toBe("");
  });
});
