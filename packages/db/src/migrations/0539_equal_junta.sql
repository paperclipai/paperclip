CREATE TABLE "plugin_availability_notifications" (
	"issue_id" uuid PRIMARY KEY NOT NULL,
	"delivery_key" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"plugin_name" text NOT NULL,
	"email" text NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "plugin_availability_notifications" ADD CONSTRAINT "plugin_availability_notifications_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_availability_notifications" ADD CONSTRAINT "plugin_availability_notifications_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plugin_availability_notifications_company_sent_idx" ON "plugin_availability_notifications" USING btree ("company_id","sent_at");