-- paperclip:migration-compat online_compatible: adds issues.scope with constant default 'board', backfills existing conversation and agent-created rows in bounded primary-key batches, adds issues_scope_check as NOT VALID then validates under SHARE UPDATE EXCLUSIVE, and builds both scope indexes CONCURRENTLY. Every statement is idempotent because this file runs outside a transaction; issues_conversation_scope_check is deferred to a follow-up contract migration (which must re-run the conversation scope='chat' backfill in bounded batches before ADD/VALIDATE CONSTRAINT to catch any conversation rows inserted by old writers during rolling deploy).
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "scope" text DEFAULT 'board' NOT NULL;--> statement-breakpoint
DO $$
DECLARE
  cursor_id uuid := '00000000-0000-0000-0000-000000000000';
  batch_ids uuid[];
BEGIN
  LOOP
    SELECT ARRAY(
      SELECT "id"
      FROM "issues"
      WHERE "id" > cursor_id
      ORDER BY "id"
      LIMIT 1000
    ) INTO batch_ids;
    EXIT WHEN coalesce(cardinality(batch_ids), 0) = 0;

    UPDATE "issues" AS i
    SET "scope" = CASE
      WHEN i."conversation_agent_id" IS NOT NULL THEN 'chat'
      WHEN i."scope" = 'board'
        AND (
          i."created_by_agent_id" IS NOT NULL
          OR i."created_by_user_id" IS NULL
          OR i."origin_kind" NOT IN ('manual', 'onboarding_first_task')
        )
        THEN 'agent'
      ELSE i."scope"
    END
    WHERE i."id" = ANY(batch_ids)
      AND (
        (i."conversation_agent_id" IS NOT NULL AND i."scope" <> 'chat')
        OR (
          i."conversation_agent_id" IS NULL
          AND i."scope" = 'board'
          AND (
            i."created_by_agent_id" IS NOT NULL
            OR i."created_by_user_id" IS NULL
            OR i."origin_kind" NOT IN ('manual', 'onboarding_first_task')
          )
        )
      );

    cursor_id := batch_ids[cardinality(batch_ids)];
    COMMIT;
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_scope_check", ADD CONSTRAINT "issues_scope_check" CHECK ("issues"."scope" in ('board', 'channel', 'agent', 'chat')) NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_scope_check";--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_company_scope_status_idx" ON "issues" USING btree ("company_id","scope","status");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "issues_company_scope_updated_idx" ON "issues" USING btree ("company_id","scope","updated_at");
