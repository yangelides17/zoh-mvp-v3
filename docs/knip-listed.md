# Knip: listed exports (17 items at knip limit 17)

Each item below is reported by knip but kept for a reason. The limit matches the count.

## Unused file
- `src/checkpoint/upgrade.ts` — used by checkpoint compatibility tests (test/export-import-compat, test/checkpoint-upgrade)

## Unused exports (test-only)
- `SHARED_TABLES` (checkpoint/registry.ts) — used by test/checkpoint-coverage.test.ts
- `META_TABLES` (checkpoint/registry.ts) — used by test/checkpoint-coverage.test.ts
- `KNOWN_NON_FK_UUID_COLUMNS` (checkpoint/registry.ts) — used by test/checkpoint-coverage.test.ts
- `PROMPT_BUDGET_CHARS` (coach/prompt.ts) — used by test/coach.test.ts budget assertions
- `WEEK_LOOKBACK` (coach/prompt.ts) — used by test/lookback.test.ts, test/coach.test.ts
- `fullVoiceInstructions` (coach/prompt.ts) — used by multiple test files (prompt-rules, coaching, coach, console-chat)
- `describeDays` (coach/state.ts) — referenced by the prompt inventory (docs/prompt-inventory.json)
- `STYLE_FOR_TEST` (console/views/layout.ts) — used by test/turn-panel.test.ts
- `moveMilestone` (memory/milestone-tools.ts) — used by test/memory-accountability.test.ts
- `replaceMilestone` (memory/milestone-tools.ts) — used by test/memory-accountability.test.ts, test/boundaries.test.ts
- `HOLDING_TEXTS` (pipeline/inbound.ts) — referenced by the prompt inventory (scripts/prompt-inventory.ts)
- `createAskNowEntry` (schedule/founder-entries.ts) — used by test/founder-entries.test.ts
- `collectTestStrings` (synthetic/loader.ts) — used by test/synthetic.test.ts
- `hitRate` (tracker/streak.ts) — used by test/units.test.ts

## Unused exported types (2, included in the 17)
- `Env` type was deleted; `StepScheduleResult`, `SendblueMessageEvent`, `SendblueTypingEvent` were deleted.
- The 2 remaining are part of the 14 exports above (knip counts types separately but they overlap with the export list).
