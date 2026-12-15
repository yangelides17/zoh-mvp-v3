-- N29: fix existing duplicate order keys and old-format keys before adding uniqueness.
-- Rebalance: for each commitment with milestones, assign sequential integer keys (1, 2, 3…)
-- for open milestones only. Done/dropped milestones get NULL (the code now nulls them on close).
DO $$
DECLARE
  cid uuid;
  rec record;
  seq int;
BEGIN
  FOR cid IN
    SELECT DISTINCT mea.commitment_id
    FROM memory_entry_accountability mea
    JOIN memory_entries me ON me.id = mea.entry_id
    WHERE me.type = 'milestone' AND mea.commitment_id IS NOT NULL
  LOOP
    -- Null out done/dropped milestones first
    UPDATE memory_entry_accountability SET order_key = NULL
    WHERE entry_id IN (
      SELECT me.id FROM memory_entries me
      JOIN memory_entry_accountability mea2 ON me.id = mea2.entry_id
      WHERE me.type = 'milestone' AND mea2.commitment_id = cid
        AND (me.status = 'done' OR me.status = 'dropped')
    );
    -- Rebalance open milestones
    seq := 0;
    FOR rec IN
      SELECT mea.entry_id
      FROM memory_entry_accountability mea
      JOIN memory_entries me ON me.id = mea.entry_id
      WHERE me.type = 'milestone' AND mea.commitment_id = cid
        AND me.status = 'open'
      ORDER BY cast(mea.order_key as double precision) NULLS LAST, me.created_at
    LOOP
      seq := seq + 1;
      UPDATE memory_entry_accountability SET order_key = seq::text WHERE entry_id = rec.entry_id;
    END LOOP;
  END LOOP;
END $$;--> statement-breakpoint
DROP INDEX "mea_order_key_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "mea_order_key_idx" ON "memory_entry_accountability" USING btree ("commitment_id","order_key");
