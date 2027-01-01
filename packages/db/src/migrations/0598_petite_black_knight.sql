-- paperclip:migration-compat online_compatible: It adds one new table and one additive column with a constant default. No row is rewritten and the previous release keeps inserting without them.
CREATE TABLE "chat_task_follows" (
	"task_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"source_comment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_task_follows_task_id_conversation_id_pk" PRIMARY KEY("task_id","conversation_id")
);
--> statement-breakpoint
ALTER TABLE "chat_task_handoffs" ADD COLUMN "origin" text DEFAULT 'created' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_task_follows" ADD CONSTRAINT "chat_task_follows_task_id_issues_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_task_follows" ADD CONSTRAINT "chat_task_follows_conversation_id_issues_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_task_follows" ADD CONSTRAINT "chat_task_follows_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_task_follows" ADD CONSTRAINT "chat_task_follows_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_task_follows" ADD CONSTRAINT "chat_task_follows_source_comment_id_issue_comments_id_fk" FOREIGN KEY ("source_comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_task_follows_source_idx" ON "chat_task_follows" USING btree ("company_id","conversation_id");