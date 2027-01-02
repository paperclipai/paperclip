CREATE TABLE "chat_share_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"share_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"item_type" text NOT NULL,
	"source_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	CONSTRAINT "chat_share_items_item_type_check" CHECK ("chat_share_items"."item_type" in ('comment', 'document', 'work_product', 'attachment'))
);
--> statement-breakpoint
CREATE TABLE "chat_share_recipients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"share_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_share_recipients_subject_type_check" CHECK ("chat_share_recipients"."subject_type" in ('user', 'agent'))
);
--> statement-breakpoint
CREATE TABLE "chat_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"note" text,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chat_share_items" ADD CONSTRAINT "chat_share_items_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_share_items" ADD CONSTRAINT "chat_share_items_share_id_chat_shares_id_fk" FOREIGN KEY ("share_id") REFERENCES "public"."chat_shares"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_share_recipients" ADD CONSTRAINT "chat_share_recipients_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_share_recipients" ADD CONSTRAINT "chat_share_recipients_share_id_chat_shares_id_fk" FOREIGN KEY ("share_id") REFERENCES "public"."chat_shares"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_shares" ADD CONSTRAINT "chat_shares_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_shares" ADD CONSTRAINT "chat_shares_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_share_items_share_position_uq" ON "chat_share_items" USING btree ("share_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_share_recipients_share_subject_uq" ON "chat_share_recipients" USING btree ("share_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "chat_share_recipients_subject_inbox_idx" ON "chat_share_recipients" USING btree ("company_id","subject_type","subject_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_shares_company_issue_idx" ON "chat_shares" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE INDEX "chat_shares_company_creator_idx" ON "chat_shares" USING btree ("company_id","created_by_user_id","created_at");