CREATE INDEX "memory_daily_summary_gin" ON "memory_daily" USING gin (to_tsvector('english', "summary"));--> statement-breakpoint
CREATE INDEX "memory_entries_text_gin" ON "memory_entries" USING gin (to_tsvector('english', "text" || ' ' || coalesce("detail", '')));--> statement-breakpoint
CREATE INDEX "memory_pages_text_gin" ON "memory_pages" USING gin (to_tsvector('english', "title" || ' ' || coalesce("about", '')));--> statement-breakpoint
CREATE INDEX "messages_text_gin" ON "messages" USING gin (to_tsvector('english', coalesce("content", '') || ' ' || coalesce("transcript", '')));