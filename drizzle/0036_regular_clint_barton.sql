CREATE TABLE "onboarding_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"recording_key" text,
	"recording_type" text,
	"recording_status" text,
	"recording_detail" text,
	"transcribe_started_at" timestamp with time zone,
	"transcribe_finished_at" timestamp with time zone,
	"transcript" text,
	"notes" text,
	"suggested" jsonb,
	"box" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"touched" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"confirmed_at" timestamp with time zone,
	"confirmed_by" text,
	"plan_locked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_calls_tester_id_unique" UNIQUE("tester_id"),
	CONSTRAINT "onboarding_calls_recording_status_check" CHECK ("onboarding_calls"."recording_status" in ('uploaded', 'transcribing', 'summarizing', 'ready', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "testers" DROP CONSTRAINT "testers_phase_check";--> statement-breakpoint
ALTER TABLE "onboarding_calls" ADD CONSTRAINT "onboarding_calls_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testers" ADD CONSTRAINT "testers_phase_check" CHECK ("testers"."phase" in ('call', 'onboarding', 'planning', 'active'));