CREATE TABLE "company_default_models" (
	"company_id" uuid NOT NULL,
	"category" text NOT NULL,
	"provider" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"model" text NOT NULL,
	"updated_by_user_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_default_models_company_id_category_pk" PRIMARY KEY("company_id","category"),
	CONSTRAINT "company_default_models_category_check" CHECK ("company_default_models"."category" in ('everyday', 'light'))
);
--> statement-breakpoint
ALTER TABLE "company_default_models" ADD CONSTRAINT "company_default_models_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;