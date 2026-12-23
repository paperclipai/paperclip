CREATE TABLE "tool_invocation_result_artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"invocation_id" uuid NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tool_invocation_result_artifacts" ADD CONSTRAINT "tool_invocation_result_artifacts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_invocation_result_artifacts" ADD CONSTRAINT "tool_invocation_result_artifacts_invocation_id_tool_invocations_id_fk" FOREIGN KEY ("invocation_id") REFERENCES "public"."tool_invocations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tool_invocation_result_artifacts_invocation_uq" ON "tool_invocation_result_artifacts" USING btree ("invocation_id");--> statement-breakpoint
CREATE INDEX "tool_invocation_result_artifacts_company_idx" ON "tool_invocation_result_artifacts" USING btree ("company_id");
