---
description: Independently review an issue's PR, then merge it when Yanni says so
argument-hint: [issue number or description; leave empty to pick]
---

Review the PR for issue **#$ARGUMENTS** with fresh eyes. Best run in a new session that didn't build it.

**Which issue?** See "Picking an issue" in `CLAUDE.md` (label `in-review`). If none has it, say nothing is waiting.

**A group.** If the PR closes several issues, review it once for all of them: read every spec and the group plan (on
the lead issue), check each issue's Must tests and Watch items on their own, and on merge move every label and leave
each issue its own "Live checks" comment. If one issue's part isn't ready, you may suggest taking it out (as `/build`
describes); it's Yanni's call. Parallel branches from one plan merge one at a time: rebase the next on `dev` and run
`npm run check` first.

Features merge into `dev` (staging), never straight to production. A PR whose base is `main` is a release or hotfix:
say so and stop (unless it's a hotfix Yanni asked for through `/quick`).

1. Read the whole issue: spec, plan, decisions (see "Reading an issue" in `CLAUDE.md`); find the PR (`gh pr list --search "$ARGUMENTS"`),
   then `gh pr view <pr>` and `gh pr diff <pr>`. Run the tests in its own worktree
   (from the main folder: `git fetch origin && git worktree add .claude/worktrees/review-$ARGUMENTS origin/<branch>`,
   then `EnterWorktree` with its absolute `path`, `npm install`).
2. **Check it:**
   - Base is `dev` and the branch is up to date (`git merge-base --is-ancestor origin/dev origin/<branch>`); if not,
     rebase on `origin/dev` and push (`--force-with-lease`) first.
   - **Seams and the bigger picture** (see "Every change is judged with everything connected to it" in `CLAUDE.md`):
     the plan has its "bigger picture" section; read the callers and other readers of what changed, not just the diff;
     every seam in the plan has a test through the real path; look for seams the plan missed. A missed seam, or a
     plan without the section, is **fix first**.
   - **Nothing got lost:** compare the PR's "Must and guards" checklist with the spec's Musts and the guards in the
     plan's "Where it could break". A missing line, or one ticked without a named test, is **fix first**.
   - Every **Must** has a real test, and `npm run check` passes. Read each one: a test that hands the code something the
     app has to supply itself proves nothing. **Prove the tests catch a broken feature:** in the
     review worktree, put the source back to `dev` while keeping the PR's tests
     (`git restore --source=origin/dev --worktree -- src/`), run the new and changed test files
     (`npx vitest run <files>`) and confirm the Must tests fail; then `git restore --source=HEAD --worktree -- src/`.
     A Must test that still passes doesn't test the change: list it. Skip when the PR changes no code in `src/`.
   - **Extra review (risky PRs only; kept after a 5-PR trial, Nov 16).** If the diff touches anything that starts a text or decides who gets one
     (`src/sendblue/`, `src/nudges/`, `owns`/`ALLOWED_NUMBERS`), the database (`src/db/schema.ts`, `drizzle/`),
     `src/pipeline/` or `src/memory/`, start one background agent (model `sonnet`) as soon as you have the diff, so it
     runs while you check the rest. Give it the diff and the files it touches, and ask it only for silent failures:
     errors caught and dropped, a send or memory write that can fail with nothing logged or alerted, a fallback that
     hides a failure. Each finding: the line, and what a tester would experience. Fold the real ones into your review.
     On a risky PR, before you say **fix first** over a problem you found (not failing tests or `needs-signoff`), have
     a second agent check that finding on its own, told to refute it when unsure; drop what it refutes.
   - **Text-sending and tester-data paths:** for changes that send texts or change a tester's data, reproduce the
     risky paths with throwaway tests through the real wiring (counting texts sent), and run an independent
     silent-failures pass. Review against the spec and plan, not a list of things to confirm.
   - **The design held up:** it still works the way the plan's "How it works" says, and each risk in "Where it could
     break" got its guard. If the plan or spec now looks wrong, say so plainly.
   - **Simplicity:** nothing is more complicated than the spec needs (the rules in `CLAUDE.md`); unrelated code wasn't
     reshaped.
   - Nothing out of scope got built; every `Decision:` comment is reasonable. If the issue has `needs-signoff`, the
     verdict is **fix first**: list the unsigned decisions and stop until a founder removes the label.
   - The `CLAUDE.md` rules hold: no secrets or full phone numbers, one generated migration at most, the webhook stays
     fast, replies only to allowed numbers, `docs/reference.md` updated if needed.
   - **Side-by-side** (#310; optional, so its absence isn't a fault, but the PR says why). Don't rerun it. If there's a
     page in `eval/side-by-side/`, open it for Yanni (`open <page>`), with one line per case on what to look at, and
     ask for his verdict on each: better, same or worse, and a line on why. Write them into the page (replace the
     `<i>(Yanni's, at /review)</i>` after that case's `<!-- verdict:<feature>/<id> -->`) and into the PR, and commit
     the page. A "worse" he won't ship is **fix first**: back to the build with his reason; it reruns only those cases.
     A broken run left on the page (errored, empty column) is **fix first** too. The old graded eval is paused: don't
     ask for it.
   - **When the change replaces a system,** no file, field, name or comment of the old one remains, except what's
     listed with a reason and a removal date.
3. Fix small problems yourself (push to the PR branch). For bigger ones, list them and don't merge.
4. **Tell Yanni**, in plain words, and post the same as a PR comment:
   - **Verdict:** merge or fix first, and why in a line.
   - **Different from the plan:** only what changed and why; "As planned" if nothing did.
   - **Decisions worth knowing:** only those that affect testers or the design.
   - **Tests:** "All N Must tests pass", or what failed.
   - **How the words changed** (if ZOH's words changed): does the new text read as a briefing, with the purpose, a
     reason for each instruction and examples where they help, rather than new bare rules? What was cut, and is the
     prompt no longer than before? Was the section's "patches since" bumped, and was a fourth patch made a rewrite? Conflicts fixed? ("Writing and changing ZOH's prompts" in `CLAUDE.md`.)
   - **Side-by-side** (if there was one): Yanni's verdicts in a line (how many better, same, worse), the page, and the
     spend against the budget.
   - **What ZOH will say differently:** the instruction change in a sentence or two, and one or two exchanges from
     the side-by-side.
   - **Live checks:** the Watch list ranked by where the build is least sure, each of the top one or two with a reason.
   - **Extra review** (risky PRs only): "Extra review: <what it found that was real> / nothing real".
   - **A rule that would have caught it** (only when the review found a real problem): the `CLAUDE.md` line to sharpen
     (or, failing that, one new line) that would have stopped it during the build. Yanni decides; `/quick` adds it.
5. **Only when Yanni says merge:** `gh pr merge <pr> --merge --delete-branch`; `ExitWorktree` (`keep`) to get back to
   the main folder, then remove this issue's worktrees (`git worktree list`, `git worktree remove --force <path>` with
   the path as listed, relative: `.claude/worktrees/<name>`, or `../zoh-worktrees/<name>` for older ones, `git worktree prune`); bring the main folder up to date
   (`git -C <main folder> pull --ff-only`, or say why not); `gh issue edit $ARGUMENTS --add-label done --remove-label
   in-review`. It's **done**: staging redeploys in a couple of minutes; production waits for `/release`. Warn open PRs
   that share files with this one ("`dev` changed files this PR touches (#<pr>, <title>): rebase and rerun
   `npm run check`") and tell Yanni which.
6. **Leave the Live checks on the issue:** `gh issue comment $ARGUMENTS` with "**Live checks** (try on staging after
   texting `env staging`, before the next release):" and the ranked list as `- [ ]` checkboxes, the top ones marked
   **(most important)** with their reason. Done doesn't wait for these.
7. A live check that goes wrong becomes a `bug` issue (for the coach, a case in `eval/cases/` only when the moment is
   worth reading in future side-by-sides).
