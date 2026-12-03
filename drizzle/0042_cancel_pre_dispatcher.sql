-- #261 PR 2: one-time cancel of pending entries due before the dispatcher existed.
-- Entries still in their window (due_at < now but too_late_at > now) after a later
-- restart must NOT be cancelled — only this migration, run once at deploy, does it.
UPDATE schedule_entries
SET status = 'cancelled',
    outcome = 'before the dispatcher existed',
    updated_at = NOW()
WHERE status = 'pending'
  AND due_at < NOW();
