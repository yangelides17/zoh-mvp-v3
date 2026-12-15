ALTER TABLE "memory_entry_accountability" ADD COLUMN "proposal_message_id" uuid;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "planned_day" date;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "decline_commitment_id" uuid;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "missed_basis" text;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "judge_evidence" text;--> statement-breakpoint
ALTER TABLE "person_note_runs" ADD COLUMN "unfiled_atoms" jsonb;--> statement-breakpoint
ALTER TABLE "testers" ADD COLUMN "review_retries" integer;--> statement-breakpoint
ALTER TABLE "testers" ADD COLUMN "review_last_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_proposal_message_id_messages_id_fk" FOREIGN KEY ("proposal_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD CONSTRAINT "memory_entry_accountability_decline_commitment_id_memory_entries_id_fk" FOREIGN KEY ("decline_commitment_id") REFERENCES "public"."memory_entries"("id") ON DELETE set null ON UPDATE no action;