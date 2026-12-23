ALTER TABLE "plugin_jobs" ADD COLUMN "schedule_override" text;--> statement-breakpoint
ALTER TABLE "plugin_jobs" ADD COLUMN "paused_by_operator" boolean DEFAULT false NOT NULL;