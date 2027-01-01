-- paperclip:migration-compat online_compatible: Data-only idempotent backfill for orphaned restricted record_databases (created_by_user_id IS NULL, owner_team_id IS NULL, and no can_manage_schema grant); record_databases is a small metadata table, no schema or constraint changes, and the previous release reads the populated created_by_user_id and can_manage_schema values normally.
WITH "orphaned_dbs" AS (
  SELECT
    rd."id",
    rd."company_id"
  FROM "record_databases" rd
  WHERE rd."access_mode" = 'restricted'
    AND rd."created_by_user_id" IS NULL
    AND rd."owner_team_id" IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM "record_database_permissions" p
      WHERE p."database_id" = rd."id"
        AND p."can_manage_schema" = true
    )
),
"resolved_owners" AS (
  SELECT
    o."id" AS "database_id",
    act."run_responsible_user_id" AS "resolved_user_id"
  FROM "orphaned_dbs" o
  INNER JOIN LATERAL (
    SELECT NULLIF(BTRIM(hr."responsible_user_id"), '') AS "run_responsible_user_id"
    FROM "activity_log" al
    INNER JOIN "heartbeat_runs" hr
      ON hr."id" = al."run_id"
     AND hr."company_id" = o."company_id"
    WHERE al."company_id" = o."company_id"
      AND al."entity_type" = 'record_database'
      AND al."entity_id" = o."id"::text
      AND al."action" = 'record_database.created'
      AND al."run_id" IS NOT NULL
      AND NULLIF(BTRIM(hr."responsible_user_id"), '') IS NOT NULL
    ORDER BY al."created_at" ASC
    LIMIT 1
  ) act ON true
  INNER JOIN "company_memberships" cm
    ON cm."company_id" = o."company_id"
   AND cm."principal_type" = 'user'
   AND cm."principal_id" = act."run_responsible_user_id"
   AND cm."status" = 'active'
   AND cm."membership_role" <> 'viewer'
)
UPDATE "record_databases" rd
SET
  "created_by_user_id" = r."resolved_user_id",
  "updated_at" = now()
FROM "resolved_owners" r
WHERE rd."id" = r."database_id"
  AND rd."created_by_user_id" IS NULL
  AND r."resolved_user_id" IS NOT NULL;--> statement-breakpoint
UPDATE "record_database_permissions" p
SET
  "can_read" = true,
  "can_create" = true,
  "can_update" = true,
  "can_delete" = true,
  "can_manage_schema" = true,
  "updated_at" = now()
FROM "record_databases" rd,
     "company_memberships" cm
WHERE p."database_id" = rd."id"
  AND p."company_id" = rd."company_id"
  AND rd."access_mode" = 'restricted'
  AND rd."created_by_user_id" IS NULL
  AND rd."owner_team_id" IS NULL
  AND p."principal_type" = 'user'
  AND p."can_read" = true
  AND p."can_manage_schema" = false
  AND cm."company_id" = rd."company_id"
  AND cm."principal_type" = 'user'
  AND cm."principal_id" = p."principal_id"
  AND cm."membership_role" = 'owner'
  AND cm."status" = 'active'
  AND NOT EXISTS (
    SELECT 1
    FROM "record_database_permissions" p2
    WHERE p2."database_id" = rd."id"
      AND p2."can_manage_schema" = true
  );
