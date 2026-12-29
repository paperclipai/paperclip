CREATE TABLE IF NOT EXISTS "company_storage_backends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"config" jsonb NOT NULL,
	"secret_refs" jsonb NOT NULL,
	"fallback_read_default" boolean DEFAULT true NOT NULL,
	"last_probed_at" timestamp with time zone,
	"created_by_user_id" text,
	"updated_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "company_storage_backends" ADD CONSTRAINT "company_storage_backends_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "company_storage_backends_company_unique_idx" ON "company_storage_backends" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_storage_backends_company_status_idx" ON "company_storage_backends" USING btree ("company_id","status");
