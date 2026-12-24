# Building on GitHub

For `@claude` runs on an issue or a PR. `/plan` and `/build` are the same steps for a session on a founder's computer.
The goal is that no bug slips in, least of all between the seams. Bugs are cheapest to find in the plan, so spend the
time there. Being right matters more than being quick at every step.

## Which step is this?
- **No approved plan on the issue:** post a plan and stop, even if the comment says "build" or "fix".
- **A founder approved the plan** in a comment after it: build.
- **Fixing review findings:** post a short plan for the fixes first (the same rules, only for what the fixes touch),
  unless the comment says the fixes are already approved.

The quick lane in `CLAUDE.md` doesn't apply here: every build on GitHub gets a plan and a review, however small.

## The plan
1. Read the whole issue ("Reading an issue" in `CLAUDE.md`), then the code: open every function you'll change or rely
   on and read it to the end. Say what it returns when it works, when it finds nothing and when it fails. Never plan
   on what a name, a comment or a test's stand-in suggests.
2. **Find the seams from the data.** Ask: "After this change, what will exist, or look different, that didn't before?"
   A new row, a new value, an empty result, a second copy, an earlier time. Then search for everything that reads that
   kind of thing, not only code that mentions the names you're changing. (#494 began saving failed texts as rows. Its
   plan searched for readers of the failed status and missed the code that reads every text.) List each reader with
   one line on what it will now do. "Not affected" needs a reason you saw in the code.
3. **Look for work in flight.** Several issues are often planned and built at once. Read the open PRs and the plans on
   open issues. List the files this change will touch, and name any other work that touches the same files, the same
   data or the database schema. Say which should land first, or that they're safe side by side and why.
4. Write the plan with "The bigger picture" first (`CLAUDE.md`). Number every promised test.
5. **Have it checked before you post it.** Start one subagent with a fresh view. Give it the issue and your plan, and
   ask it to do step 2 again on its own, and to try to break the plan: a reader you missed, a belief about the code
   that isn't true, a failure halfway through, a restart, the same thing happening twice. Check what it finds in the
   code yourself, fix the plan, and end the plan with "What the check found".

## The build
1. Is the plan still true? Look at what merged into `dev` since, and at the open PRs. If something the plan relies on
   turns out wrong, or you reach a seam it doesn't list, stop and say so on the issue.
2. Write the promised tests first and see them fail for the right reason. Go through the real path. A stand-in may
   only return what the real thing can return.
3. Build only what the plan says, in the simplest way that works.
4. **Before opening the PR, review your own work** with `.claude/review-checklist.md`, including undoing each source
   file and confirming that a test fails. Fix what you find. Run `npm run check`.
5. Open the PR into `dev` yourself, from the template. List every numbered test from the plan with its file and name.
   If one is missing, say so and why. Never leave one out quietly.
6. Finish with what changed from the plan, what you're least sure of, and what to try live on staging.
