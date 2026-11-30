ALTER TABLE "memory_v2_entries" ALTER COLUMN "source_message_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_v2_entries" ADD COLUMN "source_call_id" uuid;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_key" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_type" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_status" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_detail" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_transcript" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "rec2_summary" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "card" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "card_made_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "card_edited" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "card_approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "card_approved_by" text;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "pieces_filed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD COLUMN "filed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_v2_entries" ADD CONSTRAINT "memory_v2_entries_source_call_id_onboarding_calls_id_fk" FOREIGN KEY ("source_call_id") REFERENCES "public"."onboarding_calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_v2_entries" ADD CONSTRAINT "memory_v2_entries_source_check" CHECK (("memory_v2_entries"."source_message_id" is null) <> ("memory_v2_entries"."source_call_id" is null));--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD CONSTRAINT "onboarding_calls_rec2_status_check" CHECK ("onboarding_calls"."rec2_status" in ('uploaded', 'transcribing', 'summarizing', 'ready', 'failed'));