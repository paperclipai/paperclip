-- paperclip:migration-compat online_compatible: data-only backfill on the small projects/project_workspaces tables with selective predicates; the previous release falls back to is_primary when defaultProjectWorkspaceId is missing.
-- The policy override already decided where new tasks go, so it becomes is_primary when it names a workspace of the same project.
UPDATE "project_workspaces" AS pw
SET "is_primary" = (pw."id"::text = lower(p."execution_workspace_policy"->>'defaultProjectWorkspaceId')), "updated_at" = now()
FROM "projects" AS p
WHERE pw."project_id" = p."id"
  AND pw."company_id" = p."company_id"
  AND EXISTS (
    SELECT 1 FROM "project_workspaces" AS target
    WHERE target."project_id" = p."id"
      AND target."company_id" = p."company_id"
      AND target."id"::text = lower(p."execution_workspace_policy"->>'defaultProjectWorkspaceId')
  )
  AND pw."is_primary" IS DISTINCT FROM (pw."id"::text = lower(p."execution_workspace_policy"->>'defaultProjectWorkspaceId'));--> statement-breakpoint
UPDATE "projects"
SET "execution_workspace_policy" = "execution_workspace_policy" - 'defaultProjectWorkspaceId'
WHERE "execution_workspace_policy" ? 'defaultProjectWorkspaceId';
