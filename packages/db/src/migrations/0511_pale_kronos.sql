-- paperclip:migration-compat online_compatible: adds issues.scope with constant default 'board', backfills existing conversation and agent-created rows, adds check constraints as NOT VALID then validates under SHARE UPDATE EXCLUSIVE, and builds both scope indexes CONCURRENTLY. Every statement is idempotent because this file runs outside a transaction.
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "scope" text DEFAULT 'board' NOT NULL;--> statement-breakpoint
UPDATE "issues" SET "scope" = 'chat' WHERE "conversation_agent_id" IS NOT NULL AND "scope" <> 'chat';--> statement-breakpoint
UPDATE "issues" SET "scope" = 'agent' WHERE "conversation_agent_id" IS NULL AND "scope" = 'board' AND ("created_by_agent_id" IS NOT NULL OR "origin_kind" NOT IN ('manual', 'onboarding_first_task'));--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_scope_check", ADD CONSTRAINT "issues_scope_check" CHECK ("issues"."scope" in ('board', 'channel', 'agent', 'chat')) NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_scope_check";--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_conversation_scope_check", ADD CONSTRAINT "issues_conversation_scope_check" CHECK (("issues"."conversation_agent_id" is null) or ("issues"."scope" = 'chat')) NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_conversation_scope_check";--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_company_scope_status_idx" ON "issues" USING btree ("company_id","scope","status");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_company_scope_updated_idx" ON "issues" USING btree ("company_id","scope","updated_at");
