---
description: Independently review an issue's PR, then merge it when a founder says so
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
2. **Check it with `.claude/review-checklist.md`,** all of it. It's the same list the reviewer on GitHub uses, so there is
   one place to change what a review checks. Read what that reviewer already posted on the PR: confirm its findings are
   fixed, and don't redo what it proved. Then, only here:
   - Base is `dev` and the branch is up to date (`git merge-base --is-ancestor origin/dev origin/<branch>`); if not,
     rebase on `origin/dev` and push (`--force-with-lease`) first.
   - **Side-by-side** (#310; optional, so its absence isn't a fault, but the PR says why). Don't rerun it. If there's a
     page in `eval/side-by-side/`, open it (`open <page>`), with one line per case on what to look at, and ask for a
     verdict on each: better, same or worse, and a line on why. Write them into the page (replace the
     `<i>(Yanni's, at /review)</i>` after that case's `<!-- verdict:<feature>/<id> -->`) and into the PR, and commit
     the page. A "worse" that won't ship, or a broken run left on the page, is **fix first**.
3. Fix small problems yourself (push to the PR branch). For bigger ones, list them and don't merge.
4. **Tell the founder you're working with**, in plain words, and post the same as a PR comment:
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
   - **A rule that would have caught it** (only when the review found a real problem): the `CLAUDE.md` line to sharpen
     (or, failing that, one new line) that would have stopped it during the build. Yanni decides; `/quick` adds it.
5. **Only when a founder says merge:** `gh pr merge <pr> --merge --delete-branch`; `ExitWorktree` (`keep`) to get back to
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
