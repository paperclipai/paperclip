CREATE TABLE "agent_access_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_access_members_subject_type_check" CHECK ("agent_access_members"."subject_type" in ('user', 'agent', 'team'))
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "visibility" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "privacy_owner_user_id" text;--> statement-breakpoint
ALTER TABLE "agent_access_members" ADD CONSTRAINT "agent_access_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_access_members" ADD CONSTRAINT "agent_access_members_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_access_members_agent_subject_uq" ON "agent_access_members" USING btree ("agent_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "agent_access_members_subject_lookup_idx" ON "agent_access_members" USING btree ("company_id","subject_type","subject_id","agent_id");