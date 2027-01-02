-- paperclip:migration-compat online_compatible: New tables and nullable or defaulted columns are additive, foreign keys on existing tables are added NOT VALID, and the index on issue_comments is built CONCURRENTLY, so the previous release keeps working and no table is scanned under a lock. The last statement marks the stops of handed-off tasks from before this release as known, so the release does not report them all at once.
CREATE TABLE IF NOT EXISTS "chat_update_preferences" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"level" text DEFAULT 'results' NOT NULL,
	"note" text,
	"updated_by_type" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "issue_comment_reactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"comment_id" uuid NOT NULL,
	"emoji" text NOT NULL,
	"user_id" text,
	"agent_id" uuid,
	"created_by_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_comment_reactions_one_actor" CHECK (("issue_comment_reactions"."user_id" IS NULL) <> ("issue_comment_reactions"."agent_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "chat_completion_deliveries" ADD COLUMN IF NOT EXISTS "outcome" text DEFAULT 'done' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_completion_deliveries" ADD COLUMN IF NOT EXISTS "event_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_task_handoffs" ADD COLUMN IF NOT EXISTS "source_comment_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "reply_to_comment_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_update_preferences" DROP CONSTRAINT IF EXISTS "chat_update_preferences_conversation_id_issues_id_fk";--> statement-breakpoint
ALTER TABLE "chat_update_preferences" ADD CONSTRAINT "chat_update_preferences_conversation_id_issues_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_update_preferences" DROP CONSTRAINT IF EXISTS "chat_update_preferences_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "chat_update_preferences" ADD CONSTRAINT "chat_update_preferences_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" DROP CONSTRAINT IF EXISTS "issue_comment_reactions_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" ADD CONSTRAINT "issue_comment_reactions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" DROP CONSTRAINT IF EXISTS "issue_comment_reactions_issue_id_issues_id_fk";--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" ADD CONSTRAINT "issue_comment_reactions_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" DROP CONSTRAINT IF EXISTS "issue_comment_reactions_comment_id_issue_comments_id_fk";--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" ADD CONSTRAINT "issue_comment_reactions_comment_id_issue_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" DROP CONSTRAINT IF EXISTS "issue_comment_reactions_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" ADD CONSTRAINT "issue_comment_reactions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" DROP CONSTRAINT IF EXISTS "issue_comment_reactions_created_by_run_id_heartbeat_runs_id_fk";--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" ADD CONSTRAINT "issue_comment_reactions_created_by_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("created_by_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "issue_comment_reactions_user_uq" ON "issue_comment_reactions" USING btree ("comment_id","emoji","user_id") WHERE "issue_comment_reactions"."user_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "issue_comment_reactions_agent_uq" ON "issue_comment_reactions" USING btree ("comment_id","emoji","agent_id") WHERE "issue_comment_reactions"."agent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_comment_reactions_issue_idx" ON "issue_comment_reactions" USING btree ("company_id","issue_id");--> statement-breakpoint
ALTER TABLE "chat_task_handoffs" DROP CONSTRAINT IF EXISTS "chat_task_handoffs_source_comment_id_issue_comments_id_fk";--> statement-breakpoint
ALTER TABLE "chat_task_handoffs" ADD CONSTRAINT "chat_task_handoffs_source_comment_id_issue_comments_id_fk" FOREIGN KEY ("source_comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "issue_comments" DROP CONSTRAINT IF EXISTS "issue_comments_reply_to_comment_id_issue_comments_id_fk";--> statement-breakpoint
ALTER TABLE "issue_comments" ADD CONSTRAINT "issue_comments_reply_to_comment_id_issue_comments_id_fk" FOREIGN KEY ("reply_to_comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issue_comments_reply_to_idx" ON "issue_comments" USING btree ("reply_to_comment_id") WHERE "issue_comments"."reply_to_comment_id" IS NOT NULL;--> statement-breakpoint
INSERT INTO "chat_completion_deliveries" ("company_id", "task_id", "status_version", "outcome", "event_key", "status")
SELECT handoff."company_id", handoff."task_id", task."status_version", 'stopped', action."id"::text, 'superseded'
FROM "chat_task_handoffs" handoff
JOIN "issues" task ON task."id" = handoff."task_id" AND task."company_id" = handoff."company_id"
JOIN "issue_recovery_actions" action ON action."source_issue_id" = handoff."task_id" AND action."company_id" = handoff."company_id"
WHERE action."status" IN ('active', 'escalated') AND action."owner_type" = 'board'
ON CONFLICT ("task_id", "status_version") DO UPDATE SET "event_key" = excluded."event_key"
WHERE "chat_completion_deliveries"."event_key" = '';