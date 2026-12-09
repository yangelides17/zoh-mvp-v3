# Side-by-side short list (#310)

The cases `/plan` picks from first for a side-by-side (`npm run side -- <feature>/<case id>...`): one or two per
moment. For a feature, take the 2 or 3 closest to the change plus 1 or 2 from neighboring moments (up to 5); for a
release with significant prompt changes, up to 20 from across the list. Reach into the rest of `eval/cases/` only
when a change needs something this list doesn't cover. A test checks every line names a real case.

Marked **(time)**: the case moves the clock forward ("advance to"), so its texts ZOH starts itself come from the
scheduler. While the eval wires a placeholder in place of the wake-up agent (#261 PR 2, #305), those texts aren't
the coach's words: avoid these until the real wake-up is wired into the eval.

## Onboarding
- `onboarding/goal-in-first-text`: the goal comes in the first text
- `onboarding/not-sure`: not sure what to work on
- `onboarding/side-no-idea`: something on the side, no idea yet
- `onboarding/off-list-dating`: off-list, out of scope

## Plan
- `plan/commitment-ask-gimmicky`: the commitment ask and a soft yes
- `plan/plan-no-destination`: no destination yet
- `plan/ambiguous-step`: an important unknown, asked not assumed
- `plan/week-goal-from-what-they-shared`: a goal for the week from a vague "eventually"

## Kickoffs and nudges
- `nudges/day-after-a-miss` **(time)**: the day after a miss
- `nudges/cant-today` **(time)**: "can't today"
- `nudges/one-a-day-after-two-misses` **(time)**: two misses in a row
- `nudges/three-days-fresh` **(time)**: three mornings that stay fresh
- `nudges/no-restating`: a day of back-and-forth without restating the step

## Proof
- `proof/bright-hallway-pushback` **(time)**: a photo that doesn't fit the step
- `proof/typed-only`: "done" said in words only
- `proof/zoh-suggests-smaller`: wiped out, ZOH suggests a smaller version
- `proof/video-counts`: a squat video

## Reflection and next step
- `reflection/reflection-engaged`: an engaged tester
- `reflection/rushed`: a rushed tester
- `reflection/three-threads`: a worry, a win and a side detail in one answer
- `reflection/live-first-answer-after-miss`: the first real answer after a miss
- `reflection/good-day-small-stretch`: a good day, a small stretch
- `reflection/obstacle-gets-a-plan`: an obstacle gets a plan

## Curiosity
- `curiosity/story-three-texts`: a story told over three texts
- `curiosity/emotional-kickoff-reply`: an emotional reply to the kickoff
- `curiosity/idea-doesnt-fit`: their idea works against their goal
- `curiosity/technique-question`: a how-to question mid-plan, looked up; then a thanks, not looked up

## Sunday
- `lookback/sunday-flow`: proof, a short reflection, then the week
- `lookback/week-talk-next-step`: the week talk ends in a next step

## Memory
- `memory/progress-path`: "how much progress have I made?"
- `memory-v2/retrieve-toast`: a detail that needs a memory page opened

## Pause and back-off
- `commands/pause-weak-reason` **(time)**: a pause with a weak reason
- `back-off/chill-out`: "chill out a bit"

## Onboarding call
- `onboarding-call/first-step-from-the-call`: the first step, built on the call
