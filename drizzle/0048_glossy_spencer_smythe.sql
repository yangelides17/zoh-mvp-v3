CREATE TABLE "memory_entry_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"tester_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref_id" text NOT NULL,
	"pages" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_entry_sources_kind_check" CHECK ("memory_entry_sources"."kind" in ('file', 'step_day', 'design_run'))
);
--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_source_check";--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_type_check";--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_type_status_check";--> statement-breakpoint
ALTER TABLE "memory_pages" DROP CONSTRAINT "memory_pages_tier_check";--> statement-breakpoint
ALTER TABLE "memory_entries" ADD COLUMN "value" numeric;--> statement-breakpoint
ALTER TABLE "memory_entries" ADD COLUMN "out_of" numeric;--> statement-breakpoint
ALTER TABLE "memory_entries" ADD COLUMN "unit" text;--> statement-breakpoint
ALTER TABLE "memory_entry_sources" ADD CONSTRAINT "memory_entry_sources_entry_id_memory_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."memory_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_sources" ADD CONSTRAINT "memory_entry_sources_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_entry_sources_entry_idx" ON "memory_entry_sources" USING btree ("entry_id");--> statement-breakpoint
CREATE INDEX "memory_entry_sources_tester_idx" ON "memory_entry_sources" USING btree ("tester_id");--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_type_check" CHECK ("memory_entries"."type" in ('fact', 'note', 'unsure', 'todo', 'event', 'followup', 'result', 'decision', 'milestone'));--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_type_status_check" CHECK (("memory_entries"."type" in ('fact', 'note', 'unsure', 'result', 'decision') and "memory_entries"."status" in ('current', 'expired'))
          or ("memory_entries"."type" in ('todo', 'event', 'followup', 'milestone') and "memory_entries"."status" in ('open', 'done', 'dropped')));--> statement-breakpoint
ALTER TABLE "memory_pages" ADD CONSTRAINT "memory_pages_tier_check" CHECK ("memory_pages"."tier" >= 0 and "memory_pages"."tier" <= 4);