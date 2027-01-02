-- paperclip:migration-compat online_compatible: Adds new company_secret_access_members ACL table and additive visibility/privacy_owner_user_id columns on company_secrets (with constant default 'open' and distinct scope = 'restricted' for private secrets so all existing company secrets and all rolling-deploy writes from the previous release keep identical open behavior and never expose restricted secrets); existing-table CHECK constraints are added NOT VALID without table scans; all existing-table indexes are built CONCURRENTLY IF NOT EXISTS without dropping company_secrets_company_name_uq or company_secrets_company_key_uq; and the idempotent scope = 'team' backfill only updates team-scoped rows without blocking or conflicting with previous-release writes.
CREATE TABLE IF NOT EXISTS "company_secret_access_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"secret_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"access_level" text DEFAULT 'use' NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_secret_access_members_subject_type_check" CHECK ("company_secret_access_members"."subject_type" in ('user', 'agent', 'team')),
	CONSTRAINT "company_secret_access_members_access_level_check" CHECK ("company_secret_access_members"."access_level" in ('use', 'manage') and ("company_secret_access_members"."subject_type" <> 'agent' or "company_secret_access_members"."access_level" = 'use'))
);
--> statement-breakpoint
ALTER TABLE "company_secrets" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "company_secrets" ADD COLUMN IF NOT EXISTS "privacy_owner_user_id" text;--> statement-breakpoint
ALTER TABLE "company_secret_access_members" DROP CONSTRAINT IF EXISTS "company_secret_access_members_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "company_secret_access_members" ADD CONSTRAINT "company_secret_access_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_secret_access_members" DROP CONSTRAINT IF EXISTS "company_secret_access_members_secret_id_company_secrets_id_fk";--> statement-breakpoint
ALTER TABLE "company_secret_access_members" ADD CONSTRAINT "company_secret_access_members_secret_id_company_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "company_secret_access_members_secret_subject_uq" ON "company_secret_access_members" USING btree ("secret_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_secret_access_members_subject_lookup_idx" ON "company_secret_access_members" USING btree ("company_id","subject_type","subject_id","secret_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "company_secrets_company_visibility_idx" ON "company_secrets" USING btree ("company_id","visibility");--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "company_secrets_private_team_name_uq" ON "company_secrets" USING btree ("company_id","owner_team_id","name") WHERE "company_secrets"."scope" = 'restricted' and "company_secrets"."visibility" = 'private' and "company_secrets"."owner_team_id" is not null and "company_secrets"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "company_secrets_private_team_key_uq" ON "company_secrets" USING btree ("company_id","owner_team_id","key") WHERE "company_secrets"."scope" = 'restricted' and "company_secrets"."visibility" = 'private' and "company_secrets"."owner_team_id" is not null and "company_secrets"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "company_secrets_private_owner_name_uq" ON "company_secrets" USING btree ("company_id","privacy_owner_user_id","name") WHERE "company_secrets"."scope" = 'restricted' and "company_secrets"."visibility" = 'private' and "company_secrets"."owner_team_id" is null and "company_secrets"."privacy_owner_user_id" is not null and "company_secrets"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "company_secrets_private_owner_key_uq" ON "company_secrets" USING btree ("company_id","privacy_owner_user_id","key") WHERE "company_secrets"."scope" = 'restricted' and "company_secrets"."visibility" = 'private' and "company_secrets"."owner_team_id" is null and "company_secrets"."privacy_owner_user_id" is not null and "company_secrets"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "company_secrets" DROP CONSTRAINT IF EXISTS "company_secrets_visibility_check";--> statement-breakpoint
ALTER TABLE "company_secrets" ADD CONSTRAINT "company_secrets_visibility_check" CHECK ("company_secrets"."visibility" in ('open', 'private')) NOT VALID;--> statement-breakpoint
ALTER TABLE "company_secrets" DROP CONSTRAINT IF EXISTS "company_secrets_scope_shape_check";--> statement-breakpoint
ALTER TABLE "company_secrets" ADD CONSTRAINT "company_secrets_scope_shape_check" CHECK ((
        "company_secrets"."scope" = 'company'
        and "company_secrets"."visibility" = 'open'
        and "company_secrets"."owner_user_id" is null
        and "company_secrets"."user_secret_definition_id" is null
        and "company_secrets"."owner_agent_id" is null and "company_secrets"."owner_project_id" is null and "company_secrets"."owner_plugin_id" is null and "company_secrets"."owner_team_id" is null
      ) or (
        "company_secrets"."scope" = 'restricted'
        and "company_secrets"."visibility" = 'private'
        and "company_secrets"."owner_user_id" is null
        and "company_secrets"."user_secret_definition_id" is null
        and "company_secrets"."owner_agent_id" is null and "company_secrets"."owner_project_id" is null and "company_secrets"."owner_plugin_id" is null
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
UPDATE "company_secrets"
SET "visibility" = 'private'
WHERE "scope" = 'team' AND "visibility" <> 'private';
