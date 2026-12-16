-- N29: fix existing duplicate order keys and old-format keys before adding uniqueness.
-- Rebalance: for each commitment with milestones, assign sequential integer keys (1, 2, 3…)
-- for ALL milestones (open, done, dropped) so done ones keep their position.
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
    seq := 0;
    FOR rec IN
      SELECT mea.entry_id
      FROM memory_entry_accountability mea
      JOIN memory_entries me ON me.id = mea.entry_id
      WHERE me.type = 'milestone' AND mea.commitment_id = cid
      ORDER BY cast(mea.order_key as double precision) NULLS LAST, me.created_at
    LOOP
      seq := seq + 1;
      UPDATE memory_entry_accountability SET order_key = seq::text WHERE entry_id = rec.entry_id;
    END LOOP;
  END LOOP;
END $$;--> statement-breakpoint
DROP INDEX "mea_order_key_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "mea_order_key_idx" ON "memory_entry_accountability" USING btree ("commitment_id","order_key");
