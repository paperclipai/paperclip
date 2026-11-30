-- paperclip:migration-compat online_compatible: creates new headless board tables (channels, channel_access_members, company_schemas, board_events, scheduled_board_posts, issue_batch_idempotency_keys), adds nullable or constant-default columns to companies, board_api_keys, cli_auth_challenges, issues, and issue_comments, adds NOT VALID foreign-key and check constraints on existing tables then validates under SHARE UPDATE EXCLUSIVE, and builds all indexes on existing tables CONCURRENTLY IF NOT EXISTS. Every statement is idempotent for non-transactional execution.
CREATE TABLE IF NOT EXISTS "channel_access_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_access_members_subject_type_check" CHECK ("channel_access_members"."subject_type" in ('user', 'agent'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"path" text NOT NULL,
	"description" text,
	"visibility" text DEFAULT 'open' NOT NULL,
	"default_project_id" uuid,
	"queue_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by_agent_id" uuid,
	"created_by_user_id" text,
	"created_by_profile" text,
	"archived_at" timestamp with time zone,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channels_visibility_check" CHECK ("channels"."visibility" in ('open', 'private')),
	CONSTRAINT "channels_path_check" CHECK ("channels"."path" ~ '^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$')
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "company_schemas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"description" text,
	"json_schema" jsonb NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"created_by_profile" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_schemas_version_check" CHECK ("company_schemas"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "board_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"channel_id" uuid,
	"channel_path" text,
	"issue_id" uuid,
	"identifier" text,
	"actor_type" text DEFAULT 'system' NOT NULL,
	"actor_id" text,
	"actor_name" text,
	"actor_profile" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "issue_batch_idempotency_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"response_payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scheduled_board_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"target" text NOT NULL,
	"channel_id" uuid,
	"issue_id" uuid,
	"message" text NOT NULL,
	"post_only" boolean DEFAULT false NOT NULL,
	"kv_labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"schema_blocks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"interval_ms" integer,
	"until_at" timestamp with time zone,
	"next_run_at" timestamp with time zone NOT NULL,
	"last_run_at" timestamp with time zone,
	"run_count" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"author_user_id" text,
	"author_agent_id" uuid,
	"author_profile" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_board_posts_status_check" CHECK ("scheduled_board_posts"."status" in ('scheduled', 'cancelled', 'completed'))
);
--> statement-breakpoint
ALTER TABLE "board_api_keys" ADD COLUMN IF NOT EXISTS "company_id" uuid;--> statement-breakpoint
ALTER TABLE "board_api_keys" ADD COLUMN IF NOT EXISTS "locked_profile" text;--> statement-breakpoint
ALTER TABLE "board_api_keys" ADD COLUMN IF NOT EXISTS "scopes" jsonb;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cli_auth_challenges" ADD COLUMN IF NOT EXISTS "challenge_kind" text DEFAULT 'board' NOT NULL;--> statement-breakpoint
ALTER TABLE "cli_auth_challenges" ADD COLUMN IF NOT EXISTS "requested_agent_name" text;--> statement-breakpoint
ALTER TABLE "cli_auth_challenges" ADD COLUMN IF NOT EXISTS "requested_agent_role" text;--> statement-breakpoint
ALTER TABLE "cli_auth_challenges" ADD COLUMN IF NOT EXISTS "approved_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "agent_identity_policy" text;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "actor_profile" text;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "kv_labels" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "schema_blocks" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "no_sync" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "channel_id" uuid;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "created_by_profile" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "kv_labels" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "schema_blocks" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "result_schema_ref" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_token_hash" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_holder_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_holder_user_id" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_holder_profile" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_leased_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "claim_attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_access_members" DROP CONSTRAINT IF EXISTS "channel_access_members_company_id_companies_id_fk", ADD CONSTRAINT "channel_access_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_access_members" DROP CONSTRAINT IF EXISTS "channel_access_members_channel_id_channels_id_fk", ADD CONSTRAINT "channel_access_members_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT IF EXISTS "channels_company_id_companies_id_fk", ADD CONSTRAINT "channels_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT IF EXISTS "channels_default_project_id_projects_id_fk", ADD CONSTRAINT "channels_default_project_id_projects_id_fk" FOREIGN KEY ("default_project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT IF EXISTS "channels_created_by_agent_id_agents_id_fk", ADD CONSTRAINT "channels_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_schemas" DROP CONSTRAINT IF EXISTS "company_schemas_company_id_companies_id_fk", ADD CONSTRAINT "company_schemas_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_schemas" DROP CONSTRAINT IF EXISTS "company_schemas_created_by_agent_id_agents_id_fk", ADD CONSTRAINT "company_schemas_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_events" DROP CONSTRAINT IF EXISTS "board_events_company_id_companies_id_fk", ADD CONSTRAINT "board_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_events" DROP CONSTRAINT IF EXISTS "board_events_channel_id_channels_id_fk", ADD CONSTRAINT "board_events_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_events" DROP CONSTRAINT IF EXISTS "board_events_issue_id_issues_id_fk", ADD CONSTRAINT "board_events_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_batch_idempotency_keys" DROP CONSTRAINT IF EXISTS "issue_batch_idempotency_keys_company_id_companies_id_fk", ADD CONSTRAINT "issue_batch_idempotency_keys_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_board_posts" DROP CONSTRAINT IF EXISTS "scheduled_board_posts_company_id_companies_id_fk", ADD CONSTRAINT "scheduled_board_posts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_board_posts" DROP CONSTRAINT IF EXISTS "scheduled_board_posts_channel_id_channels_id_fk", ADD CONSTRAINT "scheduled_board_posts_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_board_posts" DROP CONSTRAINT IF EXISTS "scheduled_board_posts_issue_id_issues_id_fk", ADD CONSTRAINT "scheduled_board_posts_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_board_posts" DROP CONSTRAINT IF EXISTS "scheduled_board_posts_author_agent_id_agents_id_fk", ADD CONSTRAINT "scheduled_board_posts_author_agent_id_agents_id_fk" FOREIGN KEY ("author_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "channel_access_members_channel_subject_uq" ON "channel_access_members" USING btree ("channel_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_access_members_subject_lookup_idx" ON "channel_access_members" USING btree ("company_id","subject_type","subject_id","channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "channels_company_path_uq" ON "channels" USING btree ("company_id","path");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channels_company_activity_idx" ON "channels" USING btree ("company_id","last_activity_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "company_schemas_company_name_version_uq" ON "company_schemas" USING btree ("company_id","name","version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "board_events_company_seq_idx" ON "board_events" USING btree ("company_id","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "board_events_company_channel_seq_idx" ON "board_events" USING btree ("company_id","channel_path","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "board_events_company_issue_seq_idx" ON "board_events" USING btree ("company_id","issue_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "issue_batch_idempotency_keys_company_key_uq" ON "issue_batch_idempotency_keys" USING btree ("company_id","idempotency_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_board_posts_due_idx" ON "scheduled_board_posts" USING btree ("next_run_at") WHERE "scheduled_board_posts"."status" = 'scheduled';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_board_posts_company_idx" ON "scheduled_board_posts" USING btree ("company_id","status","next_run_at");--> statement-breakpoint
ALTER TABLE "board_api_keys" DROP CONSTRAINT IF EXISTS "board_api_keys_company_id_companies_id_fk", ADD CONSTRAINT "board_api_keys_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "board_api_keys" VALIDATE CONSTRAINT "board_api_keys_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "cli_auth_challenges" DROP CONSTRAINT IF EXISTS "cli_auth_challenges_approved_agent_id_agents_id_fk", ADD CONSTRAINT "cli_auth_challenges_approved_agent_id_agents_id_fk" FOREIGN KEY ("approved_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "cli_auth_challenges" VALIDATE CONSTRAINT "cli_auth_challenges_approved_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_channel_id_channels_id_fk", ADD CONSTRAINT "issues_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_channel_id_channels_id_fk";--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_claim_holder_agent_id_agents_id_fk", ADD CONSTRAINT "issues_claim_holder_agent_id_agents_id_fk" FOREIGN KEY ("claim_holder_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_claim_holder_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "companies" DROP CONSTRAINT IF EXISTS "companies_agent_identity_policy_check", ADD CONSTRAINT "companies_agent_identity_policy_check" CHECK ("companies"."agent_identity_policy" is null or "companies"."agent_identity_policy" in ('open_local_profiles', 'delegated_profiles', 'strict_agent_keys')) NOT VALID;--> statement-breakpoint
ALTER TABLE "companies" VALIDATE CONSTRAINT "companies_agent_identity_policy_check";--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_conversation_channel_exclusion_check", ADD CONSTRAINT "issues_conversation_channel_exclusion_check" CHECK (("issues"."conversation_agent_id" is null) or ("issues"."channel_id" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_conversation_channel_exclusion_check";--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "board_api_keys_company_idx" ON "board_api_keys" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_company_channel_created_idx" ON "issues" USING btree ("company_id","channel_id","created_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_kv_labels_gin_idx" ON "issues" USING gin ("kv_labels");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_ready_pool_queue_idx" ON "issues" USING btree ("company_id","channel_id","priority","created_at") WHERE "issues"."status" = 'todo'
          and "issues"."assignee_agent_id" is null
          and "issues"."assignee_user_id" is null
          and "issues"."hidden_at" is null
          and "issues"."conversation_agent_id" is null;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_active_claim_lease_due_idx" ON "issues" USING btree ("claim_lease_expires_at") WHERE "issues"."status" = 'in_progress'
          and "issues"."claim_lease_expires_at" is not null
          and "issues"."claim_token_hash" is not null;
