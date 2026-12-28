DROP TABLE "routine_access_members" CASCADE;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "assignee_adapter_overrides" jsonb;