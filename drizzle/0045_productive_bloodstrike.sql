CREATE TABLE "step_designs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tester_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"day" date NOT NULL,
	"target_date" date NOT NULL,
	"purpose" text NOT NULL,
	"said" text,
	"status" text NOT NULL,
	"result" jsonb,
	"lookups" text,
	"model" text,
	"effort" text,
	"cost_usd" text,
	"duration_ms" integer,
	"error" text,
	"saved_as" text,
	"message_id" uuid
);
--> statement-breakpoint
ALTER TABLE "step_designs" ADD CONSTRAINT "step_designs_tester_id_testers_id_fk" FOREIGN KEY ("tester_id") REFERENCES "public"."testers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "step_designs_tester_target_idx" ON "step_designs" USING btree ("tester_id","target_date");