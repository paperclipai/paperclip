-- paperclip:migration-compat online_compatible: All new tables (teams, team_members, team_skill_sources, environment_access_members) and nullable/defaulted columns are additive; all existing-table FKs and CHECK constraints are added NOT VALID so no table scan runs; all existing-table indexes are built CONCURRENTLY IF NOT EXISTS; all replaced CHECK constraints strictly widen existing enums/shapes to allow 'team' (and 'agent' on connection_grant_members) so the previous release's writes remain valid.
CREATE TABLE IF NOT EXISTS "team_skill_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"skill_source_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "environment_access_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "environment_access_members_subject_type_check" CHECK ("environment_access_members"."subject_type" in ('user', 'agent', 'team'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "team_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_members_subject_type_check" CHECK ("team_members"."subject_type" in ('user', 'agent')),
	CONSTRAINT "team_members_role_check" CHECK ("team_members"."role" in ('lead', 'member'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"icon" text,
	"color" text,
	"default_resource_visibility" text DEFAULT 'team_private' NOT NULL,
	"created_by_user_id" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "teams_default_resource_visibility_check" CHECK ("teams"."default_resource_visibility" in ('company_open', 'team_private'))
);
--> statement-breakpoint
ALTER TABLE "channel_access_members" DROP CONSTRAINT IF EXISTS "channel_access_members_subject_type_check";--> statement-breakpoint
ALTER TABLE "company_secrets" DROP CONSTRAINT IF EXISTS "company_secrets_scope_shape_check";--> statement-breakpoint
ALTER TABLE "responsibility_permissions" DROP CONSTRAINT IF EXISTS "responsibility_permissions_principal_type_check";--> statement-breakpoint
ALTER TABLE "connection_grant_members" DROP CONSTRAINT IF EXISTS "connection_grant_members_subject_type_check";--> statement-breakpoint
ALTER TABLE "connection_grants" DROP CONSTRAINT IF EXISTS "connection_grants_kind_check";--> statement-breakpoint
ALTER TABLE "connection_grants" DROP CONSTRAINT IF EXISTS "connection_grants_subject_check";--> statement-breakpoint
ALTER TABLE "issue_access_grants" DROP CONSTRAINT IF EXISTS "issue_access_grants_subject_type_check";--> statement-breakpoint
ALTER TABLE "issue_access_grants" DROP CONSTRAINT IF EXISTS "issue_access_grants_source_check";--> statement-breakpoint
ALTER TABLE "project_access_members" DROP CONSTRAINT IF EXISTS "project_access_members_subject_type_check";--> statement-breakpoint
ALTER TABLE "record_database_permissions" DROP CONSTRAINT IF EXISTS "record_database_permissions_principal_type_check";--> statement-breakpoint
ALTER TABLE "tool_connection_installs" DROP CONSTRAINT IF EXISTS "tool_connection_installs_target_type_check";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "cases" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "cases" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_endpoints" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "company_secrets" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "decision_queues" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "decision_queues" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "connection_grants" ADD COLUMN IF NOT EXISTS "subject_team_id" uuid;--> statement-breakpoint
ALTER TABLE "pipelines" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "pipelines" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "record_databases" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "responsibilities" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN IF NOT EXISTS "owner_team_id" uuid;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "team_skill_sources" DROP CONSTRAINT IF EXISTS "team_skill_sources_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "team_skill_sources" ADD CONSTRAINT "team_skill_sources_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_skill_sources" DROP CONSTRAINT IF EXISTS "team_skill_sources_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "team_skill_sources" ADD CONSTRAINT "team_skill_sources_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_skill_sources" DROP CONSTRAINT IF EXISTS "team_skill_sources_skill_source_id_company_skill_sources_id_fk";--> statement-breakpoint
ALTER TABLE "team_skill_sources" ADD CONSTRAINT "team_skill_sources_skill_source_id_company_skill_sources_id_fk" FOREIGN KEY ("skill_source_id") REFERENCES "public"."company_skill_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_access_members" DROP CONSTRAINT IF EXISTS "environment_access_members_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "environment_access_members" ADD CONSTRAINT "environment_access_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_access_members" DROP CONSTRAINT IF EXISTS "environment_access_members_environment_id_environments_id_fk";--> statement-breakpoint
ALTER TABLE "environment_access_members" ADD CONSTRAINT "environment_access_members_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" DROP CONSTRAINT IF EXISTS "team_members_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" DROP CONSTRAINT IF EXISTS "team_members_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "teams" DROP CONSTRAINT IF EXISTS "teams_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "team_skill_sources_team_source_uq" ON "team_skill_sources" USING btree ("team_id","skill_source_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_skill_sources_company_source_idx" ON "team_skill_sources" USING btree ("company_id","skill_source_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "environment_access_members_env_subject_uq" ON "environment_access_members" USING btree ("company_id","environment_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "environment_access_members_subject_lookup_idx" ON "environment_access_members" USING btree ("company_id","subject_type","subject_id","environment_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "team_members_team_subject_uq" ON "team_members" USING btree ("team_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_members_subject_lookup_idx" ON "team_members" USING btree ("company_id","subject_type","subject_id","team_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "teams_company_slug_active_uq" ON "teams" USING btree ("company_id","slug") WHERE "teams"."archived_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "teams_company_idx" ON "teams" USING btree ("company_id");--> statement-breakpoint
ALTER TABLE "agents" DROP CONSTRAINT IF EXISTS "agents_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "cases" DROP CONSTRAINT IF EXISTS "cases_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT IF EXISTS "channels_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "chat_endpoints" DROP CONSTRAINT IF EXISTS "chat_endpoints_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "chat_endpoints" ADD CONSTRAINT "chat_endpoints_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "company_secrets" DROP CONSTRAINT IF EXISTS "company_secrets_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "company_secrets" ADD CONSTRAINT "company_secrets_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "decision_queues" DROP CONSTRAINT IF EXISTS "decision_queues_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "decision_queues" ADD CONSTRAINT "decision_queues_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT IF EXISTS "documents_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "folders" DROP CONSTRAINT IF EXISTS "folders_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "connection_grants" DROP CONSTRAINT IF EXISTS "connection_grants_subject_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "connection_grants" ADD CONSTRAINT "connection_grants_subject_team_id_teams_id_fk" FOREIGN KEY ("subject_team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "pipelines" DROP CONSTRAINT IF EXISTS "pipelines_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT IF EXISTS "projects_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "record_databases" DROP CONSTRAINT IF EXISTS "record_databases_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "record_databases" ADD CONSTRAINT "record_databases_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "responsibilities" DROP CONSTRAINT IF EXISTS "responsibilities_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "responsibilities" ADD CONSTRAINT "responsibilities_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "routines" DROP CONSTRAINT IF EXISTS "routines_owner_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "agents_company_owner_team_idx" ON "agents" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "cases_company_owner_team_idx" ON "cases" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "channels_company_owner_team_idx" ON "channels" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "chat_endpoints_company_owner_team_idx" ON "chat_endpoints" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "company_secrets_company_owner_team_idx" ON "company_secrets" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "decision_queues_company_owner_team_idx" ON "decision_queues" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "documents_company_owner_team_idx" ON "documents" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "folders_company_owner_team_idx" ON "folders" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "connection_grants_subject_team_idx" ON "connection_grants" USING btree ("company_id","subject_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "pipelines_company_owner_team_idx" ON "pipelines" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "projects_company_owner_team_idx" ON "projects" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "record_databases_company_owner_team_idx" ON "record_databases" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "responsibilities_company_owner_team_idx" ON "responsibilities" USING btree ("company_id","owner_team_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "routines_company_owner_team_idx" ON "routines" USING btree ("company_id","owner_team_id");--> statement-breakpoint
ALTER TABLE "cases" DROP CONSTRAINT IF EXISTS "cases_visibility_check";--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_visibility_check" CHECK ("cases"."visibility" in ('open', 'private')) NOT VALID;--> statement-breakpoint
ALTER TABLE "channel_access_members" ADD CONSTRAINT "channel_access_members_subject_type_check" CHECK ("channel_access_members"."subject_type" in ('user', 'agent', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "company_secrets" ADD CONSTRAINT "company_secrets_scope_shape_check" CHECK ((
        "company_secrets"."scope" = 'company'
        and "company_secrets"."owner_user_id" is null
        and "company_secrets"."user_secret_definition_id" is null
        and "company_secrets"."owner_agent_id" is null and "company_secrets"."owner_project_id" is null and "company_secrets"."owner_plugin_id" is null and "company_secrets"."owner_team_id" is null
      ) or (
        "company_secrets"."scope" = 'user'
        and "company_secrets"."owner_user_id" is not null
        and "company_secrets"."user_secret_definition_id" is not null
        and "company_secrets"."owner_agent_id" is null and "company_secrets"."owner_project_id" is null and "company_secrets"."owner_plugin_id" is null and "company_secrets"."owner_team_id" is null
      ) or (
        "company_secrets"."scope" = 'instance'
        and "company_secrets"."owner_user_id" is null and "company_secrets"."user_secret_definition_id" is null
        and ("company_secrets"."owner_agent_id" is not null) <> ("company_secrets"."owner_project_id" is not null)
        and "company_secrets"."owner_plugin_id" is not null and "company_secrets"."owner_team_id" is null
      ) or (
        "company_secrets"."scope" = 'team'
        and "company_secrets"."owner_user_id" is null
        and "company_secrets"."user_secret_definition_id" is null
        and "company_secrets"."owner_agent_id" is null and "company_secrets"."owner_project_id" is null and "company_secrets"."owner_plugin_id" is null
      )) NOT VALID;--> statement-breakpoint
ALTER TABLE "responsibility_permissions" ADD CONSTRAINT "responsibility_permissions_principal_type_check" CHECK ("responsibility_permissions"."principal_type" in ('user', 'agent', 'member_role', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "decision_queues" DROP CONSTRAINT IF EXISTS "decision_queues_visibility_check";--> statement-breakpoint
ALTER TABLE "decision_queues" ADD CONSTRAINT "decision_queues_visibility_check" CHECK ("decision_queues"."visibility" in ('open', 'private')) NOT VALID;--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT IF EXISTS "documents_visibility_check";--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_visibility_check" CHECK ("documents"."visibility" in ('open', 'private')) NOT VALID;--> statement-breakpoint
ALTER TABLE "folders" DROP CONSTRAINT IF EXISTS "folders_visibility_check";--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_visibility_check" CHECK ("folders"."visibility" in ('open', 'private')) NOT VALID;--> statement-breakpoint
ALTER TABLE "connection_grant_members" ADD CONSTRAINT "connection_grant_members_subject_type_check" CHECK ("connection_grant_members"."subject_type" in ('user', 'agent', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "connection_grants" ADD CONSTRAINT "connection_grants_kind_check" CHECK ("connection_grants"."kind" in ('organization', 'user', 'agent', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "connection_grants" ADD CONSTRAINT "connection_grants_subject_check" CHECK (("connection_grants"."kind" = 'user' and "connection_grants"."subject_user_id" is not null and "connection_grants"."subject_agent_id" is null and "connection_grants"."subject_team_id" is null) or ("connection_grants"."kind" = 'agent' and "connection_grants"."subject_agent_id" is not null and "connection_grants"."subject_user_id" is null and "connection_grants"."subject_team_id" is null) or ("connection_grants"."kind" = 'team' and "connection_grants"."subject_team_id" is not null and "connection_grants"."subject_user_id" is null and "connection_grants"."subject_agent_id" is null) or ("connection_grants"."kind" = 'organization' and "connection_grants"."subject_user_id" is null and "connection_grants"."subject_agent_id" is null and "connection_grants"."subject_team_id" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "issue_access_grants" ADD CONSTRAINT "issue_access_grants_subject_type_check" CHECK ("issue_access_grants"."subject_type" in ('user', 'agent', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "issue_access_grants" ADD CONSTRAINT "issue_access_grants_source_check" CHECK ("issue_access_grants"."source" in ('explicit', 'assignment', 'project', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "pipelines" DROP CONSTRAINT IF EXISTS "pipelines_visibility_check";--> statement-breakpoint
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_visibility_check" CHECK ("pipelines"."visibility" in ('open', 'private')) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_access_members" ADD CONSTRAINT "project_access_members_subject_type_check" CHECK ("project_access_members"."subject_type" in ('user', 'agent', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "record_database_permissions" ADD CONSTRAINT "record_database_permissions_principal_type_check" CHECK ("record_database_permissions"."principal_type" in ('user', 'agent', 'role', 'team')) NOT VALID;--> statement-breakpoint
ALTER TABLE "routines" DROP CONSTRAINT IF EXISTS "routines_visibility_check";--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_visibility_check" CHECK ("routines"."visibility" in ('open', 'private')) NOT VALID;--> statement-breakpoint
ALTER TABLE "tool_connection_installs" ADD CONSTRAINT "tool_connection_installs_target_type_check" CHECK ("tool_connection_installs"."target_type" in ('company', 'agent', 'team')) NOT VALID;
