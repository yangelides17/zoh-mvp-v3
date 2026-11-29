CREATE TABLE "memory_v2_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"night" date NOT NULL,
	"kind" text NOT NULL,
	"entry_id" uuid,
	"page_id" uuid,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_v2_changes_kind_check" CHECK ("memory_v2_changes"."kind" in ('added', 'replaced', 'closed', 'corrected', 'page_created'))
);
--> statement-breakpoint
CREATE TABLE "planner_briefs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"brief" text NOT NULL,
	"refs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"run_id" text,
	"cost_usd" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rule_defaults" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"guidance" text NOT NULL,
	"days" jsonb NOT NULL,
	"window" jsonb NOT NULL,
	"required" boolean NOT NULL,
	"phase" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"default_id" uuid,
	"default_version" integer,
	"customized" boolean DEFAULT false NOT NULL,
	"source_message_id" uuid,
	"title" text NOT NULL,
	"guidance" text NOT NULL,
	"days" jsonb NOT NULL,
	"window" jsonb NOT NULL,
	"required" boolean NOT NULL,
	"phase" text DEFAULT 'active' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedule_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"too_late_at" timestamp with time zone NOT NULL,
	"purpose" text NOT NULL,
	"why" text NOT NULL,
	"wrong_if" text,
	"exact_text" text,
	"tester_asked" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_by_ref" text,
	"rule_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"outcome" text,
	"message_id" uuid,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "schedule_entries_status_check" CHECK ("schedule_entries"."status" in ('pending', 'claimed', 'sent', 'skipped', 'cancelled', 'missed', 'failed')),
	CONSTRAINT "schedule_entries_created_by_check" CHECK ("schedule_entries"."created_by" in ('planner', 'coach', 'wakeup', 'founder')),
	CONSTRAINT "schedule_entries_too_late_check" CHECK ("schedule_entries"."too_late_at" >= "schedule_entries"."due_at")
);
--> statement-breakpoint
CREATE TABLE "schedule_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid,
	"rule_id" uuid,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"by" text NOT NULL,
	"note" text,
	CONSTRAINT "schedule_events_kind_check" CHECK ("schedule_events"."kind" in ('created', 'changed', 'reviewed', 'woke', 'blocked', 'sent', 'skipped', 'cancelled', 'missed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "schedule_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"other_id" uuid NOT NULL,
	"kind" text NOT NULL,
	CONSTRAINT "schedule_links_kind_check" CHECK ("schedule_links"."kind" in ('follows', 'replaces', 'merged_into'))
);
--> statement-breakpoint
CREATE TABLE "schedule_needs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" uuid NOT NULL,
	"tester_id" uuid NOT NULL,
	"date" date NOT NULL,
	"entry_id" uuid,
	"declined" text,
	CONSTRAINT "schedule_needs_rule_tester_date_unique" UNIQUE("rule_id","tester_id","date")
);
--> statement-breakpoint
CREATE TABLE "schedule_pointers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref" text NOT NULL,
	CONSTRAINT "schedule_pointers_kind_check" CHECK ("schedule_pointers"."kind" in ('memory_entry', 'memory_page', 'message', 'plan', 'goal'))
);
--> statement-breakpoint
ALTER TABLE "memory_v2_changes" ADD CONSTRAINT "memory_v2_changes_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_v2_changes" ADD CONSTRAINT "memory_v2_changes_entry_id_memory_v2_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."memory_v2_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_v2_changes" ADD CONSTRAINT "memory_v2_changes_page_id_memory_v2_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."memory_v2_pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planner_briefs" ADD CONSTRAINT "planner_briefs_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_default_id_rule_defaults_id_fk" FOREIGN KEY ("default_id") REFERENCES "public"."rule_defaults"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_source_message_id_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_entries" ADD CONSTRAINT "schedule_entries_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_entries" ADD CONSTRAINT "schedule_entries_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_events" ADD CONSTRAINT "schedule_events_entry_id_schedule_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."schedule_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_links" ADD CONSTRAINT "schedule_links_entry_id_schedule_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."schedule_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_links" ADD CONSTRAINT "schedule_links_other_id_schedule_entries_id_fk" FOREIGN KEY ("other_id") REFERENCES "public"."schedule_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_needs" ADD CONSTRAINT "schedule_needs_rule_id_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_needs" ADD CONSTRAINT "schedule_needs_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_needs" ADD CONSTRAINT "schedule_needs_entry_id_schedule_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."schedule_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_pointers" ADD CONSTRAINT "schedule_pointers_entry_id_schedule_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."schedule_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_v2_changes_tester_night_idx" ON "memory_v2_changes" USING btree ("tester_id","night");--> statement-breakpoint
CREATE INDEX "planner_briefs_tester_at_idx" ON "planner_briefs" USING btree ("tester_id","at");--> statement-breakpoint
CREATE INDEX "rules_tester_idx" ON "rules" USING btree ("tester_id");--> statement-breakpoint
CREATE INDEX "rules_default_idx" ON "rules" USING btree ("default_id");--> statement-breakpoint
CREATE INDEX "schedule_entries_tester_due_idx" ON "schedule_entries" USING btree ("tester_id","due_at");--> statement-breakpoint
CREATE INDEX "schedule_entries_tester_status_idx" ON "schedule_entries" USING btree ("tester_id","status");--> statement-breakpoint
CREATE INDEX "schedule_events_entry_idx" ON "schedule_events" USING btree ("entry_id");--> statement-breakpoint
CREATE INDEX "schedule_events_rule_idx" ON "schedule_events" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "schedule_links_entry_idx" ON "schedule_links" USING btree ("entry_id");--> statement-breakpoint
CREATE INDEX "schedule_needs_tester_date_idx" ON "schedule_needs" USING btree ("tester_id","date");--> statement-breakpoint
CREATE INDEX "schedule_pointers_entry_idx" ON "schedule_pointers" USING btree ("entry_id");