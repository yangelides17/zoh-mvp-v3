# ZOH reference

Facts and decisions that aren't on any GitHub issue. Where things stand (what's live, what's being
built, known bugs) is the issue board: `/status`. Update this page in the same change that alters
anything here (a new service or variable, a reversed decision, a new outside limit).

## Infrastructure
- **Railway project `zoh-mvp-v3`** (region us-east4), two environments (#82):
  - `production`: `app` (deploys `main`; build runs type check, tests and build; migrations run at
    startup; health check `/health`, `?deep=1` pings Claude), `Postgres`, `Speaches` (Whisper, CPU),
    bucket `zoh-media`.
  - `staging`: a duplicate with its own app (deploys `dev`), Postgres, Speaches and bucket; its own
    public domain. Never shares a database or bucket with production.
  - Speaches (both apps) has `STT_MODEL_TTL=300` and `TTS_MODEL_TTL=0` (Nov 18): the Whisper model
    unloads after 5 idle minutes instead of staying in memory (it held 0.9–1.4 GB all day, about
    $23 a month for both). The first voice note after a quiet spell waits about 6 s more (model
    load 5.4 s on staging, warm transcription 1.4 s). On its own the unload freed nothing: the
    process kept the memory (1.22 GB idle). So Speaches also has `MALLOC_ARENA_MAX=2`,
    `MALLOC_MMAP_THRESHOLD_=131072` and `MALLOC_TRIM_THRESHOLD_=131072` (Nov 18; glibc settings,
    transcripts unchanged), which hand freed memory back: idle is 0.22 GB after a restart and
    0.70 GB once a voice note has loaded the model (measured on staging), about $5 a month saved
    per app. The rest is the Whisper libraries and file cache; no setting frees it
    (`MKL_DISABLE_FAST_MM=1` was tried and did nothing). Over the next days production settled
    near 0.37 GB as the file cache was reclaimed.
  - Staging's Speaches sleeps when idle (Railway Serverless, Nov 18; production stays always on):
    it sleeps 5–10 minutes after its last traffic and costs nothing asleep. The setting only reaches
    a container created after it is turned on, so it needs a new deploy, not "redeploy" (which reran
    the old settings). A sleeping Speaches fails the first request at once (`fetch failed`) rather
    than holding it; it is up about 10 s later. So the app (both apps; `SPEACHES_WAKE_RETRY_MS` in
    `src/transcription/speaches.ts`) retries a voice note that can't connect every 2 s for up to
    30 s: the first one after a quiet spell on staging waits about 20 s, and on production a note
    that arrives while Speaches restarts keeps its words. A normal voice note isn't slowed: only a
    failed connection waits.
- **App variables** (names only): `DATABASE_URL`, `SENDBLUE_API_KEY_ID`, `SENDBLUE_API_KEY_SECRET`,
  `SENDBLUE_NUMBER`, `SENDBLUE_WEBHOOK_SECRET`, `ANTHROPIC_API_KEY`, `ALLOWED_NUMBERS`
  (who gets replies, nudges and memory; `*` means everyone, set on production at launch, Nov 3 2026),
  `DEV_NUMBERS` (Yanni's and Stamati's numbers), `BUCKET_*`, `SPEACHES_URL`,
  `SPEACHES_API_KEY`, `LOG_LEVEL`, `CONSOLE_PASSWORD` (the founders' shared console password),
  `CONSOLE_SESSION_SECRET` (signs console cookies; a long random string), optional `CONSOLE_NAMES`
  (default `Yanni,Stamati`), `APP_ENV` (`staging` on the staging app only; unset means production),
  optional `DEV_COMMANDS` (`on`/`off`: whether dev numbers can text `reset` and `jump`; unset means on
  for staging and **off for production**, which answers "reset is off on production" instead).
  Production has `DEV_COMMANDS=off` set explicitly: to use them there for a while, change it to `on`
  (Railway redeploys), then back to `off`. Optional `TYPING_HOLD_SECONDS` (#16: longest a ready reply
  waits while the tester is typing; default 30, `0` turns the hold off without a code change).
  Optional `REPLY_GRACE_SECONDS` (#132: how long a ready reply waits for a late typing signal or
  another text before it goes out, and again after a hold ends on "stopped"; default 2.5, decimals
  allowed, `0` turns it off). `RAILPACK_DEPLOY_APT_PACKAGES` includes `ffmpeg` on both apps (#185:
  iPhone .caf voice notes are stored as AAC .m4a so the console plays them in Chrome: AAC is copied,
  anything else re-encoded, #217: iMessage notes are Opus with no header in the .caf, so they can't be
  copied into .ogg; `/health` reports `ffmpeg`; without it voice notes stay .caf and nothing else breaks).
  Likewise iPhone HEIC photos are stored as full-size JPEGs (Dec 3 2026, `heic-convert` in the app, no new
  service), since Chrome can't show HEIC; if conversion fails the HEIC is kept. Those stored before were
  converted once inside each app with `node dist/media/heic-backfill-cli.js` (lists) then `--write`.
  `GEMINI_API_KEY` (#163: Gemini watches videos; a separate key per app, prepaid credits with
  auto-reload and a monthly limit in Google AI Studio; without it the coach is told it can't watch
  videos) and optional `GEMINI_MODEL` (default `gemini-3.8-flash`). `/health?deep=1` pings Gemini.
  #282: the same key transcribes onboarding-call recordings (`GEMINI_TRANSCRIBE_MODEL`, default
  `gemini-3.5-transcribe`): cut by ffmpeg into pieces of 25 minutes or less (Gemini's limit with speaker labels is
  30) and sent at once, so call audio goes to Google as tester videos do. Voice notes stay on Speaches.
  The transcriber calls Gemini's `v1beta` API (the SDK defaults to `v1`, which rejects `audioTranscriptionConfig`)
  and builds the transcript from each part's `audioTranscription` (`[spk:0] ...`), since `response.text` drops speakers.
  Model: `claude-sonnet-5-5`. Staging has its own `DATABASE_URL`, `BUCKET_*`, `SPEACHES_*`,
  `CONSOLE_PASSWORD` and `CONSOLE_SESSION_SECRET` (and may have its own `SENDBLUE_WEBHOOK_SECRET`);
  the same Sendblue keys and number; `ALLOWED_NUMBERS`/`DEV_NUMBERS` founders only (with `*`, staging
  still answers only dev numbers routed to it, #82); ideally its own
  low-limit `ANTHROPIC_API_KEY`.
- **Founder console:** https://app-production-354a.up.railway.app/console (same app, no separate
  service). Staging has its own console at the staging app's domain, with a STAGING banner. One shared password, a 30-day cookie, your name picked once per device; "Add to Home
  Screen" gives it the ZOH Console name and icon.
- **Sendblue:** AI Agent plan, line +1 917 741 2162. Webhooks for received and outbound status point
  at both apps' `/webhooks/sendblue` (Sendblue allows several endpoints per event, each with its own
  optional secret; it can't route by number). Typing indicators (#16, webhook type `typing_indicator`,
  iMessage only) point at both apps' `/webhooks/sendblue/typing` with the same secret; they're never
  stored, only kept in memory to hold a reply while the tester types.
- **One app instance per environment** (#16): each tester's reply line (the draft being written, texts
  waiting, the last typing signal) lives in the app's memory. Two replicas would each answer a burst.
  A restart no longer loses a reply in progress (#381, Dec 8; it used to): once a minute the app picks up texts it
  accepted but never finished handling and puts them back through the reply path, once each (`src/pipeline/resume.ts`).
  It waits 2 minutes from the text's arrival, because Railway starts the new deployment before it stops the old one,
  which may still be finishing that reply: keep `RESUME_AFTER_MS` longer than the draining time below. For the same
  reason a new app doesn't sweep in its first 2 minutes (a slow reply can be older than that and still in the old
  app's hands). A text left
  over a day, or one whose pick-up also fails, raises a founder alert instead; one caught between the send and its
  record isn't sent again. If they text again first, that text's reply takes the unanswered one with it (one reply
  to everything), and the sweep sends nothing for a text once a later one of theirs was answered.
- **Shutdown** (#381): `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60` on the app in both environments (Railway's default
  stopped the old container about 11 s after SIGTERM); the app waits up to 50 s for replies in flight. Config as
  code (`railway.json`) is deprecated, so it's a service variable.
- **Eval key:** locally `ANTHROPIC_API_KEY` in `.env` (gitignored). In Claude Code cloud
  environments use `EVAL_ANTHROPIC_API_KEY` and run with `env -u ANTHROPIC_BASE_URL` (see
  `eval/README.md`). Use a separate key with a low spending limit.
## Decisions to carry forward (beyond `docs/coach-voice.md`)
- Room to think (#308, Dec 2): every coach and console-chat call allows 16,000 output tokens (a ceiling the model
  can't see; 2,000 cut off the hardest calls mid-thought). Effort by moment (`effortFor`, `src/coach/effort.ts`), read
  from the state: high for the planning phase, an onboarding call, deciding the next step (today's step done, its
  reflection closed, the next one not agreed) and the Sunday week talk (after the recap, and the 6 pm recap text);
  medium for everything else, onboarding and an open reflection included (kept fast). Console chat stays medium.
  Each reply's timings carry `claude_effort` and `claude_stop` per call. #312/#313/#314 keep it in step.
- Onboarding calls (#282, #283, Nov 30): every new number starts in the `call` stage (a front desk: questions about
  ZOH and the call, no coaching, nothing ZOH starts; founders get an alert). A founder confirms the goal and first
  step on the tester's Onboarding tab (Dec 1: its own tab, first and opened by default, gone once the summary card
  is approved), with or without recording 1 read: that locks a first plan (day 1 = the
  step), and ZOH texts it. Until the tester locks their plan by text, ZOH starts no text at all (the hold; founders
  follow up by hand). #300 (Dec 1): if they agreed but it didn't lock, a founder presses "They've agreed: lock the
  plan" on the Onboarding tab (the schedule runs from then, the hold lifts, no plan review); during the call ZOH's
  state calls it the plan they started on, not a locked plan. Each text keeps the tools its reply called, a refused
  one with why (`timings.tools`). Text onboarding stays in the code, unused for new numbers; eval cases with no seed
  still start there (`startsOn`). #370 (Dec 6) reverses #312 PR B's "never on an onboarding call, where the founder
  sets it": the Confirm's plan is a placeholder (every day at the minute of confirming), so until a plan is shown ZOH
  and the designer read its days and time as not chosen, and the step designer builds the real plan on the call once
  the first step's reflection lands, with the next step as its first day; one yes (theirs, or a founder's lock) locks
  the plan and agrees the step, for the plan's first day after the call's.
- The step designer can ask (#370, Dec 6): in place of a design it may return one question with its why (status
  `asked` in `step_designs`); ZOH asks it and their answer goes back with the conversation on the next `design_step`,
  with nothing stored between the two. Questions don't count toward the day's six designs; three a day at most, and
  none overnight, after which it designs on its best guesses.
- After the call (#284, Nov 30): recording 2 (also transcribed by Gemini, so it goes to Google too) and a summary
  card a founder edits and approves; approving completes onboarding and touches nothing for the tester. That night's
  memory pass files the call in one pass: all transcript pieces and the approved card go to the writer together,
  with a compare step that deduplicates against existing memory. The card wins where it and the transcript differ;
  lines under "Not true:" are deleted (as forget does). A line merely deleted from the card stays in memory. A memory entry's source is now one of their
  texts or the onboarding call (`source_call_id`, exactly one of the two). ZOH reads the call notes on every reply
  until the call is filed; a card never approved means the call never reaches the memory pages. The call shows as
  one item in the Memory tab's Media section and stays there.
- Staging and production (#82, Nov 1): branches `feature/*` → `dev` (default branch, deploys staging)
  → `main` (production) through a release: `/release` writes plain-language notes, opens the `dev` →
  `main` PR and a "Worth a look" list (suggestions, never blockers); on "ship" it merges, tags
  `v<version>` (`package.json`, bumped on `dev` first) and checks production's health. Hotfixes branch
  off `main` and are merged back into `dev`. An issue is `done` when merged into `dev`; live checks
  happen on staging before a release. Migrations run on staging first.
- One line, two apps (#82): both apps get every webhook. Testers always belong to production; a dev
  number belongs to the app named by `testers.route` (production until it texts `env staging`). Each
  app drops the other's texts before storing anything (no message, media, memory, reply or log line
  with the number), and its scheduler, memory pass, summaries and console sends skip numbers it
  doesn't own. `env staging` / `env production` (dev numbers only) save the route in both apps; only
  the app switched to stores the text and replies with its version. If one app was down, sending the
  command again fixes it. Outbound status events only update messages the app has.
- Back-to-back texts (#16, Nov 2): no fixed wait. ZOH starts replying at once; a text that lands before
  the reply is sent drops the draft (what it already did stays done and is handed on) and one reply
  answers everything. A ready reply waits while Sendblue says they're typing, at most 30 s per hold.
- Starters (#75, replacing the old habit list): Put AI to work for you, Read & learn more, Start
  something on the side, Focus & get more done, Speak & connect better, Get fitter, Eat better, Sleep
  better, Learn a fun skill, plus "Not sure? Let's figure it out together" (a get-to-know-you chat,
  then 2–3 fitted ideas). Off-list asks are narrowed into a starter or declined honestly
  ("something_else" stays as the hidden route). Each starter's "what" note is what's worth learning,
  not a script; every starter needs what, when and how long (Get fitter also where).
- Onboarding asks name and goal together in the first text; no "why" question; no pushiness
  question; asks at most once about apps or tools they already use.
- No push levels (#158, replacing Pushy / Steady / Gentle): every tester gets the one default rhythm
  (up to 3 unanswered texts, `UNANSWERED_CAP`), and how ZOH coaches each person comes from their own
  style requests, what it learned and the team's guidance on the Coaching card (up to 10 lines of 200
  characters; their request beats it). `testers.pushiness` is unused and is dropped in a later release.
- How a tester proves each day's step is **not** fixed per goal: the plan suggests it, using what
  onboarding learned about how they already track it.
- Quiet hours: ZOH never starts a text between 10 pm and 9 am (changeable on request) but always
  replies. Default quiet hours stretch each day to fit that day's step (#48, `quietOn` in
  `src/nudges/schedule.ts`): a night step moves the start to `QUIET_AFTER_FOLLOWUP_MS` after its
  follow-up, a morning step moves the end to its heads-up; a moved time or temporary plan only for its
  own days, and that day ends (and a miss is counted) at the stretched start. Hours the tester chose
  (`quiet_hours_chosen`) never stretch: the coach asks once per step time (`quiet_hours_asked_for`).
  The follow-up goes 5 minutes after the step should be finished (#71, `FOLLOWUP_AFTER_MS`: that
  day's start + its length, or 60 minutes when unknown), at most once, and not if they've already
  checked in. After 3 days of silence ZOH stops automatic texts and the founders decide. One exception
  (#78): the Sunday look-back goes 1 hour after a late Sunday step should be finished (#71), even inside
  quiet hours. Otherwise it goes at 6 pm Sunday, once a week (the `lookback` nudge row, also written when
  the recap happens in conversation), after 3 closed step days, and never while on the slip ladder.
  At the 3-unanswered cap (a silent Sunday) there's no fourth text: the row is `owed` (#110) and
  Monday's morning text (kickoff, after-miss or rest day), or their first reply, gives the recap, then
  marks the row `skipped`; a held recap, a missed evening or a slip-ladder Monday never carries it.
- Nothing is texted or emailed to the founders: flags (declined goals, goal switches, proof gaming,
  went quiet) and each locked plan version to review are saved as console alerts, one per event
  (`raiseAlert`), which the founder console (#10) shows. Since #12 alerts also cover a stop, a
  stopped tester texting again, pause and back from pause, feedback (word for word) and failures (the
  system-down reply or a text that didn't send; at most one per tester per hour). Since #155 they also
  cover the tester's answer to a next step or plan change the founders approved (agreed, changed,
  declined) and a founder text or request that couldn't go out; a sent text only updates its card.
- Console chat (#155): ZOH is the founders' go-between, and everything it would do for them (a note, a
  text, a plan change, a decision) is a draft card until a founder presses its button (named for what happens:
  Send now, Send at 6:00 PM, Approve; #434) or types a yes. The
  "Send exactly this" and "Send now" boxes are gone: word-for-word texts go through a draft too. A
  founder's change to the tester's plan is only a proposal ZOH raises; the plan changes on the tester's
  yes (with their tweak), with no plan-review alert. A stop cancels queued texts and open proposals.
  Since #214 a draft also shows under Needs You until it's confirmed or cancelled (reversing #155's "a
  draft lives only in chat"), and a founder's proposal (plan change or next step) goes on ZOH's next text
  (default), with the morning text, or now as ZOH's own text; a "now" that can't go waits for the next text
  and the founders get an alert.
  The console chat reads only the voice page's voice, not its rule sections (#196, Yanni, Nov 16): if it seems
  confused about why ZOH did something in practice, that may be why (see the note in `src/console/chat.ts`).
- A request ZOH carries in a reply counts only once that reply is sent (#169): until then it's held ("sending"), a
  redraft still carries it, and a reply that's stopped, fails or is the fallback text hands it back.
- Questions (#169, Yanni, Nov 18): a founder's question is a request marked as one, with "Alert me when they answer" on
  by default (switchable on the card). ZOH asks once and listens for 7 days (a dodge too: never asked again, but a
  later answer counts). Answers, dodges and no answer after 24 hours go to Alerts (not Needs you), counted on the
  badge; nothing after a stop. Only questions alert, not every reply.
- Text everyone (#435, Yanni, Dec 13): `/console/blast` sends one word-for-word text, with up to 5 files, to every
  active tester (done onboarding, not stopped, texted in the last 3 days) or to the people named (who skip "active",
  never stop or number ownership). A blast is a `blasts` row plus one founder schedule entry per person
  (`created_by_ref` "blast:<id>"), so quiet hours, stop and breaks hold it like any founder text. Its files are stored
  once under `console/blast/<id>/` (a tester's delete leaves them), read once, and uploaded to Sendblue once at send;
  an upload that fails stops the blast before anyone is texted. A text carries one file, so further files follow as
  their own texts. Failures show as a line under the blast, never as per-tester alerts.
- **Reversed (#435, Yanni, Dec 13): the founders' texts pass the 3-unanswered cap.** The console spec's rule 1 (#10)
  held the founders' exact texts at 3 unanswered. Now the cap and the went-quiet pause count and hold only texts ZOH
  starts on its own; a founder's text (word for word, one ZOH writes at their ask, a blast) neither counts nor is
  held. Stop, quiet hours (unless "send now"), an asked-for break and the onboarding call still hold it. Its card
  shows "hasn't answered the last N texts".
- Founders' files (#168, Yanni, Nov 18): attached in the console chat (+ or a drop, one file, at most 100 MB), kept in
  the bucket under `console/<tester id>/`, read once before the console coach answers (videos by Gemini, documents as
  text, images by Claude). A file goes only as a word-for-word text (never riding a reply or the morning text): ZOH
  writes the line on the card, and a founder can edit it. The file goes up to Sendblue's media host
  (`POST /api/upload-file`) as the text goes out (#407: from our copy, so a text set for days ahead never rides an old
  link) and out with it; one that can't go stops the text too, and the thread line says why. The sent text keeps our
  copy's key, so the console thread shows the file. A text re-made from one with a file keeps the file. Cards show
  queued → sent → delivered (Sendblue's status, which only moves forward) → answered. Uses `@fastify/multipart` for
  the chat form.
- Founders' next steps and plan changes (#434, Dec 13): only one sent as its own text ("now") is a scheduled text,
  linked to the next step; it goes alone and the app marks it raised when it's out. One for the morning or ZOH's next
  fitting text waits on the status sheet (as an entry it went out on its own within a minute): a reply or the morning
  text raises it and records that (`record_next_step`), taken back if that text never goes. ZOH always reads the whole
  proposal and the founders' reasoning, through the entry's link, never the entry's 100-character label. A go-ahead
  whose text can't be scheduled is undone whole (#404).
- Approved wording (#434, Dec 13): any text of its own (a text, a question, a next step, a plan change; now or at a
  set time) can carry the actual words the founders approved on the card (`exact_text`), with their reasoning in the
  entry's `why`. Locked (`adjustable` false: the default for words a founder dictated), or nothing from the tester
  since it was approved or last edited (`reviewed_at`): it goes word for word, no model. Otherwise ZOH reviews it
  alone (send as approved, change the part that no longer fits and say why, or skip; it can't move it), and a review
  that fails or doesn't decide sends the approved words. A skipped next step stays open for ZOH to raise in its own
  words. The morning text and the next fitting reply never carry approved words: ZOH writes those. A queued card is
  edited in one step with its entry, only while the entry is pending.
- Pause (#12): a break the tester asks for, kept in `pauses` (separate from the automatic pause after
  3 silent days). The coach asks why and pushes back once on a weak reason. While one is open ZOH starts
  no texts (founder requests included) but always replies; a step day that ends inside it is never a
  miss. It lifts when they say they're back or when their end date's quiet hours end; a stop closes it.
- Metrics (#13): `/console/metrics`, worked out on each load (no stored numbers), real testers only
  unless "show test accounts". A retention run ends after 3 silent local days; a touch point is a text
  30+ minutes after their last; paused days are left out of runs and active days. Back-off requests are
  pauses plus `back_off` flags (the coach's `flag_back_off`, for fewer texts or less pushing: it offers
  fewer step days or a lighter stretch, else the feedback reply); stops are counted from `stop` alerts.
- Everything for the founders lives in the console, inside the same app: server-rendered pages,
  masked numbers, proofs streamed from the bucket behind the login. Since #63 a tester page is a
  header plus tabs (`?tab=console|texts|memory|progress`); threads load 50 at a time and the page
  checks `/console/testers/:id/updates` every 4 s while visible (polling, no websockets: two founders,
  one cheap read each). Founders' own next steps go through the console chat (`suggest_next_step`),
  not a form. Each alert gets a one-line why
  from a low-effort Claude call (alerts under 2 days old); seeing a plan-to-review alert clears that
  version's needs review. Weekly summaries are written Sunday from 8 am Eastern, once per tester
  with a locked plan. The texting coach only ever sees approved or changed suggestions
  (`suggestionsForCoach`); a founder's own suggestion is saved as approved by them.
- Goals (#9): `tester_goals` holds every goal with its role (focus or dropped; `maintenance` rows and
  `maintenance_checkins` from before #357 stay in the database, ignored); `testers.goal_slug` stays the focus. Each goal has its own streak from its own step days: a plan
  version's `change_kind` says deepen or other (streak goes on) or upgrade (a new streak starts).
- Today's step (#76, Oct 30, reversing part of #9): each step day has its own step, picked by the
  coach and saved on that day's `step_days` row (`set_today_step`, also callable while a nudge is
  written); no plan version or founder review. Plans gain an optional `destination`; the plan's step
  is day 1's. The coach can no longer send a harder step to the founders: only a new focus.
  Each saved step has a `step_kind` (#88): first (day 1), same, easier or harder than the step
  before; Metrics' "Progressed" counts harder days (untagged older days aren't counted).
- Conversation judged by the coach, not by holds (#157, Nov 14, from a measured experiment): how ZOH asks and when it
  moves on comes from principles with their reasons and tagged example exchanges in the voice page, and the per-reply
  state states facts, never orders. Code keeps only hard rules (a yes counts only for a step they've seen, a deepen or
  upgrade is saved only after it's shown and agreed, the reflection's safety net). The #131 soft hold and an outside
  "reviewer" call were tried and removed: on the same eval suite they did no better and the rule-heavy version did worse.
  Details on #157 and #196.
- Reflect before the next step (#211, Nov 18; partly reverses #157's "no code holds"): with judgment alone ZOH kept
  proposing tomorrow in the reply to the first real answer (eval and live). Reflection and the next step are now two
  moments. A **moment can stay closed until ZOH records a fact that opens it, with code guarding the minimum**: while
  today's reflection is open, the next step's section (`nextStep`) isn't loaded, the sheet hides "Next step day", and
  saving tomorrow's step or Sunday's recap is refused. ZOH opens it with `save_reflection` `landed` (what it now
  understands) or `exit` (their words wanting to wrap up); not before one follow-up on a real answer was answered
  (timestamps on `step_days`, so a redone reply can't skip it). It also closes after 30 minutes of their silence
  (`REFLECTION_QUIET_MINUTES`), on any text ZOH starts, at the day's end, on a thin talk and at the safety net; texts ZOH
  starts are never held. The same pattern fits other moments later (onboarding into the plan, the turn to the week).
- Next steps (#9): the coach's idea for a new focus and a tester's request for a new goal on top are saved as
  `suggestions` waiting for the founders and never reach the tester until approved; a deepen or
  upgrade the tester asks for is made once they've seen the new version and said yes (#157, Nov 14;
  was "right away"), and recorded too. An approved deepen or upgrade
  rides on the next step-day kickoff (or a reply); a new focus is raised in a reply and replaces the
  goal: the old focus is dropped, its streak frozen (#357, Dec 6: maintenance goals, their check-ins
  and the goal cap were removed). Alerts cover milestones (focus only), a second miss, 2 quiet days,
  new-goal requests and the coach being unsure.
- Plans start right away and get founder review in the background; if we'd change something, the
  coach texts "I'd suggest a couple of changes — yes or no?". Moving someone to a harder goal waits
  for our OK.
- Eval: $1 per issue on the branch, up to $3 for a group, plus $4.50 for the release's full run (Nov 14, #197; was
  $0.50 / $1.50), targeted runs (`--case`) by default, full runs only with Yanni's OK; graded against the checks Yanni
  approves in each spec, judged reasonably. A change is judged by comparing its cases, one run each (Nov 15, Yanni,
  for cost: was 3; cases differ far more than runs of one case, so more cases beat more runs), with the stored
  baseline (`eval/baselines/`, committed, one file per case, only ever stored from 3 runs); cases that did worse
  are rerun 3 times, since one run can't put a single case beyond noise, scored by group with margins across cases; a single
  averaged score hid every difference on #157. Haiku grades both sides (in an 8-case calibration it caught 8/8 known
  mistakes and agreed with Sonnet on 97% of checks); `--final` grades with the coach's model. Spend is what the API
  billed, the coach inside the app included (Nov 15): it had been estimated at a fifth of its cost, which hid most
  of the $25 to $32 days of Nov 14 and 15 on the dev key. The release's full run (about $34 estimated) waits for
  Yanni's OK every time rather than raising its $4.50 cap (Yanni, Nov 15).
- **The graded eval is paused** (Yanni, Dec 3, #310): its literal checks and Haiku grading were noisy, sometimes
  wrong and costly, and turning every miss into a rule helped grow the prompt to ~51k characters. Nothing runs it or
  gates on it (builds, reviews, releases, including the release's full run and baseline refresh) until a full review
  designs a better one; the code stays runnable. In its place, an optional **side-by-side** (`npm run side`): old ZOH
  (`dev`, or the last release) and new ZOH on the same simulated cases, each once, no grading, a page committed in
  `eval/side-by-side/` that Yanni reads at `/review` (better / same / worse per case). Up to 5 cases for a feature
  (from `eval/short-list.md` first), up to 20 for a release with significant prompt changes. Same budget: $1 per
  issue, up to $3, and $4.50 for a release's run, spend recorded in the same ledger. Simulated cases only: real
  conversations are for live testing and the beta. The old side runs from its own checkout
  (`.claude/worktrees/side-old`, refreshed every run), never the main folder, which can be stale or dirty.
- Coach memory (#8) is a small wiki per tester in Postgres (no outside search service): pages of
  facts that each cite the text they came from, written by one pass per tester at 3 am their time
  (first run reads back up to 14 days). Photos get a one-line description as they arrive. Search
  is Postgres full-text. Learned preferences need 3 observations on 3 different days, checked in
  code. `npm run memory -- <last 4 digits>` prints a tester's pages (needs `DATABASE_URL`).
  Once a plan is locked, replies and nudges read a cached memory block plus only today's and
  yesterday's texts (at least 30), instead of the last 200; up to 7 lookups a reply (4 searches).
  Each reply's tokens are logged in the message's `timings`.
- Person context and status sheet (#311): what changes overnight is in the cached memory block, in Yanni's
  order (the person card, Current priorities, the planner's brief, Coaching, root facts and map, the focus goal
  page with destination and why, the step history before yesterday, daily summaries, the last 10 files they
  sent, the onboarding call's notes until filed), built once per reply with its clock; replies, scheduled texts
  and the console chat read the same one. Live facts (the plan, today,
  yesterday, streak, takeaways, open items, the week's planned texts as day, time and a short label) are on the
  status sheet; the console's sheet keeps the reference lines a reply no longer carries. One precedence line:
  newest texts > the sheet > Current priorities > the person card > the rest of memory > the planner's brief >
  a planned text's original reason. The block's size is in each answered text's `timings.memory_chars`
  (recorded only, no alert).
- Person notes (#311 PR B, `src/memory/person.ts`, tables `person_notes` and `person_note_runs`): the 3 am
  pass's order per tester is file the day → file the onboarding call → the notes → the planner. One writer call
  on the planner's model (Sonnet) writes the person card (~300 words in six sections, updated nightly, rebuilt
  from scratch on their Sundays) and Current priorities (rewritten nightly), both citing a date and ref per line.
  It runs once per tester-day (failures retry hourly, at most 3; the planner runs anyway and the last notes
  show their "as of" day), only past 3 am local, only once memory is filed through yesterday, and only for
  testers the planner counts as active. It reads only what memory may read (from `memoryStart`: a reset or
  "forget everything" starts it again) and never a forgotten text. Every line passes the Haiku sensitive and
  forget check on its own; a rejected line goes back with its reason, and one still rejected on the third round
  is dropped. "Forget X" drops the lines citing or touching it (the founders' pinned edit too) before the
  replan; "forget everything", a reset and a memory rebuild delete both. Founders see both and edit the card on
  the Progress tab; the edit is pinned and given to the writer every night. Replies re-planning after a goal
  switch read the notes too, and the planner's portrait starts with them. Cost is one Sonnet call (plus one
  per rejected round) and a Haiku check per line, recorded per run in `person_note_runs.cost_usd` with its
  `duration_ms` (no alert).
- Step designer (#312 PR A, `src/coach/designer.ts`, table `step_designs`): the next step is decided in its own
  call, not by the reply. A reply calls `design_step` after a reflection lands (`next_step`), at the end of the
  Sunday week talk (`week`) and when they ask for a different step (`step_change`; when or how much stays the
  reply's call); the 3 am pass designs a step day's kickoff step when none is set (order: file the day → the
  call → person notes → the overnight design → the planner; once per day, not day 1, not for testers the
  planner counts as inactive). Model and effort: `STEP_DESIGNER_MODEL` (default `claude-sonnet-5-5`) and
  `STEP_DESIGNER_EFFORT` (default `high`); the reply drops from high to medium effort on those moments. It reads
  the voice page plus its own rule section (`stepDesigner`, never loaded in replies), the memory block with 28
  days of steps, the sheet, recent texts and its last two weeks of designs with what became of each. Room: 8
  memory searches and 12 lookups, 10 web searches, 10 pages, 4 videos, 12 calls; research stops at 4 minutes and
  one last call (1 minute) must return a design, so never past 5. No holding text (Yanni, Dec 4): the typing bubble
  is shown again every 15 s while it runs. A redraft or retry of a reply not yet sent reuses the same design (10
  minutes at most); once a reply has shown it, asking again designs afresh; scheduled texts wait
  while a reply is being written. At most 6 designs per tester-day; failure, the cap or the time limit gives the
  plan's usual step (or today's again) and a console alert. The next step day's first step can't be saved
  without a design (or a failed try). Each run is logged with its cost, time, lookups and the step ZOH saved,
  shown under the text it answered in the console; a reset and any forget delete a tester's designs.
- Instructions by moment (#200): after onboarding, a reply reads a core (cached on its own, the same for
  every reply in a phase) plus only the parts its moment can use (`partsFor`), cached as a second block;
  a part is left out only when it can't apply in that reply, and a tool call can add one partway through
  (a goal switch brings in making the plan), never drop one. Tools depend only on the phase. That's
  4 cache breakpoints a request (core, parts, memory, the conversation): the API's maximum, so a new
  cached block means merging two. Each reply's parts are in its message's `timings.coach_sections`; each
  nudge's in its log line (`sections`). Onboarding's prompt is unchanged.
- Append-only replies and app notes (#309): a reply is several calls, and each must repeat the one before
  it exactly and only add at the end, or the API finds ZOH's earlier reasoning no longer matches its
  conversation (and, once our account is held to that, drops it or refuses). So the instructions and the
  tool list are fixed for the whole reply; the status sheet and the app's one-off notes go in as system
  messages appended after a user turn ("app notes"); the sheet comes again only when a tool changed it; a
  part reached partway through arrives in an app note; a spent web tool is withdrawn with `tool_removal`
  (beta `mid-conversation-tool-changes-2026-07-01`), so a reply may search a little past 5 in a rare case
  (Yanni, Dec 2: fine); the API caches up to the end itself (top-level `cache_control`), so no marker
  moves. The coach sends `thinking-binding-controls-2026-08-01` with the enforcing field unset: each
  mismatch is logged and kept as `timings.binding_mismatches` (and per case in eval reports); it should
  stay at 0. Measured before the change: 2 in one planning case. A 400 over a system message redoes that
  call the old way (an "unsupported" one switches the coach to it until restart). `APP_NOTES` in
  `src/wiring.ts`; false puts back #200's placement (the sheet at the end of the latest message, labelled as
  the app's, rebuilt every round). Mid-conversation system messages aren't on Claude Sonnet 5: a model
  change must keep that in mind.
- Photo and voice verification (#7): the coach judges proof in its reply (no second Claude call)
  and saves a verdict and a line on what it saw on the day. No proof, no done. Proof-gaming flags
  are saved only.
- More ways to send proof (#163): videos count as proof, watched by Gemini (Yanni, Nov 14: about
  $0.01–0.05 a video, against $0.10–0.25 for frames plus Whisper plus Claude, and it hears the audio
  with the picture). Gemini watches up to the first 20 minutes against today's step and writes an
  account plus a one-line summary; the coach judges from the account and never sees the video.
  Under 18 MB the video goes inline, above it through Gemini's Files API (deleted right after). A
  key or credit problem raises a console alert; any failure tells the coach it couldn't watch it.
  `open_file` re-watches a video with the tester's question. Documents count as proof too. PDFs reach the coach as the file itself
  (Claude reads layout and scans); Word, Excel/CSV, PowerPoint, text, markdown and code files as their
  words; Pages, Numbers, Keynote and old .doc/.ppt are named as files it can't open. Read in full up
  to 100 pages, past that the first 100. A document's words are kept like a transcript (memory search;
  later replies within the two-day window show them like a paste), plus a one-line summary.
  `open_file` reopens any file a tester sent from our copy and reads it afresh. **Every file is kept
  for good** (Yanni, Nov 14), reversing the old 30-day delete of voice-note audio; audio deleted
  before then stays gone (`media_deleted_at`). A video or document they send gets one fixed holding
  text at once (#162; it was after 10 s) ("reading it now 📖" / "watching it now 👀"), recorded with
  `holding` in its timings and not counted as one of ZOH's texts since the proof.
- Information curation (#162): replies and the console chat use Anthropic's web search and web fetch
  (`web_search_20260209` / `web_fetch_20260209`, run inside the Claude call; $10 per 1,000 searches,
  a page costs only its tokens, cut at 8k). Per reply: 5 searches, 5 pages, 2 videos, enforced by
  lowering each call's `max_uses` to what's left (so the tool list changes after a round that
  searched; fine on our account, but Anthropic rejects tool changes mid-conversation on accounts
  made after Aug 31 2026 unless thinking blocks are dropped). No daily cap; each reply's timings
  record `web_searches`, `web_pages`, `video_watches` and `lookups` (what it searched and found), and
  the console's Texts tab shows "🔎 2 · 📖 1 · ~4¢" under it. YouTube: Gemini only, given the link,
  full resolution, first 20 minutes (`watch_video`); no transcript service, as YouTube has no
  terms-compliant way to get other people's transcripts (captions.download needs edit rights, the
  scraping libraries use undocumented endpoints and are blocked from cloud hosts). Gemini's YouTube
  input is a free preview; low resolution would save about 3¢ per 10 minutes if Google starts
  charging. **Only links ZOH saw this turn go out** (their texts, its earlier texts, team requests,
  memory, search results, opened pages; a YouTube link only once watched): one nudge to fix it, then
  the link is removed. **Status texts** go the moment a search, page read or watch starts ("looking
  that up 🔎", "reading it now 📖", "watching it now 👀"), one per kind and at most 2 per reply
  (the holding text counts), never repeated by a redraft. The coach and console chat stream, with a
  2-minute timeout per call, and a reply that has searched isn't retried. No search in texts ZOH
  starts (no morning kickoff search).
- Test mode (#14): a dev number texts `jump 3h`, `jump 2d`, `jump 7:30am` or `jump next`, and that
  tester's own clock (`testers.clock_offset_ms`) walks forward in 5-minute steps, running their
  nudges, day closes, memory pass and Sunday summary on the way; then one ⏩ log line. The jump
  text and log line are never stored as messages (each jump is a row in `jumps`). Only a jumped
  tester's rows are stamped with their clock; everyone else's keep the database's time. `reset`
  goes back to real time and moves their kept history back with it. The walk itself never calls
  Claude; only the texts it sends (and memory for days they texted) do.
- Dev checkpoints (#345): founders can snapshot a staging account (`save <name>`) and load it into their
  own account (`load <name>`), or export a production tester's data to staging. One bundle format for both.
  **Text commands** (dev numbers, staging only): `save <name>`, `load <name>` (auto-saves first), `clock real`,
  `checkpoint`, `checkpoints`. **Console**: save/delete/import on staging, export button on production (requires
  `checkpoint_ok` on the tester's row). **Production export**: the console export button writes the bundle to
  production's bucket under `exports/`, shows a pre-signed URL (1 hour); the staging console's import form downloads
  it. The export is deleted after 24 hours. **Version upgrade**: a bundle from an older migration is loaded into
  PGlite at that version, migrations run forward, then the upgraded rows are imported. **Limit**: data migrations
  that use "now" (like 0042) run at import time, not at the checkpoint's moment — correct for a fresh export, noted
  for old checkpoints. `checkpoint_ok` set for George: "agreed on onboarding call, Dec 2026".
- Context degrades instead of failing (#344, after a missing table made every staging reply the system-down
  reply, Dec 5). Only the recent texts (and the tester's own record) are essential. A reply is tried as before,
  retries included; once they're spent, one more try allows gaps: every other read of the status sheet and the
  memory block goes through `read` (`src/coach/gaps.ts`), a read that fails is left out, and one line at the top of
  its block tells ZOH which pieces couldn't be loaded ("unknown, not empty"). A text ZOH starts does the same on the
  last of its three attempts. The founders get one alert per tester, piece and day. While a piece the saves work
  from is missing (their goal, plan and answers, today's or the next step's record, the proof they sent, approved
  next steps, the week's look-back, their onboarding call: every piece a save decides from), `runTool` saves nothing
  and says so; a reply with any gap marks none of the founders' due texts as carried in it; anything else missing blocks nothing (decided in code, not by ZOH: the saving code
  reads the same sheet). The request a text was started to carry is never a gap. Off by default (`allowGaps`, on in
  wiring), so a broken read still fails a test loudly. A new piece of context gets all this by being read the same
  way. This reverses an earlier choice: a scheduled text that fails every attempt now alerts whoever created it,
  not only the founders' own and asked-for texts.
- Deleting a tester (#432, after a spam number reached production on Dec 12 with no way to remove it). The
  console's Delete (the menu on a tester's card on the home page, then a confirm page that takes the number's last 4
  digits) is the app's own path for
  removing a number, on production too: it removes the tester and everything that cascades from it, the texts stored
  under the number, and its bucket files (the registry's storage-key columns, the number's `media/` folder, its
  `exports/`, and its own auto-saves and home checkpoint; named checkpoints are shared fixtures and stay). "Also block
  this number" (on by default) adds it to `blocked_numbers` (one list per app): the webhook drops a blocked number's
  texts before anything is stored; Settings (the console's corner menu) lists them with Unblock. Unticked, nothing is
  kept, for a real tester who asks to be deleted. Every text ZOH sends passes `onlyToTesters` (wiring), so a text
  that was being written when its tester was deleted never goes out; a delete waits 30 seconds for a reply in
  progress and refuses if it's still running. Sendblue's own record of the conversation is outside this.
- The launch plan doc is the source for timeline and strategy. The coach voice page in Yanni's
  Business Ideas doc is an older copy; `docs/coach-voice.md` is the real one.

## Outside limits
- **Sendblue:** replies within 24 hours of a tester's last text are unlimited; after that the coach
  can still text first, up to 200 contacts per line per day; 150 outbound texts in a row with no
  reply is the only other cap. Photo links expire after 30 days (we keep our own copy). Its largest
  inbound file isn't documented (its upload API caps at 100 MB); we download up to 500 MB, with two
  minutes to do it (#163), and tell the coach when a file was too big. Outbound files (#168) go through its
  upload endpoint, documented at "Maximum file size: 100 MB" (https://docs.sendblue.com/api-v2/media/); whether
  text plus file arrives as one message or two bubbles, and whether an SMS tester's file ever reports delivered,
  are to be checked live.
  Sending speed (#435, from Sendblue's docs, Dec 13): about 10 sends a second (100 requests per 10 seconds per
  account); a send over a limit is declined, not queued. Outbound-first plans also cap "new contacts" (no
  conversation in 30 days) at 15 an hour and 50 a day per line; whether that applies to our AI Agent plan is
  unconfirmed. A blast sends one person after another from the dispatcher's tick, well under these.
  https://docs.sendblue.com/limits/
- **Sendblue opt-out:** Sendblue keeps its own opt-out list (STOP, QUIT, END, REVOKE, OPT OUT,
  CANCEL, UNSUBSCRIBE; START opts back in) and refuses every send to a number on it, the stop
  confirmation included. When a stopped tester texts us again, the app calls
  `POST /api/v2/contacts/opt-out` with `opted_out: false` before replying (#12). That only lets the
  reply through: since #109 they stay stopped in ZOH (nothing it starts goes out) until they say a clear
  yes to restarting (`restart_coaching`), which records the stopped stretch as a closed pause. Turning the filter off,
  narrowing its match, and whether Sendblue sends its own STOP reply need Sendblue support (#30).
- **Reply speed:** about 2 to 4 seconds after a text arrives (measured live Oct 27: 1.8 to 4.3 s); a
  reply that searches and opens pages takes about 20 to 60 s (#162), with a status text first.
