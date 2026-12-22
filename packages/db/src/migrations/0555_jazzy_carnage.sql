CREATE INDEX CONCURRENTLY IF NOT EXISTS "native_run_finalizations_company_issue_idx" ON "native_run_finalizations" USING btree ("company_id","issue_id");
