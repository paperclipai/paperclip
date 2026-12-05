CREATE TABLE "user_recent_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"issue_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_recent_tasks" ADD CONSTRAINT "user_recent_tasks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_recent_tasks" ADD CONSTRAINT "user_recent_tasks_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_recent_tasks_company_user_recorded_idx" ON "user_recent_tasks" USING btree ("company_id","user_id","recorded_at");--> statement-breakpoint
CREATE INDEX "user_recent_tasks_issue_idx" ON "user_recent_tasks" USING btree ("issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_recent_tasks_company_user_issue_uq" ON "user_recent_tasks" USING btree ("company_id","user_id","issue_id");