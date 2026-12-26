CREATE TABLE "company_routine_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"key" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"tagline" text NOT NULL,
	"category" text DEFAULT 'chief-of-staff' NOT NULL,
	"icon" text DEFAULT 'repeat' NOT NULL,
	"tags" text[] DEFAULT '{}' NOT NULL,
	"recommended_role" text,
	"default_schedule" jsonb NOT NULL,
	"default_cadence_label" text NOT NULL,
	"estimated_read_minutes" integer DEFAULT 1 NOT NULL,
	"setup_fields_count" integer DEFAULT 0 NOT NULL,
	"instructions" text NOT NULL,
	"required_connections" text[] DEFAULT '{}' NOT NULL,
	"optional_connections" text[] DEFAULT '{}' NOT NULL,
	"recommended_skills" text[] DEFAULT '{}' NOT NULL,
	"setup_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_policies" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"created_by_agent_id" uuid,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "company_routine_templates" ADD CONSTRAINT "company_routine_templates_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_routine_templates" ADD CONSTRAINT "company_routine_templates_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "company_routine_templates_company_slug_uq" ON "company_routine_templates" USING btree ("company_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "company_routine_templates_company_key_uq" ON "company_routine_templates" USING btree ("company_id","key");--> statement-breakpoint
CREATE INDEX "company_routine_templates_company_created_idx" ON "company_routine_templates" USING btree ("company_id","created_at");