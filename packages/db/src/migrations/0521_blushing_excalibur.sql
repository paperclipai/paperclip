CREATE TABLE "agent_group_connection_access" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"install_id" uuid,
	"delegation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_group_connection_access_one_target_check" CHECK (num_nonnulls("agent_group_connection_access"."install_id", "agent_group_connection_access"."delegation_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "agent_group_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_group_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_group_connection_access" ADD CONSTRAINT "agent_group_connection_access_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_connection_access" ADD CONSTRAINT "agent_group_connection_access_connection_id_tool_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."tool_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_connection_access" ADD CONSTRAINT "agent_group_connection_access_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_connection_access" ADD CONSTRAINT "agent_group_connection_access_install_id_tool_connection_installs_id_fk" FOREIGN KEY ("install_id") REFERENCES "public"."tool_connection_installs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_connection_access" ADD CONSTRAINT "agent_group_connection_access_delegation_id_connection_grant_delegations_id_fk" FOREIGN KEY ("delegation_id") REFERENCES "public"."connection_grant_delegations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_connections" ADD CONSTRAINT "agent_group_connections_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_connections" ADD CONSTRAINT "agent_group_connections_group_id_agent_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."agent_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_connections" ADD CONSTRAINT "agent_group_connections_connection_id_tool_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."tool_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_members" ADD CONSTRAINT "agent_group_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_members" ADD CONSTRAINT "agent_group_members_group_id_agent_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."agent_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_group_members" ADD CONSTRAINT "agent_group_members_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_groups" ADD CONSTRAINT "agent_groups_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_group_connection_access_install_uq" ON "agent_group_connection_access" USING btree ("install_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_group_connection_access_delegation_uq" ON "agent_group_connection_access" USING btree ("delegation_id");--> statement-breakpoint
CREATE INDEX "agent_group_connection_access_connection_agent_idx" ON "agent_group_connection_access" USING btree ("connection_id","agent_id");--> statement-breakpoint
CREATE INDEX "agent_group_connection_access_company_idx" ON "agent_group_connection_access" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_group_connections_group_connection_uq" ON "agent_group_connections" USING btree ("group_id","connection_id");--> statement-breakpoint
CREATE INDEX "agent_group_connections_company_connection_idx" ON "agent_group_connections" USING btree ("company_id","connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_group_members_group_agent_uq" ON "agent_group_members" USING btree ("group_id","agent_id");--> statement-breakpoint
CREATE INDEX "agent_group_members_company_agent_idx" ON "agent_group_members" USING btree ("company_id","agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_groups_company_name_uq" ON "agent_groups" USING btree ("company_id","name");