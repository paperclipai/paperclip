CREATE TABLE "record_database_namespace_permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"namespace_id" uuid NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" text NOT NULL,
	"can_read" boolean DEFAULT true NOT NULL,
	"can_create" boolean DEFAULT true NOT NULL,
	"can_update" boolean DEFAULT true NOT NULL,
	"can_delete" boolean DEFAULT true NOT NULL,
	"can_manage_schema" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_database_namespace_permissions_principal_type_check" CHECK ("record_database_namespace_permissions"."principal_type" in ('user', 'agent', 'role', 'team'))
);
--> statement-breakpoint
CREATE TABLE "record_database_namespaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"path" text NOT NULL,
	"access_mode" text DEFAULT 'company_open' NOT NULL,
	"owner_team_id" uuid,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_database_namespaces_access_mode_check" CHECK ("record_database_namespaces"."access_mode" in ('company_open', 'restricted')),
	CONSTRAINT "record_database_namespaces_path_check" CHECK ("record_database_namespaces"."path" ~ '^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$')
);
--> statement-breakpoint
ALTER TABLE "record_database_namespace_permissions" ADD CONSTRAINT "record_database_namespace_permissions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_database_namespace_permissions" ADD CONSTRAINT "record_database_namespace_permissions_namespace_id_record_database_namespaces_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."record_database_namespaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_database_namespaces" ADD CONSTRAINT "record_database_namespaces_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_database_namespaces" ADD CONSTRAINT "record_database_namespaces_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_database_namespaces" ADD CONSTRAINT "record_database_namespaces_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "record_database_namespace_permissions_ns_principal_uq" ON "record_database_namespace_permissions" USING btree ("namespace_id","principal_type","principal_id");--> statement-breakpoint
CREATE INDEX "record_database_namespace_permissions_company_principal_idx" ON "record_database_namespace_permissions" USING btree ("company_id","principal_type","principal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "record_database_namespaces_company_path_uq" ON "record_database_namespaces" USING btree ("company_id","path");