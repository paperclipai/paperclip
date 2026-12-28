CREATE TABLE "issue_timers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"fire_at" timestamp with time zone NOT NULL,
	"timezone" text,
	"label" text NOT NULL,
	"prompt" text NOT NULL,
	"idempotency_key" text,
	"created_by_agent_id" uuid,
	"created_by_user_id" text,
	"created_by_run_id" uuid,
	"wake_requested_at" timestamp with time zone,
	"fired_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issue_timers" ADD CONSTRAINT "issue_timers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_timers" ADD CONSTRAINT "issue_timers_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_timers" ADD CONSTRAINT "issue_timers_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_timers" ADD CONSTRAINT "issue_timers_created_by_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("created_by_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_timers_company_issue_status_fire_idx" ON "issue_timers" USING btree ("company_id","issue_id","status","fire_at");--> statement-breakpoint
CREATE INDEX "issue_timers_scheduled_fire_at_idx" ON "issue_timers" USING btree ("fire_at") WHERE "issue_timers"."status" = 'scheduled';--> statement-breakpoint
CREATE UNIQUE INDEX "issue_timers_company_issue_idempotency_uq" ON "issue_timers" USING btree ("company_id","issue_id","idempotency_key") WHERE "issue_timers"."idempotency_key" is not null;