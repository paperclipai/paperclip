CREATE TABLE "secret_oauth_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"secret_id" uuid NOT NULL,
	"authorization_url" text NOT NULL,
	"token_url" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_secret_id" uuid,
	"refresh_token_secret_id" uuid,
	"token_endpoint_auth_method" text,
	"use_pkce" boolean DEFAULT true NOT NULL,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"granted_scopes" jsonb,
	"authorization_params" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"access_token_expires_at" timestamp with time zone,
	"last_refreshed_at" timestamp with time zone,
	"last_error_code" text,
	"refresh_lease_id" text,
	"refresh_lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "secret_oauth_states" (
	"state" text PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"code_verifier" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_by_session_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "secret_oauth_grants" ADD CONSTRAINT "secret_oauth_grants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_oauth_grants" ADD CONSTRAINT "secret_oauth_grants_secret_id_company_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_oauth_grants" ADD CONSTRAINT "secret_oauth_grants_client_secret_secret_id_company_secrets_id_fk" FOREIGN KEY ("client_secret_secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_oauth_grants" ADD CONSTRAINT "secret_oauth_grants_refresh_token_secret_id_company_secrets_id_fk" FOREIGN KEY ("refresh_token_secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_oauth_states" ADD CONSTRAINT "secret_oauth_states_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_oauth_states" ADD CONSTRAINT "secret_oauth_states_grant_id_secret_oauth_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."secret_oauth_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "secret_oauth_grants_secret_uq" ON "secret_oauth_grants" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "secret_oauth_grants_company_idx" ON "secret_oauth_grants" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "secret_oauth_states_grant_idx" ON "secret_oauth_states" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "secret_oauth_states_expires_at_idx" ON "secret_oauth_states" USING btree ("expires_at");