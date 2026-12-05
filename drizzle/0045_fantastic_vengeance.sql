CREATE TABLE "checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"note" text,
	"taken_at" timestamp with time zone NOT NULL,
	"migration_idx" integer NOT NULL,
	"source_phone" text NOT NULL,
	"bundle_key" text NOT NULL,
	"is_autosave" boolean DEFAULT false NOT NULL,
	"autosave_for" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkpoints_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "testers" ADD COLUMN "checkpoint_ok" text;--> statement-breakpoint
ALTER TABLE "testers" ADD COLUMN "loaded_checkpoint" text;--> statement-breakpoint
ALTER TABLE "testers" ADD COLUMN "loaded_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "checkpoints_name_idx" ON "checkpoints" USING btree ("name");