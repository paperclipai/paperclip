CREATE TABLE "direct_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	"author_user_id" text NOT NULL,
	"body" text,
	"chat_share_id" uuid,
	"client_request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_chat_messages_content_check" CHECK ("direct_chat_messages"."body" is not null or "direct_chat_messages"."chat_share_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "direct_chats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_low_id" text NOT NULL,
	"user_high_id" text NOT NULL,
	"user_low_last_read_at" timestamp with time zone,
	"user_high_last_read_at" timestamp with time zone,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "direct_chat_messages" ADD CONSTRAINT "direct_chat_messages_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_chat_messages" ADD CONSTRAINT "direct_chat_messages_chat_id_direct_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."direct_chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_chat_messages" ADD CONSTRAINT "direct_chat_messages_chat_share_id_chat_shares_id_fk" FOREIGN KEY ("chat_share_id") REFERENCES "public"."chat_shares"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_chats" ADD CONSTRAINT "direct_chats_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_chat_messages_chat_created_idx" ON "direct_chat_messages" USING btree ("chat_id","created_at");--> statement-breakpoint
CREATE INDEX "direct_chat_messages_share_idx" ON "direct_chat_messages" USING btree ("chat_share_id");--> statement-breakpoint
CREATE UNIQUE INDEX "direct_chat_messages_client_request_uq" ON "direct_chat_messages" USING btree ("chat_id","author_user_id","client_request_id") WHERE "direct_chat_messages"."client_request_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "direct_chats_pair_uq" ON "direct_chats" USING btree ("company_id","user_low_id","user_high_id");--> statement-breakpoint
CREATE INDEX "direct_chats_low_list_idx" ON "direct_chats" USING btree ("company_id","user_low_id","last_message_at");--> statement-breakpoint
CREATE INDEX "direct_chats_high_list_idx" ON "direct_chats" USING btree ("company_id","user_high_id","last_message_at");