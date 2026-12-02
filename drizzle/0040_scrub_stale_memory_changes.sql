-- #307: delete stale memory_changes rows left by past forgets or rebuilds.
-- Entry kinds (added, replaced, closed, corrected) should have entry_id set;
-- page_created should have page_id set. A null FK means the entry or page was
-- deleted (by forget or rebuild) before the scrub code existed.
-- Rows already scrubbed to '(forgotten)' by the new forget path are left alone.
DELETE FROM memory_changes
WHERE summary != '(forgotten)'
  AND (
    (kind IN ('added', 'replaced', 'closed', 'corrected') AND entry_id IS NULL)
    OR
    (kind = 'page_created' AND page_id IS NULL)
  );
