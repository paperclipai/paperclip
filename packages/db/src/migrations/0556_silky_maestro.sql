CREATE TABLE "record_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"event_kind" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" text,
	"actor_agent_id" uuid,
	"actor_run_id" uuid,
	"changes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"document_revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_changes_event_kind_check" CHECK ("record_changes"."event_kind" in ('created', 'updated', 'archived', 'restored', 'document_updated', 'relations_changed', 'attachments_changed', 'issues_changed')),
	CONSTRAINT "record_changes_actor_type_check" CHECK ("record_changes"."actor_type" in ('user', 'agent', 'system'))
);
--> statement-breakpoint
ALTER TABLE "document_revisions" ADD COLUMN "storage_mode" text DEFAULT 'snapshot' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD COLUMN "base_revision_number" integer;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD COLUMN "body_length" integer;--> statement-breakpoint
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_actor_agent_id_agents_id_fk" FOREIGN KEY ("actor_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_actor_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("actor_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_document_revision_id_document_revisions_id_fk" FOREIGN KEY ("document_revision_id") REFERENCES "public"."document_revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "record_changes_company_record_gen_idx" ON "record_changes" USING btree ("company_id","record_id","generation","id");--> statement-breakpoint
CREATE INDEX "record_changes_company_database_created_idx" ON "record_changes" USING btree ("company_id","database_id","created_at");