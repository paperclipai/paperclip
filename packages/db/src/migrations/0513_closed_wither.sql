CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_company_issue_number_idx" ON "issues" USING btree ("company_id","issue_number");
