CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_retry_of_idx" ON "heartbeat_runs" USING btree ("company_id","retry_of_run_id") WHERE "heartbeat_runs"."retry_of_run_id" IS NOT NULL;
