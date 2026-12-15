ALTER TABLE "scheduled_board_posts" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_thread_interactions" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_watchdogs" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "routine_revisions" ADD COLUMN "support_session_parts" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "run_identity_contexts" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;