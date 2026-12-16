CREATE TABLE "memory_entry_accountability" (
	"entry_id" uuid PRIMARY KEY NOT NULL,
	"tester_id" uuid NOT NULL,
	"quoted_yes" text,
	"quote_message_id" uuid,
	"ended_reason" text,
	"route_version" integer DEFAULT 0,
	"commitment_id" uuid,
	"order_key" text,
	"measure_type" text,
	"measure_label" text,
	"measure_amount" numeric,
	"measure_direction" text,
	"is_final" boolean,
	"by_date" date,
	"from_date" date,
	"to_date" date,
	"closed_by_log_id" uuid,
	"closed_on" date,
	"drop_reason" text,
	"serves_commitments" text[],
	"until_date" date,
	"streak_choice" text,
	"streak_choice_reason" text,
	"period" text,
	"rhythm_version_id" uuid,
	"milestone_id" uuid,
	"todo_id" uuid,
	"amount_label" text,
	"amount_value" numeric,
	"proof_file_id" uuid,
	"log_as_of" date,
	"step_id" uuid,
	"log_milestone_id" uuid,
	"judgment_step_id" uuid,
	"verdict" text,
	"verdict_reason" text,
	"verdict_log_ids" text[],
	"constraint_break_notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_type_check";--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_status_check";--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_type_status_check";--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_when_check";--> statement-breakpoint
ALTER TABLE "memory_pages" DROP CONSTRAINT "memory_pages_status_check";--> statement-breakpoint
ALTER TABLE "memory_pages" ADD COLUMN "linked_goal_page_id" uuid;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_entry_id_memory_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."memory_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_quote_message_id_messages_id_fk" FOREIGN KEY ("quote_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_commitment_id_memory_entries_id_fk" FOREIGN KEY ("commitment_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_closed_by_log_id_memory_entries_id_fk" FOREIGN KEY ("closed_by_log_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_rhythm_version_id_memory_entries_id_fk" FOREIGN KEY ("rhythm_version_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_milestone_id_memory_entries_id_fk" FOREIGN KEY ("milestone_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_todo_id_memory_entries_id_fk" FOREIGN KEY ("todo_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_proof_file_id_files_id_fk" FOREIGN KEY ("proof_file_id") REFERENCES "public"."files"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_step_id_memory_entries_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_log_milestone_id_memory_entries_id_fk" FOREIGN KEY ("log_milestone_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_judgment_step_id_memory_entries_id_fk" FOREIGN KEY ("judgment_step_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mea_tester_idx" ON "memory_entry_accountability" USING btree ("tester_id");--> statement-breakpoint
CREATE INDEX "mea_commitment_idx" ON "memory_entry_accountability" USING btree ("commitment_id");--> statement-breakpoint
CREATE INDEX "mea_milestone_idx" ON "memory_entry_accountability" USING btree ("milestone_id");--> statement-breakpoint
CREATE INDEX "mea_step_idx" ON "memory_entry_accountability" USING btree ("step_id");--> statement-breakpoint
CREATE INDEX "mea_log_milestone_idx" ON "memory_entry_accountability" USING btree ("log_milestone_id");--> statement-breakpoint
CREATE INDEX "mea_rhythm_version_idx" ON "memory_entry_accountability" USING btree ("rhythm_version_id");--> statement-breakpoint
CREATE INDEX "mea_order_key_idx" ON "memory_entry_accountability" USING btree ("commitment_id","order_key");--> statement-breakpoint
CREATE INDEX "mea_judgment_step_idx" ON "memory_entry_accountability" USING btree ("judgment_step_id");--> statement-breakpoint
ALTER TABLE "memory_pages" ADD CONSTRAINT "memory_pages_linked_goal_page_id_memory_pages_id_fk" FOREIGN KEY ("linked_goal_page_id") REFERENCES "public"."memory_pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_entries_replaces_idx" ON "memory_entries" USING btree ("replaces_id");--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_type_check" CHECK ("memory_entries"."type" in ('fact', 'note', 'unsure', 'todo', 'event', 'followup', 'result', 'decision', 'milestone', 'commitment', 'rhythm', 'step', 'log', 'judgment'));--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_status_check" CHECK ("memory_entries"."status" in ('current', 'expired', 'open', 'done', 'dropped', 'paused'));--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_type_status_check" CHECK (("memory_entries"."type" in ('fact', 'note', 'unsure', 'result', 'decision', 'judgment') and "memory_entries"."status" in ('current', 'expired'))
          or ("memory_entries"."type" in ('commitment', 'rhythm') and "memory_entries"."status" in ('open', 'done', 'dropped', 'paused'))
          or ("memory_entries"."type" in ('todo', 'event', 'followup', 'milestone', 'step', 'log') and "memory_entries"."status" in ('open', 'done', 'dropped')));--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_when_check" CHECK ("memory_entries"."type" in ('fact', 'note', 'unsure', 'commitment', 'rhythm', 'judgment', 'milestone') or "memory_entries"."when" is not null);--> statement-breakpoint
ALTER TABLE "memory_pages" ADD CONSTRAINT "memory_pages_status_check" CHECK ("memory_pages"."status" in ('active', 'paused', 'done', 'dropped', 'past'));