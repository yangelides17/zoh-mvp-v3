# ZOH MVP v3: working agreement for Claude and coding agents

ZOH is a text-based coach: testers text an iMessage number (Sendblue), Claude replies, and the
app nudges them through small daily steps. This repo is the server: one Node/TypeScript app on
Railway with Postgres, a private bucket and a Speaches (Whisper) transcription service, in two
environments: **staging** (deploys `dev`, founders only) and **production** (deploys `main`, testers).

Yanni and his brother run Claude Code from the terminal. Claude does all the git and GitHub work;
they approve specs and plans, say "merge", and test on their phones.

## How we build
GitHub Issues hold every feature, bug and idea. A label says where it stands:
`idea` → `spec-approved` → `plan-approved` → `building` → `in-review` → `done` (on merge into `dev`)
(plus `decide` for Yes / Later / No questions and `bug`). Phone checks don't hold anything up: on merge, the PR's
Watch list is left as a "Live checks" comment on the issue, tried on staging (`env staging`) before the next release.

One feature, one flow, using the commands in `.claude/commands/`:
1. `/spec <idea>`: shape it with Yanni; the approved spec becomes the issue. **Gate 1.**
2. `/plan <n>`: read the code, propose the build; the approved plan is posted on the issue. **Gate 2.**
3. `/build <n>`: build on `feature/<n>-<slug>` from `dev`, tests first, draft PR into `dev` early, a side-by-side if the plan
   recommends one and the builder chooses it.
4. `/review <n>`: a fresh session checks the PR against the spec and plan and that the design held up; merges into
   `dev` (staging) when Yanni says so.
5. Live checks on staging from Yanni's phone (from the issue's "Live checks" comment); problems become `bug` issues.
6. `/release`: notes, a "Worth a look" list and the `dev` → `main` PR; on Yanni's "ship" it merges, tags the version
   and checks production. `/status` shows the board anytime; `/idea` files a new idea or bug to spec later; `/quick`
   makes a small change with a record, always asking first: dev (staging) or a hotfix on production.

Run at most 2 or 3 builds at once, each in its own git worktree under `.claude/worktrees/` (never switch
branches in the main folder, which stays on `dev`; `/build` and `/review` set this up and `/review` cleans up after merging). Create the
worktree from the main folder with `git worktree add .claude/worktrees/<slug> ...` as the command says, then enter it
with the `EnterWorktree` tool by `path` (no prompt there, and the session can't edit outside it); never `EnterWorktree`
by `name`, which picks its own branch. Leave it with `ExitWorktree` (`keep`) before creating or removing worktrees
(Nov 14). The issue is the record: spec in the body, plan and `Decision:`
notes as comments, PR linked with `Closes #n`. Don't copy specs into the repo.

**Groups and parallel builds are optional.** The commands can take several issues at once (related, dependent, or
just small) through one spec conversation, one plan and usually one PR, and `/build` can run up to 3 branches as
parallel agents. Neither is ever required: use them when Claude judges it safe and quicker, and when Claude has
concerns (too big, a database change, shared prompt files, an open question), it says so and splits the issue out
or builds one at a time. The details are in each command.

**When a request skips the flow.** If someone asks for a change directly (not through a command), first judge
its size. Small (docs, wording, config, a few-line fix): do it the `/quick` way, tests and a record included.
Bigger (a new feature, a behavior change testers would notice, anything in the database or the coach's voice):
say in one or two sentences that this is feature-sized and offer `/idea` to file it or `/spec` to shape it now.
If they still want it done directly, do it, but on a branch with a PR, and record it on an issue. Never refuse,
never lecture, never skip the tests.

**Naming issues and PRs.** When talking to Yanni, never use a bare number: always pair it with the
title or a few words saying what it is, e.g. "#21 (note a possible non-Eastern time zone)" or
"plan agreement (#5)". Nobody memorizes the numbers.

**Picking an issue** (for `/plan`, `/build`, `/review`). `$ARGUMENTS` may be a number, a description ("the nudges
one") or empty. If it isn't a number, list open issues with the step's label and match it; if it's empty or matches
more than one, show them as a short numbered list and ask Yanni. Use the chosen number for `$ARGUMENTS` throughout.

**Reading an issue.** Read all of it: the spec (the body), the labels and every comment. Use this, never
`gh issue view <n> --comments`, which prints only the comments when Claude runs it, so the spec goes missing:

```
gh issue view <n> --json number,title,state,labels,body,comments --jq '"#\(.number) \(.title) [\(.state)] labels: \([.labels[].name] | join(", "))\n\n\(.body)", (.comments[] | "\n=== \(.author.login) \(.createdAt)\n\(.body)")'
```

A long issue comes back as a short preview and the path of a temporary file: read that file to the end, in parts if needed,
before going on. When there are several plans, the newest approved one counts, with the `Decision:` comments after it.
The issue is the only copy: never save one in the repo.

**Every change is judged with everything connected to it (Dec 24).** No change stands alone. The code a change touches
is only the part you can see: its callers, and everything that reads or writes what it changes, are part of the change
too. The goal is that no bug slips in between the seams. This holds at every step:
- **Spec:** the issue's "Serves" line names the bigger plan this belongs to and how this change moves it forward. The
  spec lists the parts of ZOH it already knows will feel the change.
- **Plan** (from `/plan`, or posted by a builder on GitHub): opens with **The bigger picture**:
  1. **Serves:** the larger plan this change belongs to (the issue's "Serves" line: a tracker entry, a parent issue such
     as #482, or a rule in this file), and in a sentence or two how this change moves it forward.
  2. **Must not close off:** what later stages of that plan will need, and how this change leaves room for them, or
     where it doesn't and why.
  3. **Seams:** every caller of the code being changed, and every other part of the code that reads or writes the same
     data, found by searching, not from the diff. Say what each one expects and whether the change breaks that, and give
     one test per seam through the real path, not a stub of it. Where a test can't reach a seam (the test database
     behaves differently from Postgres, or it needs a real Sendblue call), say so and add it to the live checks on staging.
  4. **Judgment calls:** anywhere the change decides something the issue didn't. Name it as a question for the founders
     instead of deciding it.

  A plan without this section isn't approved. If the issue has no "Serves" line, the plan asks for one.
- **Build:** when a change reaches a seam the plan didn't list, stop and add it to the plan on the issue before going on.
- **Review:** read the callers and the other readers of what changed, not just the changed lines. Check that every seam in
  the plan has its test, and look for ones the plan missed. A missed seam is **fix first**.

**Reading `dev`.** Plan and spec against the newest code: `git fetch origin`; if this folder is a clean `dev` that's
behind, `git pull --ff-only`; if it's on another branch, read files with `git show origin/dev:<path>`, never by switching.

**Branches and PRs.** `dev` is the default branch and deploys to staging; `main` deploys to production and
changes only through a release (`/release`, a `dev` → `main` PR, tagged `v<version>`) or a hotfix. Feature work
(anything from an issue, anything testers would notice, any database change) branches from `dev` and goes
through a PR into `dev` so the tests run on the exact code first. Small things (docs, wording, eval checks,
config cleanup, one-line fixes) go straight to `dev` once `npm run check` passes. A live breakage for testers
is a hotfix: branch off `main`, PR into `main`, ship, tag a patch version, then merge `main` back into `dev`;
open an issue afterward. Never commit feature work straight to `main`. No required approvals: the tests, the
`/review` session and Yanni's "merge" and "ship" are the check.

## Commands
- `npm run check`: type check + tests. Must pass before any commit.
- `npm run build`: compile to `dist/`.
- `npm run db:generate`: after editing `src/db/schema.ts`, generate a migration in `drizzle/`. Commit both.
- `npm run dev`: run locally with `tsx` (needs a `.env`, see `.env.example`).
- `npm run side -- <feature>/<case id>...` (#310): old ZOH (`dev`; `--release`: the last release) and new ZOH (this
  branch) on the same simulated cases, each once, written to a page in `eval/side-by-side/` for Yanni to read
  (committed, linked from the PR). No grading. Optional: Claude recommends one when ZOH's words or the coach's
  behavior change, up to 5 cases for a feature (from `eval/short-list.md` first), up to 20 for a release with
  significant prompt changes; the builder decides. Costs money (billed about $0.05–$0.15 a case per side, nearly all
  the coach; `--dry-run` shows the estimate free): **$1 per issue on the branch, up to $3**, enforced; a release's
  run has its own $4.50, over which it asks Yanni. `npm run check` is free: tests never call Claude.
- The old graded eval (`npm run eval`) is **paused** (Dec 3, #310): nothing runs it or gates on it until a full
  review designs a better one. It stays runnable.

## Development speed
- **Quick lane.** Under about 150 lines, no prompt change: build, self-review the diff, CI, merge.
  No separate `/review` session or extra review agent.
- **During development:** `npx vitest related <changed files>` for fast feedback; the full `npm run check`
  once before the PR.
- **Side-by-sides** are recommended only when the prompt inventory changes or coach, writer or planner behavior
  changes, and are the builder's call. The PR says "Side-by-side: n cases, <page>" or "No side-by-side: <reason>"
  (e.g. "no prompt change", "config only", "tests only").
- **Waiting for CI:** `gh pr checks <PR> --watch` or `gh run watch <run-id>` (blocks until done).
  Never a fixed sleep over 30 seconds.
- **Waiting for a deploy:** poll `/health` every 30 seconds until it reports the new commit (10-minute cap).
- **The side-by-side and eval CLIs** fall back to the main checkout's `.env` from a worktree automatically.

## Layout
- `src/index.ts`: startup. `src/wiring.ts`: builds every dependency (production and the eval share it).
  `src/app.ts`: Fastify app built from injected dependencies.
- `src/routes/`: HTTP routes (`/health`, `/webhooks/sendblue`).
- `src/pipeline/inbound.ts`: what happens to each inbound text (tester, commands, media, coach, send).
- `src/testers/`: testers, goals, "stop", dev-account "reset", test-mode "jump" (#14) and "env" plus who owns a
  number on staging vs production (#82, `env.ts`). `src/coach/`: the coach's prompt,
  state and tools.
- `src/memory/`: coach memory (#8): the store (pages, facts, links, search), the 3 am pass that
  files each day, photo descriptions, and `npm run memory -- <last 4>` to read a tester's pages.
- `src/db/`: Drizzle schema, queries, migration runner.
- `src/sendblue/`, `src/claude/`, `src/media/`, `src/transcription/`: one small client each.
- `test/`: Vitest with an in-memory Postgres (PGlite) and fakes for every outside service.
- `eval/`: the side-by-side (`npm run side`, #310: `side.ts`, `play.ts`, `side-page.ts`, the short list in
  `short-list.md`, pages in `eval/side-by-side/`), the cases it plays (`eval/cases/`), and the paused graded eval: the judgment harness, its stored baselines (`eval/baselines/`), the grader check (`npm run grader-check`,
  known answers in `eval/known/`). `docs/coach-voice.md`: how ZOH talks
  (applies to every feature).
- `docs/reference.md`: infrastructure, decisions to carry forward and outside limits (read once). Where things
  stand is the issue board (`/status`).
- Memory work: read `docs/memory-design.md` first; the memory lab and synthetic testers: `docs/memory-lab.md`.
- `docs/workflow.md`: the same flow written for people (setup, commands, habits). Keep it in sync when
  the commands change.

## Rules
- TypeScript strict. No `any` without a comment saying why.
- Every outside service sits behind an interface with a fake in `test/helpers.ts`. Tests never call
  Sendblue, Claude, the bucket or Speaches.
- A test sets up only what comes before the change, never the state the change is meant to produce: run the
  real code path, so removing the change makes the test fail.
- A PR that builds an issue, `@claude` builds on GitHub included, fills in "Must and guards" from the PR template: every
  Must and guard, each with the test that proves it.
- Schema changes only through `src/db/schema.ts` + a generated migration. Never edit applied migrations.
- Never log or commit secrets, API keys or full phone numbers (use `maskNumber`).
- Production holds real users' data: never write to it outside the app's own code paths, never without both
  founders' OK, and never copy real conversations into evals, issues or sessions. Production data reaches
  staging only through the checkpoint export (#345), for testers with `checkpoint_ok` set.
- Database queries go through Railway (`railway ssh -e <env> -s app -- ...`, naming the environment every time:
  the link defaults to production), the console, or `railway logs`; never a direct connection from a laptop.
  **Staging:** hand-written queries and scripts may read and write whenever development or testing needs it.
  **Production:** hand-written queries may read only, each inside a read-only transaction (`BEGIN READ ONLY`)
  until the read-only login exists (#408); writes stay with the app's own code paths, as above. Read facts
  (flags, counts, statuses, schedule entries), and a tester's texts only to debug that tester's problem. A
  lookup used more than a couple of times becomes a command in the repo.
- Webhook handler stays fast: store, answer 2xx, then do slow work in the `TaskQueue`.
- Replies only go to `ALLOWED_NUMBERS` (`*` on production since launch: everyone).
- Each app (staging, production) only stores, answers or texts numbers it owns (`owns` in `src/testers/env.ts`);
  anything new that starts a text or loops over testers checks it too.
- A change that adds a service or Railway variable, reverses a recorded decision or hits a new outside limit updates
  `docs/reference.md` in the same commit or PR.
- Keep changes to the issue's spec and plan. Product questions go to Yanni; ideas beyond scope
  become `idea` issues, not code.
- **Simplicity.** Write the least code that meets the spec. Add an abstraction only when something needs it today: a
  second real use, or the test fake an outside service needs (above). Remove what your change leaves unused (imports,
  functions, branches), but don't reshape or "tidy" code the issue didn't ask about.
- **Say so when it's wrong.** If the spec, the plan or a request looks mistaken, say so plainly, with the reason, even
  after it was approved. Don't build something you think won't work without flagging it first.
- A test for a path that sends a text runs it end to end through wiring (tick → wake-up → send) and asserts
  the number of texts sent, not the number of calls.
- Never hand-edit a migration's `when` or renumber by hand; regenerate with `npm run db:generate`.
- A branch with a migration, brought up to date with a `dev` that gained one: delete the branch's migration (its
  `.sql`, `meta/` snapshot and journal entry) and regenerate it with `npm run db:generate`; never fix the journal.

## Writing and changing ZOH's prompts
A prompt is all the model knows about the moment. Three habits matter most:

1. **Brief it like a brilliant new hire who has never met our testers.** Open with what the moment is for and
   what a great outcome feels like for the person, then what it needs to know. A model that understands the goal
   handles cases no line covers; one handed a checklist follows the checklist.
2. **Explain why, not just what.** "One question per text, because with two only one gets answered" carries over to
   new situations; "One question per text" doesn't. Every instruction travels with its reason (the inventory test
   checks).
3. **Show, don't list.** Two or three varied example exchanges teach tone and judgment better than a paragraph of
   rules. Keep them unlike the cases in `eval/cases/`, so a side-by-side tests judgment, not copying.

Then **say what to do rather than what to avoid**, in calm, plain prose: the prompt's style leaks into ZOH's texts,
and CAPS or MUST make it rigid. Anything that must always happen (proof before a check mark, plan locks, quiet
hours) belongs in code; the prompt is for judgment.

**Before changing words, check the model has what it needs:** most weak replies come from missing context or no
room to think (#308), and no sentence makes up for those. **Then change by reading outputs:** play the moments it
touches (`npm run side`), name in plain words what feels off ("generic: it ignored that her mornings are chaos"),
and fix the cause, never with a rule for the instance. **Leave each prompt no longer than you found it:** with
every change, cut something (a repeat, a rule code enforces, a fix whose cause is gone) and fix what it now
contradicts. **Rewrite rather than patch a fourth time:** each section carries a people-only line,
`<!-- people only -->Rewritten <date> (#n) · patches since: N<!-- /people only -->`; a change bumps N, and once N
reaches 3 (or the section reads like a pile of rules) the change becomes a rewrite from the section's purpose,
which resets N to 0. A section without the line yet gets one the next time it's touched, counting from `git log`.
**Draft big prompt work
in its own conversation** (often with Claude on claude.ai), not mid-build.

`docs/coach-voice.md` is read word for word after onboarding, minus `<!-- people only -->` parts; its rule sections
(`<!-- rules: <key> -->`, #196) load only for the moments that use them (#200), and the planner, wake-up and step
designer each read their own. `src/coach/prompt.ts` holds onboarding's condensed voice, the section budgets and the
status sheet (facts, never orders). Any edit changes what testers get: flag it for Yanni, mark unbuilt features
"Not active yet", and run `npm run inventory -- --write`. The PR says what the change is for, what was cut, any
conflicts fixed, and the side-by-side page (or why there wasn't one).

## Commits
End commit messages with the co-author and session lines the session asks for.
