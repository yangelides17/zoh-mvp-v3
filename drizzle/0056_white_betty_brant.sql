ALTER TABLE "memory_entry_accountability" ADD COLUMN "over_delivery" boolean;--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "rhythm_quote" text;--> statement-breakpoint
ALTER TABLE "memory_pages" ADD COLUMN "placement_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_pages" ADD COLUMN "closing_reviewed_at" timestamp with time zone;