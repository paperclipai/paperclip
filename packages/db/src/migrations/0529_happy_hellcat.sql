-- paperclip:migration-compat requires_staging: The partial index scans issue_documents while the transaction holds a table lock.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "issue_documents" ADD COLUMN "source_attachment_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_documents_company_issue_source_attachment_uq" ON "issue_documents" USING btree ("company_id","issue_id","source_attachment_id") WHERE "issue_documents"."source_attachment_id" is not null;
