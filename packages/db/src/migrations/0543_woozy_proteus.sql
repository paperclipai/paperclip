CREATE TABLE "coordination_dependency_edges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"dependent_record_requirement_id" uuid NOT NULL,
	"watch_kind" text NOT NULL,
	"watch_record_id" uuid,
	"watch_relation_column_key" text,
	"watch_database_id" uuid,
	"watch_issue_id" uuid,
	"watch_record_requirement_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coordination_dependency_edges_watch_kind_check" CHECK ("coordination_dependency_edges"."watch_kind" in ('record', 'relation', 'database', 'issue', 'record_requirement'))
);
--> statement-breakpoint
CREATE TABLE "database_requirement_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"responsibility_id" uuid,
	"requirement_id" uuid NOT NULL,
	"applies_when_cel" text DEFAULT 'true' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_requirement_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"record_requirement_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_requirement_links_role_check" CHECK ("issue_requirement_links"."role" in ('blocked_by', 'fulfills'))
);
--> statement-breakpoint
CREATE TABLE "record_requirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"requirement_id" uuid NOT NULL,
	"source_rule_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"scope_finalized" boolean DEFAULT true NOT NULL,
	"override_outcome" text,
	"resolution_reason" text,
	"resolved_by_user_id" text,
	"resolved_by_agent_id" uuid,
	"resolved_at" timestamp with time zone,
	"review_phase" text,
	"review_requested_at" timestamp with time zone,
	"review_requested_by_user_id" text,
	"review_requested_by_agent_id" uuid,
	"approved_snapshot" jsonb DEFAULT 'null'::jsonb,
	"approval_id" uuid,
	"last_review_note" text,
	"last_reviewed_by_user_id" text,
	"last_reviewed_by_agent_id" uuid,
	"last_reviewed_at" timestamp with time zone,
	"cached_outcome" text DEFAULT 'unmet' NOT NULL,
	"cached_reason" text,
	"cached_progress_label" text,
	"cached_is_stale_review" boolean DEFAULT false NOT NULL,
	"next_eval_at" timestamp with time zone,
	"last_evaluated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_requirements_override_check" CHECK ("record_requirements"."override_outcome" is null or "record_requirements"."override_outcome" in ('waived', 'not_applicable')),
	CONSTRAINT "record_requirements_review_phase_check" CHECK ("record_requirements"."review_phase" is null or "record_requirements"."review_phase" in ('not_requested', 'pending_review', 'changes_requested', 'approved')),
	CONSTRAINT "record_requirements_cached_outcome_check" CHECK ("record_requirements"."cached_outcome" in ('unmet', 'met', 'waived', 'not_applicable'))
);
--> statement-breakpoint
CREATE TABLE "requirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"scope" text DEFAULT 'reusable' NOT NULL,
	"owner_responsibility_id" uuid,
	"owner_database_id" uuid,
	"local_record_id" uuid,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"kind" text NOT NULL,
	"strength" text DEFAULT 'required' NOT NULL,
	"blocks_when_cel" text,
	"predicate" jsonb DEFAULT 'null'::jsonb,
	"review_config" jsonb DEFAULT 'null'::jsonb,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "requirements_scope_check" CHECK ("requirements"."scope" in ('reusable', 'record_local')),
	CONSTRAINT "requirements_kind_check" CHECK ("requirements"."kind" in ('existence', 'state', 'quantity', 'quality', 'temporal')),
	CONSTRAINT "requirements_strength_check" CHECK ("requirements"."strength" in ('required', 'expected', 'optional'))
);
--> statement-breakpoint
CREATE TABLE "responsibility_database_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"responsibility_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "responsibility_permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"responsibility_id" uuid NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" text NOT NULL,
	"can_read" boolean DEFAULT true NOT NULL,
	"can_edit" boolean DEFAULT false NOT NULL,
	"can_manage" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "responsibility_permissions_principal_type_check" CHECK ("responsibility_permissions"."principal_type" in ('user', 'agent', 'member_role'))
);
--> statement-breakpoint
CREATE TABLE "routine_event_triggers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"label" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"watch_database_id" uuid NOT NULL,
	"watch_requirement_id" uuid,
	"event_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"entered_cel" text,
	"filter_cel" text,
	"batch_window_seconds" integer DEFAULT 15 NOT NULL,
	"max_batch_size" integer DEFAULT 50 NOT NULL,
	"next_flush_at" timestamp with time zone,
	"last_fired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_event_triggers_kind_check" CHECK ("routine_event_triggers"."kind" in ('record_event', 'review_event'))
);
--> statement-breakpoint
CREATE TABLE "routine_trigger_event_buffer" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"trigger_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"buffered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "responsibilities" ADD COLUMN "access_mode" text DEFAULT 'company_open' NOT NULL;--> statement-breakpoint
ALTER TABLE "responsibilities" ADD COLUMN "standards_document_id" uuid;--> statement-breakpoint
ALTER TABLE "coordination_dependency_edges" ADD CONSTRAINT "coordination_dependency_edges_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination_dependency_edges" ADD CONSTRAINT "coordination_dependency_edges_dependent_record_requirement_id_record_requirements_id_fk" FOREIGN KEY ("dependent_record_requirement_id") REFERENCES "public"."record_requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination_dependency_edges" ADD CONSTRAINT "coordination_dependency_edges_watch_record_id_records_id_fk" FOREIGN KEY ("watch_record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination_dependency_edges" ADD CONSTRAINT "coordination_dependency_edges_watch_database_id_record_databases_id_fk" FOREIGN KEY ("watch_database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination_dependency_edges" ADD CONSTRAINT "coordination_dependency_edges_watch_issue_id_issues_id_fk" FOREIGN KEY ("watch_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination_dependency_edges" ADD CONSTRAINT "coordination_dependency_edges_watch_record_requirement_id_record_requirements_id_fk" FOREIGN KEY ("watch_record_requirement_id") REFERENCES "public"."record_requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_requirement_rules" ADD CONSTRAINT "database_requirement_rules_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_requirement_rules" ADD CONSTRAINT "database_requirement_rules_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_requirement_rules" ADD CONSTRAINT "database_requirement_rules_responsibility_id_responsibilities_id_fk" FOREIGN KEY ("responsibility_id") REFERENCES "public"."responsibilities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_requirement_rules" ADD CONSTRAINT "database_requirement_rules_requirement_id_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_requirement_links" ADD CONSTRAINT "issue_requirement_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_requirement_links" ADD CONSTRAINT "issue_requirement_links_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_requirement_links" ADD CONSTRAINT "issue_requirement_links_record_requirement_id_record_requirements_id_fk" FOREIGN KEY ("record_requirement_id") REFERENCES "public"."record_requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_requirement_links" ADD CONSTRAINT "issue_requirement_links_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_requirement_id_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_source_rule_id_database_requirement_rules_id_fk" FOREIGN KEY ("source_rule_id") REFERENCES "public"."database_requirement_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_resolved_by_agent_id_agents_id_fk" FOREIGN KEY ("resolved_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_review_requested_by_agent_id_agents_id_fk" FOREIGN KEY ("review_requested_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_approval_id_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approvals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_requirements" ADD CONSTRAINT "record_requirements_last_reviewed_by_agent_id_agents_id_fk" FOREIGN KEY ("last_reviewed_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requirements" ADD CONSTRAINT "requirements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requirements" ADD CONSTRAINT "requirements_owner_responsibility_id_responsibilities_id_fk" FOREIGN KEY ("owner_responsibility_id") REFERENCES "public"."responsibilities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requirements" ADD CONSTRAINT "requirements_owner_database_id_record_databases_id_fk" FOREIGN KEY ("owner_database_id") REFERENCES "public"."record_databases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requirements" ADD CONSTRAINT "requirements_local_record_id_records_id_fk" FOREIGN KEY ("local_record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requirements" ADD CONSTRAINT "requirements_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responsibility_database_links" ADD CONSTRAINT "responsibility_database_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responsibility_database_links" ADD CONSTRAINT "responsibility_database_links_responsibility_id_responsibilities_id_fk" FOREIGN KEY ("responsibility_id") REFERENCES "public"."responsibilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responsibility_database_links" ADD CONSTRAINT "responsibility_database_links_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responsibility_database_links" ADD CONSTRAINT "responsibility_database_links_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responsibility_permissions" ADD CONSTRAINT "responsibility_permissions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responsibility_permissions" ADD CONSTRAINT "responsibility_permissions_responsibility_id_responsibilities_id_fk" FOREIGN KEY ("responsibility_id") REFERENCES "public"."responsibilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_event_triggers" ADD CONSTRAINT "routine_event_triggers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_event_triggers" ADD CONSTRAINT "routine_event_triggers_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_event_triggers" ADD CONSTRAINT "routine_event_triggers_watch_database_id_record_databases_id_fk" FOREIGN KEY ("watch_database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_event_triggers" ADD CONSTRAINT "routine_event_triggers_watch_requirement_id_requirements_id_fk" FOREIGN KEY ("watch_requirement_id") REFERENCES "public"."requirements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_trigger_event_buffer" ADD CONSTRAINT "routine_trigger_event_buffer_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_trigger_event_buffer" ADD CONSTRAINT "routine_trigger_event_buffer_trigger_id_routine_event_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."routine_event_triggers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_trigger_event_buffer" ADD CONSTRAINT "routine_trigger_event_buffer_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coordination_dependency_edges_dependent_idx" ON "coordination_dependency_edges" USING btree ("dependent_record_requirement_id");--> statement-breakpoint
CREATE INDEX "coordination_dependency_edges_watch_record_idx" ON "coordination_dependency_edges" USING btree ("company_id","watch_record_id") WHERE "coordination_dependency_edges"."watch_record_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "coordination_dependency_edges_watch_database_idx" ON "coordination_dependency_edges" USING btree ("company_id","watch_database_id") WHERE "coordination_dependency_edges"."watch_database_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "coordination_dependency_edges_watch_issue_idx" ON "coordination_dependency_edges" USING btree ("company_id","watch_issue_id") WHERE "coordination_dependency_edges"."watch_issue_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "coordination_dependency_edges_watch_req_idx" ON "coordination_dependency_edges" USING btree ("company_id","watch_record_requirement_id") WHERE "coordination_dependency_edges"."watch_record_requirement_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "database_requirement_rules_database_requirement_uq" ON "database_requirement_rules" USING btree ("database_id","requirement_id");--> statement-breakpoint
CREATE INDEX "database_requirement_rules_database_enabled_pos_idx" ON "database_requirement_rules" USING btree ("company_id","database_id","enabled","position");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_requirement_links_issue_req_role_uq" ON "issue_requirement_links" USING btree ("issue_id","record_requirement_id","role");--> statement-breakpoint
CREATE INDEX "issue_requirement_links_issue_role_idx" ON "issue_requirement_links" USING btree ("company_id","issue_id","role");--> statement-breakpoint
CREATE INDEX "issue_requirement_links_req_role_idx" ON "issue_requirement_links" USING btree ("company_id","record_requirement_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "record_requirements_record_requirement_uq" ON "record_requirements" USING btree ("record_id","requirement_id");--> statement-breakpoint
CREATE INDEX "record_requirements_record_position_idx" ON "record_requirements" USING btree ("company_id","record_id","position");--> statement-breakpoint
CREATE INDEX "record_requirements_requirement_outcome_idx" ON "record_requirements" USING btree ("company_id","requirement_id","cached_outcome");--> statement-breakpoint
CREATE INDEX "record_requirements_pending_reviews_idx" ON "record_requirements" USING btree ("company_id","review_phase") WHERE "record_requirements"."review_phase" = 'pending_review';--> statement-breakpoint
CREATE INDEX "record_requirements_approval_idx" ON "record_requirements" USING btree ("approval_id") WHERE "record_requirements"."approval_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "record_requirements_next_eval_idx" ON "record_requirements" USING btree ("next_eval_at") WHERE "record_requirements"."next_eval_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "requirements_company_reusable_key_active_uq" ON "requirements" USING btree ("company_id","key") WHERE "requirements"."scope" = 'reusable' AND "requirements"."archived_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "requirements_local_record_key_active_uq" ON "requirements" USING btree ("local_record_id","key") WHERE "requirements"."scope" = 'record_local' AND "requirements"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "requirements_company_scope_idx" ON "requirements" USING btree ("company_id","scope","archived_at");--> statement-breakpoint
CREATE INDEX "requirements_company_responsibility_idx" ON "requirements" USING btree ("company_id","owner_responsibility_id");--> statement-breakpoint
CREATE INDEX "requirements_company_database_idx" ON "requirements" USING btree ("company_id","owner_database_id");--> statement-breakpoint
CREATE UNIQUE INDEX "responsibility_database_links_responsibility_database_uq" ON "responsibility_database_links" USING btree ("responsibility_id","database_id");--> statement-breakpoint
CREATE INDEX "responsibility_database_links_responsibility_idx" ON "responsibility_database_links" USING btree ("company_id","responsibility_id","position");--> statement-breakpoint
CREATE INDEX "responsibility_database_links_database_idx" ON "responsibility_database_links" USING btree ("company_id","database_id");--> statement-breakpoint
CREATE UNIQUE INDEX "responsibility_permissions_principal_uq" ON "responsibility_permissions" USING btree ("responsibility_id","principal_type","principal_id");--> statement-breakpoint
CREATE INDEX "responsibility_permissions_company_principal_idx" ON "responsibility_permissions" USING btree ("company_id","principal_type","principal_id");--> statement-breakpoint
CREATE INDEX "routine_event_triggers_watch_database_enabled_idx" ON "routine_event_triggers" USING btree ("company_id","watch_database_id","enabled");--> statement-breakpoint
CREATE INDEX "routine_event_triggers_routine_idx" ON "routine_event_triggers" USING btree ("company_id","routine_id");--> statement-breakpoint
CREATE INDEX "routine_event_triggers_next_flush_idx" ON "routine_event_triggers" USING btree ("next_flush_at") WHERE "routine_event_triggers"."next_flush_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "routine_trigger_event_buffer_trigger_record_uq" ON "routine_trigger_event_buffer" USING btree ("trigger_id","record_id");--> statement-breakpoint
CREATE INDEX "routine_trigger_event_buffer_trigger_buffered_idx" ON "routine_trigger_event_buffer" USING btree ("trigger_id","buffered_at");--> statement-breakpoint
ALTER TABLE "responsibilities" ADD CONSTRAINT "responsibilities_standards_document_id_documents_id_fk" FOREIGN KEY ("standards_document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action NOT VALID;