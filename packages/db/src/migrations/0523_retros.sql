CREATE TABLE "retro_change_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"retro_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"issue_id" uuid,
	"diff" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retro_change_batches_scope_id_uq" UNIQUE("company_id","retro_id","id")
);
--> statement-breakpoint
CREATE TABLE "retro_prompts" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"prompt" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "retro_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"retro_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"skill_id" uuid,
	"kind" text NOT NULL,
	"target_path" text NOT NULL,
	"title" text NOT NULL,
	"why" text NOT NULL,
	"severity" text NOT NULL,
	"occurrences" integer NOT NULL,
	"diff" text NOT NULL,
	"base_ref" text NOT NULL,
	"base_hash" text,
	"replacement" text NOT NULL,
	"decision" text DEFAULT 'pending' NOT NULL,
	"batch_id" uuid
);
--> statement-breakpoint
CREATE TABLE "retros" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"since_at" timestamp with time zone NOT NULL,
	"until_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"error" text,
	"run_count" integer DEFAULT 0 NOT NULL,
	"issue_count" integer DEFAULT 0 NOT NULL,
	"agents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"generation_issue_id" uuid,
	"reviewer_id" uuid,
	"inputs" jsonb,
	CONSTRAINT "retros_company_id_id_uq" UNIQUE("company_id","id")
);
--> statement-breakpoint
ALTER TABLE "retro_change_batches" ADD CONSTRAINT "retro_change_batches_retro_fk" FOREIGN KEY ("company_id","retro_id") REFERENCES "public"."retros"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retro_prompts" ADD CONSTRAINT "retro_prompts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retro_suggestions" ADD CONSTRAINT "retro_suggestions_retro_fk" FOREIGN KEY ("company_id","retro_id") REFERENCES "public"."retros"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retro_suggestions" ADD CONSTRAINT "retro_suggestions_batch_fk" FOREIGN KEY ("company_id","retro_id","batch_id") REFERENCES "public"."retro_change_batches"("company_id","retro_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retros" ADD CONSTRAINT "retros_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "retro_suggestions_review_idx" ON "retro_suggestions" USING btree ("company_id","decision","retro_id");--> statement-breakpoint
CREATE INDEX "retros_history_idx" ON "retros" USING btree ("company_id","until_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "retros_active_uq" ON "retros" USING btree ("company_id") WHERE "retros"."status" = 'running';