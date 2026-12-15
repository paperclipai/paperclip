ALTER TABLE "issue_comments" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_thread_interactions" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "run_identity_contexts" ADD COLUMN "support_session" boolean DEFAULT false NOT NULL;