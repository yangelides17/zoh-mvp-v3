CREATE TABLE "goal_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"signal" text NOT NULL,
	"refs" jsonb,
	"status" text DEFAULT 'proposed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rhythm_needs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rhythm_id" uuid NOT NULL,
	"commitment_id" uuid NOT NULL,
	"tester_id" uuid NOT NULL,
	"period" text NOT NULL,
	"period_date" date NOT NULL,
	"step_id" uuid,
	"expected_work_times" text[],
	"met_by" text[],
	"declined_reason" text,
	"review_ran_at" timestamp with time zone,
	"review_attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rhythm_needs_step_unique" UNIQUE("step_id")
);
--> statement-breakpoint
CREATE TABLE "silence_needs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"commitment_id" uuid NOT NULL,
	"tester_id" uuid NOT NULL,
	"milestone_id" uuid,
	"next_wakeup_entry_id" uuid,
	"declined_reason" text,
	"reviewed_for" text,
	"last_review_at" timestamp with time zone,
	"review_attempts" integer DEFAULT 0 NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "silence_needs_commitment_unique" UNIQUE("commitment_id")
);
--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_type_status_check";--> statement-breakpoint
ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_origin_check";--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "needs_confirmation" boolean;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "risk_since" date;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "risk_reason" text;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "over_delivery" boolean;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "rhythm_quote" text;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "judged_by" text;--> statement-breakpoint
ALTER TABLE "memory_pages" ADD COLUMN "placement_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_pages" ADD COLUMN "closing_reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "rule_defaults" ADD COLUMN "window_type" text DEFAULT 'clock' NOT NULL;--> statement-breakpoint
ALTER TABLE "rule_defaults" ADD COLUMN "day_semantics" text;--> statement-breakpoint
ALTER TABLE "rule_defaults" ADD COLUMN "offset_days" integer;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "window_type" text DEFAULT 'clock' NOT NULL;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "day_semantics" text;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "scope" uuid;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "offset_days" integer;--> statement-breakpoint
ALTER TABLE "goal_proposals" ADD CONSTRAINT "goal_proposals_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rhythm_needs" ADD CONSTRAINT "rhythm_needs_rhythm_id_memory_entries_id_fk" FOREIGN KEY ("rhythm_id") REFERENCES "public"."memory_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rhythm_needs" ADD CONSTRAINT "rhythm_needs_commitment_id_memory_entries_id_fk" FOREIGN KEY ("commitment_id") REFERENCES "public"."memory_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rhythm_needs" ADD CONSTRAINT "rhythm_needs_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rhythm_needs" ADD CONSTRAINT "rhythm_needs_step_id_memory_entries_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."memory_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "silence_needs" ADD CONSTRAINT "silence_needs_commitment_id_memory_entries_id_fk" FOREIGN KEY ("commitment_id") REFERENCES "public"."memory_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "silence_needs" ADD CONSTRAINT "silence_needs_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "silence_needs" ADD CONSTRAINT "silence_needs_milestone_id_memory_entries_id_fk" FOREIGN KEY ("milestone_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "silence_needs" ADD CONSTRAINT "silence_needs_next_wakeup_entry_id_schedule_entries_id_fk" FOREIGN KEY ("next_wakeup_entry_id") REFERENCES "public"."schedule_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "goal_proposals_tester_idx" ON "goal_proposals" USING btree ("tester_id");--> statement-breakpoint
CREATE INDEX "goal_proposals_status_idx" ON "goal_proposals" USING btree ("tester_id","status");--> statement-breakpoint
CREATE INDEX "rhythm_needs_tester_date_idx" ON "rhythm_needs" USING btree ("tester_id","period_date");--> statement-breakpoint
CREATE INDEX "rhythm_needs_commitment_idx" ON "rhythm_needs" USING btree ("commitment_id");--> statement-breakpoint
CREATE INDEX "silence_needs_tester_idx" ON "silence_needs" USING btree ("tester_id");--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_scope_memory_entries_id_fk" FOREIGN KEY ("scope") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rules_scope_idx" ON "rules" USING btree ("scope");--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_type_status_check" CHECK (("memory_entries"."type" in ('fact', 'note', 'unsure', 'result', 'decision', 'judgment') and "memory_entries"."status" in ('current', 'expired'))
          or ("memory_entries"."type" in ('commitment', 'rhythm') and "memory_entries"."status" in ('open', 'done', 'dropped', 'paused', 'expired'))
          or ("memory_entries"."type" in ('todo', 'event', 'followup', 'milestone', 'step', 'log') and "memory_entries"."status" in ('open', 'done', 'dropped')));--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_origin_check" CHECK ("memory_entries"."origin" in ('stated', 'inferred', 'migrated'));