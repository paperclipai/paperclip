-- paperclip:migration-compat online_compatible: Previous release already supports visibility='private', privacy_root_issue_id/privacy_parent_issue_id, and issue_access_grants without dropping source_trust; UPDATE/INSERT only touches the sparse subset of open tasks containing quarantined artifacts and their open descendants with short row locks and is idempotent.
-- Phase 2 (PAP-14483): Idempotently convert open tasks that contain any legacy
-- quarantined comment, document, document annotation comment, or work product
-- (plus their open descendants) to private tasks before read-redaction is removed,
-- and backfill active issue_access_grants for their agent creators and assignees.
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
    "privacy_parent_issue_id" = COALESCE(target."privacy_parent_issue_id", qt."target_privacy_parent_issue_id")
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
    WHERE u."assignee_agent_id" IS NOT NULL
    UNION ALL
    SELECT
      u."id" AS "issue_id",
      u."created_by_agent_id"::text AS "subject_id",
      'explicit'::text AS "source",
      u."responsible_user_id" AS "granted_by_user_id",
      2 AS "priority"
    FROM "updated_issues" u
    WHERE u."created_by_agent_id" IS NOT NULL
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
