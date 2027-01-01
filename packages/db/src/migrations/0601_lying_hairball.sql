-- paperclip:migration-compat online_compatible: The table and the nullable column are additive, both constraints are NOT VALID, and the replacement unique index for existing chats is built CONCURRENTLY before the old one is dropped, so chat identity stays unique throughout. The previous release never writes the new column and keeps its chat lookups.
CREATE TABLE IF NOT EXISTS "project_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"author_user_id" text NOT NULL,
	"client_request_id" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "conversation_project_id" uuid;--> statement-breakpoint
ALTER TABLE "project_chat_messages" DROP CONSTRAINT IF EXISTS "project_chat_messages_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "project_chat_messages" ADD CONSTRAINT "project_chat_messages_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_chat_messages" DROP CONSTRAINT IF EXISTS "project_chat_messages_project_id_projects_id_fk";--> statement-breakpoint
ALTER TABLE "project_chat_messages" ADD CONSTRAINT "project_chat_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_chat_messages_request_idx" ON "project_chat_messages" USING btree ("project_id","author_user_id","client_request_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_chat_messages_timeline_idx" ON "project_chat_messages" USING btree ("project_id","created_at","id");--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_conversation_project_id_projects_id_fk";--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_conversation_project_id_projects_id_fk" FOREIGN KEY ("conversation_project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_conversation_project_check";--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_conversation_project_check" CHECK ("issues"."conversation_project_id" is null or (
      "issues"."conversation_agent_id" is not null and "issues"."project_id" is not null and "issues"."project_id" = "issues"."conversation_project_id"
    )) NOT VALID;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "issues_direct_conversation_identity_idx" ON "issues" USING btree ("company_id","conversation_agent_id","conversation_user_id") WHERE "issues"."conversation_project_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "issues_project_conversation_identity_idx" ON "issues" USING btree ("company_id","conversation_project_id","conversation_agent_id","conversation_user_id") WHERE "issues"."conversation_project_id" is not null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "issues_conversation_identity_idx";
