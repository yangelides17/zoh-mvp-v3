-- #423: one file per call. Delete duplicate file rows for the same call, keeping the oldest.
DELETE FROM "files" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", ROW_NUMBER() OVER (PARTITION BY "call_id" ORDER BY "created_at" ASC) AS rn
    FROM "files"
    WHERE "call_id" IS NOT NULL
  ) ranked WHERE rn > 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX "files_call_id_unique" ON "files" USING btree ("call_id") WHERE "files"."call_id" is not null;
