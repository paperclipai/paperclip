CREATE TABLE "record_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"column_id" uuid,
	"asset_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "record_columns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"kind" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"relation_target_database_id" uuid,
	"paired_column_id" uuid,
	"is_canonical_edge_owner" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "record_database_permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" text NOT NULL,
	"can_read" boolean DEFAULT true NOT NULL,
	"can_create" boolean DEFAULT true NOT NULL,
	"can_update" boolean DEFAULT true NOT NULL,
	"can_delete" boolean DEFAULT true NOT NULL,
	"can_manage_schema" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_database_permissions_principal_type_check" CHECK ("record_database_permissions"."principal_type" in ('user', 'agent', 'role'))
);
--> statement-breakpoint
CREATE TABLE "record_databases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"path" text NOT NULL,
	"name" text NOT NULL,
	"singular_name" text,
	"description" text,
	"icon" text,
	"instructions" text,
	"use_title_in_natural_key" boolean DEFAULT false NOT NULL,
	"natural_key_column_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"access_mode" text DEFAULT 'company_open' NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_databases_access_mode_check" CHECK ("record_databases"."access_mode" in ('company_open', 'restricted')),
	CONSTRAINT "record_databases_path_check" CHECK ("record_databases"."path" ~ '^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$')
);
--> statement-breakpoint
CREATE TABLE "record_issue_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"relationship" text DEFAULT 'related' NOT NULL,
	"note" text,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_issue_links_relationship_check" CHECK ("record_issue_links"."relationship" in ('related', 'work', 'origin', 'output'))
);
--> statement-breakpoint
CREATE TABLE "record_relations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"canonical_column_id" uuid NOT NULL,
	"from_record_id" uuid NOT NULL,
	"to_record_id" uuid NOT NULL,
	"from_position" integer DEFAULT 0 NOT NULL,
	"to_position" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "record_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"name" text NOT NULL,
	"layout" text DEFAULT 'table' NOT NULL,
	"group_by_column_id" uuid,
	"filters" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sorts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"visible_column_ids" jsonb DEFAULT 'null'::jsonb,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_views_layout_check" CHECK ("record_views"."layout" in ('table', 'board'))
);
--> statement-breakpoint
CREATE TABLE "records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"title" text NOT NULL,
	"values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"record_key" text,
	"natural_key_hash" text,
	"document_id" uuid,
	"external_provider" text,
	"external_object_type" text,
	"external_id" text,
	"external_url" text,
	"external_synced_at" timestamp with time zone,
	"generation" integer DEFAULT 1 NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"updated_by_user_id" text,
	"updated_by_agent_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "record_attachments" ADD CONSTRAINT "record_attachments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_attachments" ADD CONSTRAINT "record_attachments_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_attachments" ADD CONSTRAINT "record_attachments_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_attachments" ADD CONSTRAINT "record_attachments_column_id_record_columns_id_fk" FOREIGN KEY ("column_id") REFERENCES "public"."record_columns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_attachments" ADD CONSTRAINT "record_attachments_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_attachments" ADD CONSTRAINT "record_attachments_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_columns" ADD CONSTRAINT "record_columns_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_columns" ADD CONSTRAINT "record_columns_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_columns" ADD CONSTRAINT "record_columns_relation_target_database_id_record_databases_id_fk" FOREIGN KEY ("relation_target_database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_columns" ADD CONSTRAINT "record_columns_paired_column_id_record_columns_id_fk" FOREIGN KEY ("paired_column_id") REFERENCES "public"."record_columns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_database_permissions" ADD CONSTRAINT "record_database_permissions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_database_permissions" ADD CONSTRAINT "record_database_permissions_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_databases" ADD CONSTRAINT "record_databases_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_databases" ADD CONSTRAINT "record_databases_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_issue_links" ADD CONSTRAINT "record_issue_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_issue_links" ADD CONSTRAINT "record_issue_links_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_issue_links" ADD CONSTRAINT "record_issue_links_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_issue_links" ADD CONSTRAINT "record_issue_links_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_relations" ADD CONSTRAINT "record_relations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_relations" ADD CONSTRAINT "record_relations_canonical_column_id_record_columns_id_fk" FOREIGN KEY ("canonical_column_id") REFERENCES "public"."record_columns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_relations" ADD CONSTRAINT "record_relations_from_record_id_records_id_fk" FOREIGN KEY ("from_record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_relations" ADD CONSTRAINT "record_relations_to_record_id_records_id_fk" FOREIGN KEY ("to_record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_relations" ADD CONSTRAINT "record_relations_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_views" ADD CONSTRAINT "record_views_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_views" ADD CONSTRAINT "record_views_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_views" ADD CONSTRAINT "record_views_group_by_column_id_record_columns_id_fk" FOREIGN KEY ("group_by_column_id") REFERENCES "public"."record_columns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_database_id_record_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."record_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_updated_by_agent_id_agents_id_fk" FOREIGN KEY ("updated_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "record_attachments_record_column_pos_idx" ON "record_attachments" USING btree ("company_id","record_id","column_id","position");--> statement-breakpoint
CREATE INDEX "record_attachments_asset_idx" ON "record_attachments" USING btree ("company_id","asset_id");--> statement-breakpoint
CREATE INDEX "record_attachments_database_idx" ON "record_attachments" USING btree ("company_id","database_id");--> statement-breakpoint
CREATE UNIQUE INDEX "record_columns_database_key_active_uq" ON "record_columns" USING btree ("database_id","key") WHERE "record_columns"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "record_columns_database_position_idx" ON "record_columns" USING btree ("database_id","position");--> statement-breakpoint
CREATE INDEX "record_columns_company_database_idx" ON "record_columns" USING btree ("company_id","database_id");--> statement-breakpoint
CREATE INDEX "record_columns_relation_target_idx" ON "record_columns" USING btree ("relation_target_database_id");--> statement-breakpoint
CREATE UNIQUE INDEX "record_database_permissions_database_principal_uq" ON "record_database_permissions" USING btree ("database_id","principal_type","principal_id");--> statement-breakpoint
CREATE INDEX "record_database_permissions_company_principal_idx" ON "record_database_permissions" USING btree ("company_id","principal_type","principal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "record_databases_company_path_active_uq" ON "record_databases" USING btree ("company_id","path") WHERE "record_databases"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "record_databases_company_updated_idx" ON "record_databases" USING btree ("company_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "record_issue_links_record_issue_uq" ON "record_issue_links" USING btree ("record_id","issue_id");--> statement-breakpoint
CREATE INDEX "record_issue_links_company_record_idx" ON "record_issue_links" USING btree ("company_id","record_id");--> statement-breakpoint
CREATE INDEX "record_issue_links_company_issue_idx" ON "record_issue_links" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "record_relations_canonical_edge_uq" ON "record_relations" USING btree ("canonical_column_id","from_record_id","to_record_id");--> statement-breakpoint
CREATE INDEX "record_relations_forward_lookup_idx" ON "record_relations" USING btree ("company_id","canonical_column_id","from_record_id","from_position");--> statement-breakpoint
CREATE INDEX "record_relations_reverse_lookup_idx" ON "record_relations" USING btree ("company_id","canonical_column_id","to_record_id","to_position");--> statement-breakpoint
CREATE INDEX "record_views_database_position_idx" ON "record_views" USING btree ("database_id","position");--> statement-breakpoint
CREATE INDEX "record_views_company_database_idx" ON "record_views" USING btree ("company_id","database_id");--> statement-breakpoint
CREATE INDEX "records_title_search_idx" ON "records" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "records_database_record_key_active_uq" ON "records" USING btree ("database_id","record_key") WHERE "records"."archived_at" IS NULL AND "records"."record_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "records_database_natural_key_hash_active_uq" ON "records" USING btree ("database_id","natural_key_hash") WHERE "records"."archived_at" IS NULL AND "records"."natural_key_hash" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "records_database_external_ref_active_uq" ON "records" USING btree ("database_id","external_provider","external_object_type","external_id") WHERE "records"."archived_at" IS NULL AND "records"."external_provider" IS NOT NULL AND "records"."external_object_type" IS NOT NULL AND "records"."external_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "records_document_id_uq" ON "records" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "records_company_database_updated_idx" ON "records" USING btree ("company_id","database_id","updated_at");--> statement-breakpoint
CREATE INDEX "records_database_position_idx" ON "records" USING btree ("database_id","position","id");