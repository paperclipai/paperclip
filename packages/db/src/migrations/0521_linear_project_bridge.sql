CREATE TABLE "linear_comment_syncs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"linear_issue_id" text NOT NULL,
	"linear_comment_id" text NOT NULL,
	"paperclip_comment_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linear_comment_syncs_direction_check" CHECK ("linear_comment_syncs"."direction" in ('from_linear', 'to_linear'))
);
--> statement-breakpoint
CREATE TABLE "linear_issue_syncs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"linear_issue_id" text NOT NULL,
	"linear_identifier" text NOT NULL,
	"linear_url" text NOT NULL,
	"base" jsonb NOT NULL,
	"comment_baseline_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "linear_project_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"linear_project_id" text NOT NULL,
	"linear_project_name" text NOT NULL,
	"linear_project_url" text,
	"linear_team_id" text NOT NULL,
	"linear_team_key" text NOT NULL,
	"linked_by_user_id" text,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unlinked_at" timestamp with time zone,
	"last_sync_at" timestamp with time zone,
	"last_sync_status" text,
	"last_sync_errors" jsonb,
	"last_sync_summary" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linear_project_links_status_check" CHECK ("linear_project_links"."last_sync_status" is null or "linear_project_links"."last_sync_status" in ('ok', 'partial', 'error'))
);
--> statement-breakpoint
ALTER TABLE "linear_comment_syncs" ADD CONSTRAINT "linear_comment_syncs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_comment_syncs" ADD CONSTRAINT "linear_comment_syncs_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_comment_syncs" ADD CONSTRAINT "linear_comment_syncs_paperclip_comment_id_issue_comments_id_fk" FOREIGN KEY ("paperclip_comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_issue_syncs" ADD CONSTRAINT "linear_issue_syncs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_issue_syncs" ADD CONSTRAINT "linear_issue_syncs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_issue_syncs" ADD CONSTRAINT "linear_issue_syncs_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_project_links" ADD CONSTRAINT "linear_project_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_project_links" ADD CONSTRAINT "linear_project_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "linear_comment_syncs_linear_comment_uq" ON "linear_comment_syncs" USING btree ("linear_comment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "linear_comment_syncs_paperclip_comment_uq" ON "linear_comment_syncs" USING btree ("paperclip_comment_id");--> statement-breakpoint
CREATE INDEX "linear_comment_syncs_issue_idx" ON "linear_comment_syncs" USING btree ("issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "linear_issue_syncs_issue_uq" ON "linear_issue_syncs" USING btree ("issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "linear_issue_syncs_project_linear_issue_uq" ON "linear_issue_syncs" USING btree ("project_id","linear_issue_id");--> statement-breakpoint
CREATE INDEX "linear_issue_syncs_company_idx" ON "linear_issue_syncs" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "linear_project_links_project_uq" ON "linear_project_links" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "linear_project_links_company_idx" ON "linear_project_links" USING btree ("company_id");