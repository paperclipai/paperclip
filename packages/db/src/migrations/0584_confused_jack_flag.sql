ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "undone_run_id" uuid;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issue_comments_undone_issue_idx" ON "issue_comments" USING btree ("issue_id","created_at") WHERE "issue_comments"."undone_at" IS NOT NULL;