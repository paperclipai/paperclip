CREATE TABLE "wiki_pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"parent_page_id" uuid,
	"slug" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"section" text DEFAULT 'company' NOT NULL,
	"keeper_agent_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wiki_pages_document_id_unique" UNIQUE("document_id"),
	CONSTRAINT "wiki_pages_company_slug_uq" UNIQUE("company_id","slug"),
	CONSTRAINT "wiki_pages_company_section_id_uq" UNIQUE("company_id","section","id"),
	CONSTRAINT "wiki_pages_section_check" CHECK ("wiki_pages"."section" in ('company', 'agent_notes'))
);
--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_keeper_agent_id_agents_id_fk" FOREIGN KEY ("keeper_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_parent_fk" FOREIGN KEY ("company_id","section","parent_page_id") REFERENCES "public"."wiki_pages"("company_id","section","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wiki_pages_tree_idx" ON "wiki_pages" USING btree ("company_id","section","parent_page_id","sort_order") WHERE "wiki_pages"."archived_at" is null;