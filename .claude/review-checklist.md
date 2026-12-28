# What a review checks

Used by the reviewer on GitHub (every PR) and by `/review` (a session with a founder). The goal is that no bug slips
in, least of all between the seams. Review the change against its issue and plan, not against the PR's own description.

## 1. Read first
1. The whole issue the PR closes: spec, newest approved plan, every `Decision:` and founder comment ("Reading an
   issue" in `CLAUDE.md`). No issue linked: say so, and review against the PR's description.
2. The diff, then the code around it: whole functions, not just the changed lines.
3. **If you or an earlier review already left findings on this PR,** start there: say which are fixed and which aren't,
   checking the code and not the reply. Then review what changed since, and everything that change touches.

## 2. Check, in this order
1. **Seams.** Search the repo (don't rely on the plan's list) for every caller of what changed and every other place
   that reads or writes the same data. For each: does it still get what it expects? New kinds of rows, new values and
   new "empty" results are where this breaks: find everyone who reads them. A missed seam is **fix first**.
2. **Real values.** Check what the real code returns, not what a test's stand-in returns. Follow at least one normal case
   and one failure case from start to finish through the real functions.
3. **Failures that hide.** An error caught and dropped, a send or save that can fail with nothing logged, a fallback
   that covers up a failure, a retry or restart that could text someone twice or save something twice.
4. **The plan was followed.** Every Must and guard is there. The plan has "The bigger picture". Anything the change
   decided that the issue didn't is listed as a question for the founders. `needs-signoff` on the issue is **fix first**.
5. **ZOH's side.** ZOH is never told about plumbing (Sendblue, queues, retries), and nothing hard-codes a judgment that
   is ZOH's to make. Code handles facts, safety and consent. If ZOH's words changed, "Writing and changing ZOH's
   prompts" in `CLAUDE.md` was followed.
6. **Simple.** Nothing is more complicated than the issue needs, nothing out of scope was built, and nothing of what it
   replaced is left behind.
7. **House rules** in `CLAUDE.md`: no secrets, full phone numbers or real people's messages; one generated migration at
   most; the webhook stays fast; everything that starts a text checks `owns`.

## 3. Prove the tests
CI runs the full suite and the type check, so don't repeat them. Run only the test files that matter: `npx vitest run <files>`.
1. Every Must, guard and seam has a named test that goes through the real path. A test that hands the code something the
   app has to supply itself proves nothing.
2. **Undo the fix, one source file at a time, and confirm a test fails each time.** For each file changed in `src/`:
   `git restore --source=<base> -- <file>` (the base from `git merge-base`, or the PR's base branch), run the PR's
   tests, then `git restore <file>`. If every test still passes, that change does nothing or nothing tests it: say which.
   A failure that is only a missing import proves nothing; undo just the lines that do the work instead.
3. When you suspect a bug, prove it with a small throwaway test, then delete the test.

## 4. Report
- Report only what you confirmed in the code or with a test. Not sure after checking: say it's a question, not a finding.
- Each finding: the file and line, what goes wrong and for whom, how you confirmed it, and the smallest fix.
- **Fix first:** wrong behavior, a missed seam, a missing or empty test for a Must, guard or seam, or a decision only a
  founder can make. Everything else is **minor**. Leave out style and taste.
- End with one summary, in plain words a non-programmer can follow:
  - **Verdict:** ready to merge, or fix first, and why in a line.
  - **What I checked:** the callers and readers you looked at, the tests you ran, and which failed when the fix was undone.
  - **Not checked:** anything you couldn't reach, and what to try live on staging.
  - **Questions for the founders,** if any.
