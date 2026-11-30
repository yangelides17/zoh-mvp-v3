CREATE TABLE "planner_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'started' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"cost_usd" text,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "planner_runs" ADD CONSTRAINT "planner_runs_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "planner_runs_tester_started_idx" ON "planner_runs" USING btree ("tester_id","started_at");