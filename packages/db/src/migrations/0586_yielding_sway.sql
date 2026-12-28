CREATE TABLE "project_context_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"asset_id" uuid,
	"relative_path" text,
	"issue_id" uuid,
	"artifact_source" text,
	"artifact_source_id" uuid,
	"metadata" jsonb,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_context_items_kind_check" CHECK ("project_context_items"."kind" in ('file', 'artifact', 'chat')),
	CONSTRAINT "project_context_items_artifact_source_check" CHECK ("project_context_items"."artifact_source" is null or "project_context_items"."artifact_source" in ('document', 'attachment', 'work_product'))
);
--> statement-breakpoint
ALTER TABLE "project_context_items" ADD CONSTRAINT "project_context_items_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_context_items" ADD CONSTRAINT "project_context_items_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_context_items" ADD CONSTRAINT "project_context_items_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_context_items" ADD CONSTRAINT "project_context_items_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_context_items" ADD CONSTRAINT "project_context_items_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_context_items_company_project_idx" ON "project_context_items" USING btree ("company_id","project_id","created_at");--> statement-breakpoint
CREATE INDEX "project_context_items_asset_idx" ON "project_context_items" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "project_context_items_issue_idx" ON "project_context_items" USING btree ("issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_context_items_asset_uq" ON "project_context_items" USING btree ("asset_id") WHERE "project_context_items"."asset_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "project_context_items_project_chat_uq" ON "project_context_items" USING btree ("project_id","issue_id") WHERE "project_context_items"."kind" = 'chat' and "project_context_items"."issue_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "project_context_items_project_artifact_uq" ON "project_context_items" USING btree ("project_id","artifact_source","artifact_source_id") WHERE "project_context_items"."kind" = 'artifact' and "project_context_items"."artifact_source" is not null and "project_context_items"."artifact_source_id" is not null;