-- paperclip:migration-compat online_compatible: The new table and the nullable column are additive, and the index on chat_task_handoffs is built CONCURRENTLY, so the previous release keeps working and no table is scanned under a lock.
CREATE TABLE IF NOT EXISTS "user_presence" (
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"last_active_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_presence_company_id_user_id_pk" PRIMARY KEY("company_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "chat_completion_deliveries" ADD COLUMN IF NOT EXISTS "held_for" text;--> statement-breakpoint
ALTER TABLE "user_presence" DROP CONSTRAINT IF EXISTS "user_presence_company_id_companies_id_fk";--> statement-breakpoint
ALTER TABLE "user_presence" ADD CONSTRAINT "user_presence_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "chat_task_handoffs_created_idx" ON "chat_task_handoffs" USING btree ("created_at");
