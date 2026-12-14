ALTER TABLE "memory_entries" DROP CONSTRAINT "memory_entries_origin_check";--> statement-breakpoint
ALTER TABLE "memory_entry_accountability" ADD COLUMN "needs_confirmation" boolean;--> statement-breakpoint
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_origin_check" CHECK ("memory_entries"."origin" in ('stated', 'inferred', 'migrated'));