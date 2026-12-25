-- paperclip:migration-compat online_compatible: Previous release already supports visibility='private', privacy_root_issue_id/privacy_parent_issue_id, issue_access_grants, record_databases.access_mode='restricted', and record_database_permissions without dropping source_trust; UPDATE/INSERT only touches the sparse subset of tasks and record databases containing legacy quarantined content with short row locks and is idempotent.
-- Phase 2: Idempotently convert open tasks containing any legacy quarantined
-- comment, document, document annotation comment, or work product (plus their
-- open descendants) to private tasks before read-redaction is removed, clear or
-- revoke standard-trust agent access on tasks/databases with legacy quarantined
-- content, and backfill grants only for human owners/admins and low-trust agents.
WITH RECURSIVE "quarantined_artifact_tree" AS (
  SELECT
    i."id",
    i."company_id",
    COALESCE(i."privacy_root_issue_id", i."id") AS "target_privacy_root_issue_id",
    i."privacy_parent_issue_id" AS "target_privacy_parent_issue_id",
    ARRAY[i."id"] AS "visited"
  FROM "issues" i
  WHERE i."visibility" = 'open'
    AND (
      EXISTS (
        SELECT 1
        FROM "issue_comments" ic
        WHERE ic."company_id" = i."company_id"
          AND ic."issue_id" = i."id"
          AND ic."source_trust"->>'disposition' = 'quarantined'
      )
      OR EXISTS (
        SELECT 1
        FROM "issue_work_products" wp
        WHERE wp."company_id" = i."company_id"
          AND wp."issue_id" = i."id"
          AND wp."source_trust"->>'disposition' = 'quarantined'
      )
      OR EXISTS (
        SELECT 1
        FROM "issue_documents" idoc
        INNER JOIN "documents" d
          ON d."id" = idoc."document_id"
          AND d."company_id" = idoc."company_id"
        WHERE idoc."company_id" = i."company_id"
          AND idoc."issue_id" = i."id"
          AND d."source_trust"->>'disposition' = 'quarantined'
      )
      OR EXISTS (
        SELECT 1
        FROM "document_annotation_comments" dac
        WHERE dac."company_id" = i."company_id"
          AND dac."source_trust"->>'disposition' = 'quarantined'
          AND (
            dac."issue_id" = i."id"
            OR EXISTS (
              SELECT 1
              FROM "issue_documents" idoc
              WHERE idoc."company_id" = i."company_id"
                AND idoc."issue_id" = i."id"
                AND idoc."document_id" = dac."document_id"
            )
          )
      )
    )
  UNION ALL
  SELECT
    child."id",
    child."company_id",
    COALESCE(child."privacy_root_issue_id", parent."target_privacy_root_issue_id") AS "target_privacy_root_issue_id",
    COALESCE(child."privacy_parent_issue_id", child."parent_id", parent."id") AS "target_privacy_parent_issue_id",
    parent."visited" || child."id"
  FROM "issues" child
  INNER JOIN "quarantined_artifact_tree" parent
    ON child."company_id" = parent."company_id"
    AND (child."privacy_parent_issue_id" = parent."id" OR child."parent_id" = parent."id")
  WHERE NOT (child."id" = ANY(parent."visited"))
    AND child."visibility" = 'open'
),
"updated_issues" AS (
  UPDATE "issues" target
  SET
    "visibility" = 'private',
    "privacy_root_issue_id" = COALESCE(target."privacy_root_issue_id", qt."target_privacy_root_issue_id"),
    "privacy_parent_issue_id" = COALESCE(target."privacy_parent_issue_id", qt."target_privacy_parent_issue_id"),
    "assignee_agent_id" = CASE
      WHEN target."assignee_agent_id" IS NULL THEN NULL
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."assignee_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."assignee_agent_id"
      ELSE NULL
    END,
    "checkout_run_id" = CASE
      WHEN target."assignee_agent_id" IS NULL THEN target."checkout_run_id"
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."assignee_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."checkout_run_id"
      ELSE NULL
    END,
    "execution_run_id" = CASE
      WHEN target."assignee_agent_id" IS NULL THEN target."execution_run_id"
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."assignee_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."execution_run_id"
      ELSE NULL
    END,
    "execution_agent_name_key" = CASE
      WHEN target."assignee_agent_id" IS NULL THEN target."execution_agent_name_key"
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."assignee_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."execution_agent_name_key"
      ELSE NULL
    END,
    "execution_locked_at" = CASE
      WHEN target."assignee_agent_id" IS NULL THEN target."execution_locked_at"
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."assignee_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."execution_locked_at"
      ELSE NULL
    END,
    -- A chat's conversation agent must stay its assignee
    -- (issues_conversation_identity_check), so clearing a standard-trust
    -- assignee also ends the conversation, as agent deletion does.
    "conversation_agent_id" = CASE
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."conversation_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."conversation_agent_id"
      ELSE NULL
    END,
    "conversation_user_id" = CASE
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."conversation_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."conversation_user_id"
      ELSE NULL
    END,
    "conversation_state" = CASE
      WHEN EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = target."conversation_agent_id"
          AND a."company_id" = target."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      ) THEN target."conversation_state"
      ELSE NULL
    END
  FROM (
    SELECT DISTINCT ON ("id")
      "id",
      "target_privacy_root_issue_id",
      "target_privacy_parent_issue_id"
    FROM "quarantined_artifact_tree"
    ORDER BY "id", array_length("visited", 1) DESC
  ) qt
  WHERE target."id" = qt."id"
    AND target."visibility" = 'open'
  RETURNING
    target."id",
    target."company_id",
    target."created_by_agent_id",
    target."assignee_agent_id",
    target."responsible_user_id"
),
"grant_candidates" AS (
  SELECT DISTINCT ON ("issue_id", "subject_id")
    "issue_id",
    "subject_id",
    "source",
    "granted_by_user_id"
  FROM (
    SELECT
      u."id" AS "issue_id",
      u."assignee_agent_id"::text AS "subject_id",
      'assignment'::text AS "source",
      u."responsible_user_id" AS "granted_by_user_id",
      1 AS "priority"
    FROM "updated_issues" u
    INNER JOIN "agents" a
      ON a."id" = u."assignee_agent_id"
      AND a."company_id" = u."company_id"
    WHERE u."assignee_agent_id" IS NOT NULL
      AND (
        a."permissions"->>'trustPreset' = 'low_trust_review'
        OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
        OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
      )
    UNION ALL
    SELECT
      u."id" AS "issue_id",
      u."created_by_agent_id"::text AS "subject_id",
      'explicit'::text AS "source",
      u."responsible_user_id" AS "granted_by_user_id",
      2 AS "priority"
    FROM "updated_issues" u
    INNER JOIN "agents" a
      ON a."id" = u."created_by_agent_id"
      AND a."company_id" = u."company_id"
    WHERE u."created_by_agent_id" IS NOT NULL
      AND (
        a."permissions"->>'trustPreset' = 'low_trust_review'
        OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
        OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
      )
  ) raw_candidates
  ORDER BY "issue_id", "subject_id", "priority" ASC
)
INSERT INTO "issue_access_grants" (
  "issue_id",
  "subject_type",
  "subject_id",
  "source",
  "granted_by_user_id"
)
SELECT
  gc."issue_id",
  'agent',
  gc."subject_id",
  gc."source",
  gc."granted_by_user_id"
FROM "grant_candidates" gc
WHERE NOT EXISTS (
  SELECT 1
  FROM "issue_access_grants" existing
  WHERE existing."issue_id" = gc."issue_id"
    AND existing."subject_type" = 'agent'
    AND existing."subject_id" = gc."subject_id"
    AND existing."revoked_at" IS NULL
);
--> statement-breakpoint
UPDATE "issue_access_grants" g
SET "revoked_at" = now()
FROM "issues" i
WHERE g."issue_id" = i."id"
  AND g."subject_type" = 'agent'
  AND g."revoked_at" IS NULL
  AND (
    i."source_trust"->>'disposition' = 'quarantined'
    OR EXISTS (
      SELECT 1
      FROM "issue_comments" ic
      WHERE ic."company_id" = i."company_id"
        AND ic."issue_id" = i."id"
        AND ic."source_trust"->>'disposition' = 'quarantined'
    )
    OR EXISTS (
      SELECT 1
      FROM "issue_work_products" wp
      WHERE wp."company_id" = i."company_id"
        AND wp."issue_id" = i."id"
        AND wp."source_trust"->>'disposition' = 'quarantined'
    )
    OR EXISTS (
      SELECT 1
      FROM "issue_documents" idoc
      INNER JOIN "documents" d
        ON d."id" = idoc."document_id"
        AND d."company_id" = idoc."company_id"
      WHERE idoc."company_id" = i."company_id"
        AND idoc."issue_id" = i."id"
        AND d."source_trust"->>'disposition' = 'quarantined'
    )
    OR EXISTS (
      SELECT 1
      FROM "document_annotation_comments" dac
      WHERE dac."company_id" = i."company_id"
        AND dac."source_trust"->>'disposition' = 'quarantined'
        AND (
          dac."issue_id" = i."id"
          OR EXISTS (
            SELECT 1
            FROM "issue_documents" idoc
            WHERE idoc."company_id" = i."company_id"
              AND idoc."issue_id" = i."id"
              AND idoc."document_id" = dac."document_id"
          )
        )
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "agents" a
    WHERE a."id" = (
        CASE
          WHEN g."subject_id" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN g."subject_id"::uuid
        END
      )
      AND a."company_id" = i."company_id"
      AND (
        a."permissions"->>'trustPreset' = 'low_trust_review'
        OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
        OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
      )
  );
--> statement-breakpoint
WITH "updated_databases" AS (
  UPDATE "record_databases" db
  SET "access_mode" = 'restricted'
  WHERE db."access_mode" = 'company_open'
    AND EXISTS (
      SELECT 1
      FROM "records" r
      WHERE r."company_id" = db."company_id"
        AND r."database_id" = db."id"
        AND r."source_trust"->>'disposition' = 'quarantined'
    )
  RETURNING db."id", db."company_id", db."created_by_user_id"
),
"db_perm_candidates" AS (
  SELECT
    u."company_id",
    u."id" AS "database_id",
    'role'::text AS "principal_type",
    r."role_id" AS "principal_id",
    true AS "can_read",
    true AS "can_create",
    true AS "can_update",
    true AS "can_delete",
    true AS "can_manage_schema"
  FROM "updated_databases" u
  CROSS JOIN (VALUES ('owner'), ('admin')) AS r("role_id")
  UNION ALL
  SELECT
    u."company_id",
    u."id" AS "database_id",
    'user'::text AS "principal_type",
    u."created_by_user_id" AS "principal_id",
    true AS "can_read",
    true AS "can_create",
    true AS "can_update",
    true AS "can_delete",
    true AS "can_manage_schema"
  FROM "updated_databases" u
  WHERE u."created_by_user_id" IS NOT NULL
  UNION ALL
  SELECT DISTINCT
    u."company_id",
    u."id" AS "database_id",
    'agent'::text AS "principal_type",
    rec."created_by_agent_id"::text AS "principal_id",
    true AS "can_read",
    true AS "can_create",
    true AS "can_update",
    false AS "can_delete",
    false AS "can_manage_schema"
  FROM "updated_databases" u
  INNER JOIN "records" rec
    ON rec."company_id" = u."company_id"
    AND rec."database_id" = u."id"
    AND rec."source_trust"->>'disposition' = 'quarantined'
    AND rec."created_by_agent_id" IS NOT NULL
  INNER JOIN "agents" a
    ON a."id" = rec."created_by_agent_id"
    AND a."company_id" = u."company_id"
  WHERE a."permissions"->>'trustPreset' = 'low_trust_review'
     OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
     OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
)
INSERT INTO "record_database_permissions" (
  "company_id",
  "database_id",
  "principal_type",
  "principal_id",
  "can_read",
  "can_create",
  "can_update",
  "can_delete",
  "can_manage_schema"
)
SELECT
  "company_id",
  "database_id",
  "principal_type",
  "principal_id",
  "can_read",
  "can_create",
  "can_update",
  "can_delete",
  "can_manage_schema"
FROM "db_perm_candidates"
ON CONFLICT ("database_id", "principal_type", "principal_id") DO NOTHING;
--> statement-breakpoint
UPDATE "record_database_permissions" p
SET
  "can_read" = false,
  "can_create" = false,
  "can_update" = false,
  "can_delete" = false,
  "can_manage_schema" = false,
  "updated_at" = now()
WHERE p."can_read" = true
  AND EXISTS (
    SELECT 1
    FROM "records" r
    WHERE r."company_id" = p."company_id"
      AND r."database_id" = p."database_id"
      AND r."source_trust"->>'disposition' = 'quarantined'
  )
  AND (
    (
      p."principal_type" = 'agent'
      AND NOT EXISTS (
        SELECT 1
        FROM "agents" a
        WHERE a."id" = (
            CASE
              WHEN p."principal_id" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN p."principal_id"::uuid
            END
          )
          AND a."company_id" = p."company_id"
          AND (
            a."permissions"->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->>'trustPreset' = 'low_trust_review'
            OR a."permissions"->'authorizationPolicy'->'trustBoundary'->>'mode' = 'low_trust_review'
          )
      )
    )
    OR (
      p."principal_type" = 'role'
      AND lower(p."principal_id") NOT IN ('owner', 'admin', 'member', 'viewer', 'user', 'operator')
    )
  );
