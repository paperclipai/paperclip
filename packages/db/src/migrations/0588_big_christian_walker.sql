CREATE TABLE "routine_access_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_access_members_subject_type_check" CHECK ("routine_access_members"."subject_type" in ('user', 'agent', 'team'))
);
--> statement-breakpoint
ALTER TABLE "routine_access_members" ADD CONSTRAINT "routine_access_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_access_members" ADD CONSTRAINT "routine_access_members_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "routine_access_members_routine_subject_uq" ON "routine_access_members" USING btree ("routine_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "routine_access_members_subject_lookup_idx" ON "routine_access_members" USING btree ("company_id","subject_type","subject_id","routine_id");