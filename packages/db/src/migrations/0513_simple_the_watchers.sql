CREATE TABLE "agent_room_members" (
	"room_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_room_members_room_id_agent_id_pk" PRIMARY KEY("room_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "agent_rooms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"name" text NOT NULL,
	"topic" text,
	"lead_agent_id" uuid,
	"created_by_user_id" text,
	"turn_queue" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"active_agent_id" uuid,
	"active_run_id" uuid,
	"active_since" timestamp with time zone,
	"agent_turns_since_human" integer DEFAULT 0 NOT NULL,
	"cursor_comment_id" uuid,
	"cursor_comment_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_room_members" ADD CONSTRAINT "agent_room_members_room_id_agent_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."agent_rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_room_members" ADD CONSTRAINT "agent_room_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_room_members" ADD CONSTRAINT "agent_room_members_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_rooms" ADD CONSTRAINT "agent_rooms_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_rooms" ADD CONSTRAINT "agent_rooms_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_rooms" ADD CONSTRAINT "agent_rooms_lead_agent_id_agents_id_fk" FOREIGN KEY ("lead_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_rooms" ADD CONSTRAINT "agent_rooms_active_agent_id_agents_id_fk" FOREIGN KEY ("active_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_room_members_company_agent_idx" ON "agent_room_members" USING btree ("company_id","agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_rooms_issue_uq" ON "agent_rooms" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "agent_rooms_company_updated_idx" ON "agent_rooms" USING btree ("company_id","updated_at");