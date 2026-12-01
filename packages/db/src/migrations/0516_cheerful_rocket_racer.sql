CREATE TABLE "external_inbox_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"source" text NOT NULL,
	"account" text NOT NULL,
	"external_id" text NOT NULL,
	"thread_id" text,
	"title" text,
	"sender" text,
	"snippet" text,
	"url" text,
	"status" text DEFAULT 'open' NOT NULL,
	"received_at" timestamp with time zone,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "external_inbox_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"source" text NOT NULL,
	"account" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_inbox_items" ADD CONSTRAINT "external_inbox_items_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_inbox_sources" ADD CONSTRAINT "external_inbox_sources_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_inbox_items_company_user_status_idx" ON "external_inbox_items" USING btree ("company_id","user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "external_inbox_items_source_external_idx" ON "external_inbox_items" USING btree ("company_id","source","account","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_inbox_sources_company_source_account_idx" ON "external_inbox_sources" USING btree ("company_id","source","account");