ALTER TABLE "memory_facts" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memory_links" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memory_pages" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "memory_facts" CASCADE;--> statement-breakpoint
DROP TABLE "memory_links" CASCADE;--> statement-breakpoint
DROP TABLE "memory_pages" CASCADE;--> statement-breakpoint
ALTER TABLE "testers" DROP CONSTRAINT "testers_memory_version_check";--> statement-breakpoint
ALTER TABLE "testers" DROP COLUMN "memory_through";--> statement-breakpoint
ALTER TABLE "testers" DROP COLUMN "memory_version";