ALTER TABLE "silence_needs" ADD COLUMN "attempted_for_key" text;--> statement-breakpoint
ALTER TABLE "schedule_pointers" ADD CONSTRAINT "schedule_pointers_ref_format" CHECK (
      ("schedule_pointers"."kind" IN ('memory_entry', 'memory_page', 'message') AND "schedule_pointers"."ref" ~ '^[0-9a-f]{8}$')
      OR "schedule_pointers"."kind" IN ('plan', 'goal')
    );