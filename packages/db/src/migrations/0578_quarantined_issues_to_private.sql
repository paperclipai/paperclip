-- paperclip:migration-compat online_compatible: Previous release already supports visibility='private' and privacy_root_issue_id/privacy_parent_issue_id without dropping source_trust; UPDATE only touches the sparse subset of quarantined open tasks and their open descendants with short row locks and is idempotent.
-- Phase 1 (PAP-14483): Idempotently convert legacy quarantined open tasks and their
-- open descendants to private tasks without dropping any source_trust columns.
WITH RECURSIVE "quarantined_tree" AS (
  SELECT
    "id",
    "company_id",
    COALESCE("privacy_root_issue_id", "id") AS "target_privacy_root_issue_id",
    "privacy_parent_issue_id" AS "target_privacy_parent_issue_id",
    ARRAY["id"] AS "visited"
  FROM "issues"
  WHERE "visibility" = 'open'
    AND "source_trust"->>'disposition' = 'quarantined'
  UNION ALL
  SELECT
    child."id",
    child."company_id",
    COALESCE(child."privacy_root_issue_id", parent."target_privacy_root_issue_id") AS "target_privacy_root_issue_id",
    COALESCE(child."privacy_parent_issue_id", child."parent_id", parent."id") AS "target_privacy_parent_issue_id",
    parent."visited" || child."id"
  FROM "issues" child
  INNER JOIN "quarantined_tree" parent
    ON child."company_id" = parent."company_id"
    AND (child."privacy_parent_issue_id" = parent."id" OR child."parent_id" = parent."id")
  WHERE NOT (child."id" = ANY(parent."visited"))
    AND child."visibility" = 'open'
)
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
  FROM "quarantined_tree"
  ORDER BY "id", array_length("visited", 1) DESC
) qt
WHERE target."id" = qt."id"
  AND target."visibility" = 'open';
