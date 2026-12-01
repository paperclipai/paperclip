CREATE TABLE "idea_guidance" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"prompt" text NOT NULL,
	"updated_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ideas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"author_agent_id" uuid,
	"author_user_id" text,
	"run_id" uuid,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"why" text NOT NULL,
	"impact" text,
	"score" integer DEFAULT 50 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"comment" text,
	"issue_id" uuid,
	"resolved_by_user_id" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ideas_kind_check" CHECK ("ideas"."kind" in ('work', 'agent', 'workflow', 'other')),
	CONSTRAINT "ideas_status_check" CHECK ("ideas"."status" in ('open', 'accepted', 'dismissed')),
	CONSTRAINT "ideas_score_check" CHECK ("ideas"."score" between 0 and 100)
);
--> statement-breakpoint
ALTER TABLE "idea_guidance" ADD CONSTRAINT "idea_guidance_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ideas" ADD CONSTRAINT "ideas_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ideas" ADD CONSTRAINT "ideas_author_agent_id_agents_id_fk" FOREIGN KEY ("author_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ideas" ADD CONSTRAINT "ideas_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ideas_company_status_score_idx" ON "ideas" USING btree ("company_id","status","score","created_at");