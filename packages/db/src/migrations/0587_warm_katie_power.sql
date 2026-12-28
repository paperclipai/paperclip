CREATE TABLE "user_decision_profile_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"profile_version" integer NOT NULL,
	"trigger" text DEFAULT 'scheduled' NOT NULL,
	"status" text DEFAULT 'succeeded' NOT NULL,
	"source" text DEFAULT 'fallback' NOT NULL,
	"previous_profile_text" text,
	"profile_text" text,
	"action_count" integer DEFAULT 0 NOT NULL,
	"decision_invocation_id" uuid,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_decision_profile_runs" ADD CONSTRAINT "user_decision_profile_runs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_decision_profile_runs_company_user_created_idx" ON "user_decision_profile_runs" USING btree ("company_id","user_id","created_at");