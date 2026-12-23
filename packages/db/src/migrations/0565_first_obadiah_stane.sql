CREATE TABLE "user_attention_scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"change_fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"priority_score" double precision,
	"quick_unblock_prob" double precision,
	"profile_version" integer DEFAULT 0 NOT NULL,
	"decision_invocation_id" uuid,
	"card_snapshot" jsonb,
	"issue_id" uuid,
	"project_id" uuid,
	"error_code" text,
	"retry_after" timestamp with time zone,
	"scored_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_decision_behavior_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"action" text NOT NULL,
	"card_type" text NOT NULL,
	"title" text NOT NULL,
	"project_name" text,
	"requester_label" text,
	"skipped_above_count" integer DEFAULT 0 NOT NULL,
	"latency_seconds" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_decision_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"profile_text" text NOT NULL,
	"profile_source" text DEFAULT 'fallback' NOT NULL,
	"profile_version" integer DEFAULT 1 NOT NULL,
	"source_action_count" integer DEFAULT 0 NOT NULL,
	"distilled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reset_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_attention_scores" ADD CONSTRAINT "user_attention_scores_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_decision_behavior_events" ADD CONSTRAINT "user_decision_behavior_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_decision_profiles" ADD CONSTRAINT "user_decision_profiles_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_attention_scores_card_key_uq" ON "user_attention_scores" USING btree ("company_id","user_id","source_kind","source_id","change_fingerprint");--> statement-breakpoint
CREATE INDEX "user_attention_scores_pending_pickup_idx" ON "user_attention_scores" USING btree ("status","retry_after","created_at");--> statement-breakpoint
CREATE INDEX "user_attention_scores_company_user_idx" ON "user_attention_scores" USING btree ("company_id","user_id");--> statement-breakpoint
CREATE INDEX "user_decision_behavior_events_company_user_created_idx" ON "user_decision_behavior_events" USING btree ("company_id","user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "user_decision_profiles_company_user_uq" ON "user_decision_profiles" USING btree ("company_id","user_id");--> statement-breakpoint
CREATE INDEX "user_decision_profiles_company_distilled_idx" ON "user_decision_profiles" USING btree ("company_id","distilled_at");