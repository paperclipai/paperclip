CREATE TABLE "budget_run_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid,
	"project_id" uuid,
	"heartbeat_run_id" uuid,
	"trigger_kind" text DEFAULT 'manual' NOT NULL,
	"outcome" text DEFAULT 'admitted' NOT NULL,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "stop_reason" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "ai_billing_policy" text DEFAULT 'allow_paid' NOT NULL;--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_heartbeat_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("heartbeat_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "budget_run_attempts_company_attempted_at_idx" ON "budget_run_attempts" USING btree ("company_id","attempted_at");--> statement-breakpoint
CREATE INDEX "budget_run_attempts_company_agent_attempted_at_idx" ON "budget_run_attempts" USING btree ("company_id","agent_id","attempted_at");--> statement-breakpoint
CREATE INDEX "budget_run_attempts_company_project_attempted_at_idx" ON "budget_run_attempts" USING btree ("company_id","project_id","attempted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_run_attempts_heartbeat_run_unique_idx" ON "budget_run_attempts" USING btree ("heartbeat_run_id") WHERE "budget_run_attempts"."heartbeat_run_id" is not null;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_ai_billing_policy_check" CHECK ("companies"."ai_billing_policy" in ('allow_paid', 'subscription_only')) NOT VALID;