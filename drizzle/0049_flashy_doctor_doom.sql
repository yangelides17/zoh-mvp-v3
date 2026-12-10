CREATE TABLE "file_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_id" uuid NOT NULL,
	"tester_id" uuid NOT NULL,
	"page_from" integer,
	"page_to" integer,
	"seconds_from" numeric,
	"seconds_to" numeric,
	"heading" text,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"message_id" uuid,
	"call_id" uuid,
	"kind" text NOT NULL,
	"name" text,
	"pages" integer,
	"summary" text,
	"status" text DEFAULT 'ready' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "files_source_check" CHECK (("files"."message_id" is not null) <> ("files"."call_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "file_chunks" ADD CONSTRAINT "file_chunks_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_chunks" ADD CONSTRAINT "file_chunks_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_call_id_onboarding_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."onboarding_calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "file_chunks_file_idx" ON "file_chunks" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "file_chunks_tester_idx" ON "file_chunks" USING btree ("tester_id");--> statement-breakpoint
CREATE INDEX "file_chunks_tsv_idx" ON "file_chunks" USING gin (to_tsvector('english', "text"));--> statement-breakpoint
CREATE INDEX "files_tester_idx" ON "files" USING btree ("tester_id");--> statement-breakpoint
CREATE INDEX "files_message_idx" ON "files" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "memory_daily_summary_gin" ON "memory_daily" USING gin (to_tsvector('english', "summary"));--> statement-breakpoint
CREATE INDEX "memory_entries_text_gin" ON "memory_entries" USING gin (to_tsvector('english', "text" || ' ' || coalesce("detail", '')));--> statement-breakpoint
CREATE INDEX "memory_pages_text_gin" ON "memory_pages" USING gin (to_tsvector('english', "title" || ' ' || coalesce("about", '')));--> statement-breakpoint
CREATE INDEX "messages_text_gin" ON "messages" USING gin (to_tsvector('english', coalesce("content", '') || ' ' || coalesce("transcript", '') || ' ' || coalesce("description", '')));