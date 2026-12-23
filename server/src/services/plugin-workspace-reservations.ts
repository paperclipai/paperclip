import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { environmentLeases, executionWorkspaces, heartbeatRuns, issues, projects, workspaceOperations, type Db } from "@paperclipai/db";
import { workspaceProviderOperationSchema } from "@paperclipai/plugin-sdk";
import { readWorkspaceProviderBinding } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { effectiveProjectWorkspacePolicy } from "./project-workspace-provider.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";

type Workspace = typeof executionWorkspaces.$inferSelect;

export async function pluginWorkspaceReservationHasUsers(db: Db, workspace: Workspace, exceptIssueId?: string): Promise<boolean> {
  const [task] = await db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, workspace.companyId),
    eq(issues.executionWorkspaceId, workspace.id), exceptIssueId ? ne(issues.id, exceptIssueId) : undefined)).limit(1);
  const [lease] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, workspace.companyId), eq(environmentLeases.executionWorkspaceId, workspace.id),
    sql`(${environmentLeases.releasedAt} is null or ${environmentLeases.status} in ('active', 'pending_cleanup') or ${environmentLeases.cleanupStatus} = 'failed')`,
  )).limit(1);
  const [operation] = await db.select({ id: workspaceOperations.id }).from(workspaceOperations).where(and(
    eq(workspaceOperations.companyId, workspace.companyId), eq(workspaceOperations.executionWorkspaceId, workspace.id),
    eq(workspaceOperations.status, "running"),
  )).limit(1);
  return Boolean(task || lease || operation);
}

export function disambiguatePluginWorkspaceBranchName(base: string, workspaceId: string): string {
  const suffix = `-${workspaceId.slice(0, 8)}`;
  const maxBaseLength = Math.max(1, 120 - suffix.length);
  const trimmed = base.slice(0, maxBaseLength).replace(/[-/.]+$/, "") || "paperclip-work";
  return `${trimmed}${suffix}`;
}

export async function replaceCollidingPluginWorkspaceReservation(db: Db, workspace: Workspace, input: {
  issueId: string; runId: string; agentId: string; assertOwned?: () => void;
}): Promise<Workspace> {
  const eligible = (row: Workspace) => row.providerType === "plugin" && row.providerRef === null && row.cwd === null
    && row.sourceIssueId === input.issueId && row.mode === "isolated_workspace" && row.strategyType === "git_worktree"
    && row.branchName && row.projectId && ["idle", "active"].includes(row.status)
    && !readWorkspaceProviderBinding(row.metadata) && typeof row.metadata?.workspaceProviderOwner === "string"
    && (row.metadata.workspaceProviderBranchMode ?? "create") === "create"
    && Number.isSafeInteger(row.metadata.lifecycleGeneration ?? 0) && Number(row.metadata.lifecycleGeneration ?? 0) >= 0
    && !row.metadata.workspaceProviderFresh && !row.metadata.workspaceProviderRestoration
    && !row.metadata.workspaceProviderRemoval && !row.metadata.workspaceProviderRemoved && !row.metadata.workspaceProviderRetired;
  if (!eligible(workspace)) return workspace;
  return withExecutionWorkspaceLifecycleLock(db, workspace.id, (lock) =>
    lock.transaction(async (tx) => {
      input.assertOwned?.();
      const [project] = await tx.select().from(projects).where(and(eq(projects.id, workspace.projectId!),
        eq(projects.companyId, workspace.companyId))).for("update");
      if (!project || project.archivedAt) throw conflict("Project storage changed; retry preparation");
      const policy = await effectiveProjectWorkspacePolicy(tx as unknown as Db, workspace.companyId, project.executionWorkspacePolicy, false);
      if (policy?.storageProviderPluginId !== workspace.metadata?.workspaceProviderOwner) return workspace;
      const [current] = await tx.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspace.id),
        eq(executionWorkspaces.companyId, workspace.companyId)));
      if (!current || !eligible(current) || !isDeepStrictEqual(current, workspace))
        throw conflict("Workspace reservation changed; retry preparation");
      const [collision] = await tx.select({ id: executionWorkspaces.id }).from(executionWorkspaces).where(and(
        eq(executionWorkspaces.companyId, current.companyId), eq(executionWorkspaces.projectId, current.projectId!),
        eq(executionWorkspaces.branchName, current.branchName!),
        sql`(${executionWorkspaces.createdAt}, ${executionWorkspaces.id}) < (select created_at, id from execution_workspaces
          where company_id = ${current.companyId} and id = ${current.id})`,
      )).limit(1);
      if (!collision) return current;
      const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId),
        eq(issues.companyId, current.companyId))).for("update");
      const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, current.companyId), eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.agentId, input.agentId),
        eq(heartbeatRuns.status, "running"), sql`${input.issueId}::uuid in (${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId})`,
      ));
      if (!task || !["todo", "in_progress", "in_review"].includes(task.status)
        || task.executionWorkspaceId !== current.id || task.assigneeAgentId !== input.agentId || !run
        || (task.executionRunId && task.executionRunId !== input.runId) || (task.checkoutRunId && task.checkoutRunId !== input.runId))
        throw conflict("Task workspace binding changed; retry preparation");
      if (await pluginWorkspaceReservationHasUsers(tx as unknown as Db, current, input.issueId)) return current;
      input.assertOwned?.();
      const id = randomUUID(), branchName = disambiguatePluginWorkspaceBranchName(current.branchName!, id);
      const generation = ((current.metadata?.lifecycleGeneration as number) ?? 0) + 1;
      const removal = workspaceProviderOperationSchema.parse({ kind: "remove", binding: null, expectedHeadSha: null });
      const operationId = createHash("sha256").update(JSON.stringify([current.id, generation, removal])).digest("hex");
      const now = new Date();
      await notifyTerminalWorkspaceWork(tx, `workspace:${current.id}`);
      await notifyTerminalWorkspaceWork(tx, `workspace:${id}`);
      const [replacement] = await tx.insert(executionWorkspaces).values({
        id, companyId: current.companyId, projectId: current.projectId, projectWorkspaceId: current.projectWorkspaceId,
        sourceIssueId: input.issueId, mode: current.mode, strategyType: current.strategyType, name: branchName, branchName,
        providerType: "plugin", repoUrl: current.repoUrl, baseRef: current.baseRef, status: "idle",
        metadata: { workspaceProviderOwner: current.metadata!.workspaceProviderOwner,
          workspaceProviderSource: current.metadata!.workspaceProviderSource, workspaceProviderBranchMode: "create",
          workspaceProviderReservationRunId: input.runId,
          ...(current.metadata!._issuePrivacySources ? { _issuePrivacySources: current.metadata!._issuePrivacySources } : {}),
        },
      }).returning();
      await tx.update(executionWorkspaces).set({ status: "archived", closedAt: now, cleanupEligibleAt: now,
        cleanupReason: "branch_name_collision", updatedAt: now, metadata: { ...current.metadata, lifecycleGeneration: generation,
          workspaceProviderRemoval: { generation, operation: removal, operationId } },
      }).where(eq(executionWorkspaces.id, current.id));
      await notifyStatusCardIssueChange(tx, current.companyId);
      await tx.update(issues).set({ executionWorkspaceId: id, executionWorkspacePreference: "reuse_existing",
        workspaceBindingRevision: task.workspaceBindingRevision + 1,
        workspacePendingSelection: task.workspacePendingSelection?.expectedBindingRevision === task.workspaceBindingRevision
          ? { ...task.workspacePendingSelection, expectedBindingRevision: task.workspaceBindingRevision + 1 } : task.workspacePendingSelection,
        updatedAt: now,
      }).where(eq(issues.id, task.id));
      return replacement;
    }),
  );
}

export async function retireAbandonedPluginWorkspaceReservation(db: Db, workspace: Workspace): Promise<Workspace | null> {
  if (!workspace.sourceIssueId) return null;
  const previous = typeof workspace.metadata?.lifecycleGeneration === "number" ? workspace.metadata.lifecycleGeneration : 0;
  const generation = previous + 1;
  const operation = workspaceProviderOperationSchema.parse({ kind: "remove", binding: null, expectedHeadSha: null });
  const operationId = createHash("sha256").update(JSON.stringify([workspace.id, generation, operation])).digest("hex");
  const abandoned = and(
    eq(executionWorkspaces.id, workspace.id),
    eq(executionWorkspaces.companyId, workspace.companyId),
    isNull(executionWorkspaces.providerRef),
    sql`coalesce((${executionWorkspaces.metadata}->>'lifecycleGeneration')::int, 0) = ${previous}`,
    sql`EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.companyId} = ${workspace.companyId}
      AND ${issues.id} = ${workspace.sourceIssueId} AND ${issues.status} IN ('done', 'cancelled'))`,
    sql`NOT EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.companyId} = ${workspace.companyId}
      AND ${issues.executionWorkspaceId} = ${workspace.id})`,
    sql`NOT EXISTS (SELECT 1 FROM ${heartbeatRuns} WHERE ${heartbeatRuns.companyId} = ${workspace.companyId}
      AND ${heartbeatRuns.issueId} = ${workspace.sourceIssueId} AND ${heartbeatRuns.status} IN ('queued', 'running'))`,
  );
  const [candidate] = await db.select({ id: executionWorkspaces.id }).from(executionWorkspaces).where(abandoned);
  if (!candidate) return null;
  const closedAt = new Date();
  return db.transaction(async (tx) => {
    await notifyTerminalWorkspaceWork(tx, `workspace:${workspace.id}`);
    const [retired] = await tx.update(executionWorkspaces).set({
      status: "archived",
      closedAt: workspace.closedAt ?? closedAt,
      cleanupEligibleAt: workspace.cleanupEligibleAt ?? closedAt,
      cleanupReason: "issue_terminal",
      updatedAt: closedAt,
      metadata: { ...workspace.metadata, lifecycleGeneration: generation, workspaceProviderRemoval: { generation, operation, operationId } },
    }).where(abandoned).returning();
    if (!retired) return null;
    logger.info({ event: "execution_workspace.reservation_retired", executionWorkspaceId: workspace.id, sourceIssueId: workspace.sourceIssueId },
      "Unused workspace storage reservation is being removed");
    return retired;
  });
}
