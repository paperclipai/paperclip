-- paperclip:migration-compat online_compatible: Adds nullable or constant-default columns and builds both indexes concurrently before retiring the old index. Persistent chat writes retain the same unique key.
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "conversation_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "user_workspace_preferences" ADD COLUMN IF NOT EXISTS "chat_rail_pins" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "issues_persistent_conversation_idx" ON "issues" USING btree ("company_id","conversation_agent_id","conversation_user_id") WHERE "issues"."conversation_thread_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "issues_conversation_thread_idx" ON "issues" USING btree ("company_id","conversation_agent_id","conversation_user_id","conversation_thread_id") WHERE "issues"."conversation_thread_id" is not null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "issues_conversation_identity_idx";
