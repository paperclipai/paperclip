-- paperclip:migration-compat online_compatible: smoke_runs and smoke_run_steps were removed from Core schema exports and runtime readers in an earlier release; no running release reads or writes these tables.
DROP TABLE IF EXISTS "smoke_run_steps" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "smoke_runs" CASCADE;
