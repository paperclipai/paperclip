CREATE TABLE "issue_completion_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"contract_id" uuid NOT NULL,
	"contract_revision" integer NOT NULL,
	"status" text NOT NULL,
	"reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"submission" jsonb NOT NULL,
	"evidence" jsonb NOT NULL,
	"submitted_by_agent_id" uuid,
	"submitted_by_user_id" text,
	"submitted_by_run_id" uuid,
	"reviewed_by_agent_id" uuid,
	"reviewed_by_user_id" text,
	"reviewed_at" timestamp with time zone,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_completion_receipts_status_check" CHECK ("issue_completion_receipts"."status" in ('verified', 'rejected', 'pending_review'))
);
--> statement-breakpoint
CREATE TABLE "issue_task_contracts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"owner_agent_id" uuid,
	"owner_user_id" text,
	"definition_of_done" text NOT NULL,
	"acceptance_check" jsonb NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"retry_allowance" integer DEFAULT 2 NOT NULL,
	"retries_used" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"last_deadline_action_at" timestamp with time zone,
	"created_by_agent_id" uuid,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_task_contracts_status_check" CHECK ("issue_task_contracts"."status" in ('open', 'satisfied', 'overdue', 'exhausted')),
	CONSTRAINT "issue_task_contracts_retry_check" CHECK ("issue_task_contracts"."retry_allowance" between 0 and 10 and "issue_task_contracts"."retries_used" >= 0)
);
--> statement-breakpoint
ALTER TABLE "issue_completion_receipts" ADD CONSTRAINT "issue_completion_receipts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_completion_receipts" ADD CONSTRAINT "issue_completion_receipts_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_completion_receipts" ADD CONSTRAINT "issue_completion_receipts_contract_id_issue_task_contracts_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."issue_task_contracts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_completion_receipts" ADD CONSTRAINT "issue_completion_receipts_submitted_by_agent_id_agents_id_fk" FOREIGN KEY ("submitted_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_completion_receipts" ADD CONSTRAINT "issue_completion_receipts_submitted_by_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("submitted_by_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_completion_receipts" ADD CONSTRAINT "issue_completion_receipts_reviewed_by_agent_id_agents_id_fk" FOREIGN KEY ("reviewed_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_task_contracts" ADD CONSTRAINT "issue_task_contracts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_task_contracts" ADD CONSTRAINT "issue_task_contracts_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_task_contracts" ADD CONSTRAINT "issue_task_contracts_owner_agent_id_agents_id_fk" FOREIGN KEY ("owner_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_task_contracts" ADD CONSTRAINT "issue_task_contracts_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_completion_receipts_issue_created_idx" ON "issue_completion_receipts" USING btree ("company_id","issue_id","created_at");--> statement-breakpoint
CREATE INDEX "issue_completion_receipts_contract_idx" ON "issue_completion_receipts" USING btree ("contract_id","contract_revision");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_task_contracts_company_issue_uq" ON "issue_task_contracts" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE INDEX "issue_task_contracts_open_deadline_idx" ON "issue_task_contracts" USING btree ("deadline_at") WHERE "issue_task_contracts"."status" in ('open', 'overdue');