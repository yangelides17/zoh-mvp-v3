Closes #

## Different from the plan
<!-- Only what changed from the plan's "How it works" and why. "As planned" if nothing did. -->

## Must and guards (automated tests)
<!-- One line per Must in the spec and per guard in the plan's "Where it could break", listed before the code is written.
     Tick a line only with its test: `- [x] <Must or guard> → test/<file>.test.ts, "<test name>"`.
     No test possible: leave it unticked, say why, and add it to Watch. Never delete a line. -->

## Should (eval), if ZOH's words changed
<!-- From the --final run: pass rate per check vs the target, what's below target and why, the instruction change
in plain words with one or two real exchanges, and eval spend against the budget. -->

## Watch (live checks), ranked
<!-- The spec's Watch list plus anything the build showed is worth trying, ordered by where the build is least sure;
give the top one or two a reason. -->

## Decisions made while building
<!-- Anything not in the plan, with the reason (also posted on the issue as "Decision:").
     G4: a PR that changes behaviour names the DEC line it implements.
     A question with no DEC line goes to the founders first. -->

## Deploy notes
<!-- Migrations, new Railway variables, anything to do before or after merging. -->
