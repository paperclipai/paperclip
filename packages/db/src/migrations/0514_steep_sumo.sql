CREATE TABLE "standup_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"standup_date" text NOT NULL,
	"done" text NOT NULL,
	"next" text,
	"blockers" text,
	"health" text DEFAULT 'on_track' NOT NULL,
	"run_id" uuid,
	"issue_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "standup_updates" ADD CONSTRAINT "standup_updates_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standup_updates" ADD CONSTRAINT "standup_updates_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standup_updates" ADD CONSTRAINT "standup_updates_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "standup_updates_agent_date_uq" ON "standup_updates" USING btree ("agent_id","standup_date");--> statement-breakpoint
CREATE INDEX "standup_updates_company_date_idx" ON "standup_updates" USING btree ("company_id","standup_date");