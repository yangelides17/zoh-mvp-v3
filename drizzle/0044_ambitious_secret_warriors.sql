CREATE TABLE "person_note_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"date" date NOT NULL,
	"status" text DEFAULT 'started' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"cost_usd" text,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "person_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"as_of" date NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"pinned" text,
	"edited_by" text,
	"edited_at" timestamp with time zone,
	"cost_usd" text,
	CONSTRAINT "person_notes_tester_kind" UNIQUE("tester_id","kind")
);
--> statement-breakpoint
ALTER TABLE "person_note_runs" ADD CONSTRAINT "person_note_runs_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_notes" ADD CONSTRAINT "person_notes_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "person_note_runs_tester_date_idx" ON "person_note_runs" USING btree ("tester_id","date");