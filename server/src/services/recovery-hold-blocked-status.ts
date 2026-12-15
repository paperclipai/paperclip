import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  activityLog,
  nativeRunResults,
  statusDecisions,
  workAssessments,
  type Db,
  type heartbeatRuns,
  type issueRecoveryActions,
  type issues,
} from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { issueService } from "./issues.js";
import { issueTreeControlService } from "./issue-tree-control.js";
import { nativeEffectiveRunTerminalStateSql } from "./native-runtime/native-accepted-outcome.js";
import { hasNewerIssueRun } from "./native-runtime/native-run-ownership.js";
import {
  nativeWorkspaceFinalizationBlockSchema,
  preservedResultHasStop,
} from "./native-runtime/preserved-native-result-finalization.js";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * Whether the task's Blocked status still belongs to this recovery hold: its
 * own receipt names the current status version or, for holds saved before
 * receipts existed, this run's terminal failure set the block and nothing
 * changed it since. Otherwise a newer decision owns the block, and settling the
 * hold must keep it.
 */
export function holdOwnsBlockedStatus(
  action: Pick<typeof issueRecoveryActions.$inferSelect, "evidence" | "createdAt">,
  issue: Pick<typeof issues.$inferSelect, "id" | "status" | "statusVersion" | "lastStatusDecisionId" | "blockedTransitionAt">,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "finishedAt">,
): boolean {
  const block = nativeWorkspaceFinalizationBlockSchema.safeParse(action.evidence.workspaceFinalizationBlock);
  // A native no-replay hold records the Blocked status version its run's failure set.
  const failureBlock = object(action.evidence.nativeFailureBlock);
  const blockedAt = issue.blockedTransitionAt?.getTime();
  return issue.status === "blocked" && (block.success
    ? block.data.issueId === issue.id && block.data.runId === run.id
      && block.data.statusVersion === Number(issue.statusVersion) && block.data.priorDecisionId === issue.lastStatusDecisionId
    : action.evidence.nativeFailureBlock !== undefined
      ? failureBlock.runId === run.id && failureBlock.statusVersion === Number(issue.statusVersion)
      : action.evidence.workspaceFinalizationBlock === undefined && issue.lastStatusDecisionId === null && blockedAt !== undefined
        && run.finishedAt !== null && blockedAt >= run.finishedAt.getTime() - 1_000 && blockedAt <= action.createdAt.getTime() + 60_000);
}

const RESTORABLE_PRIOR_STATUSES = new Set(["backlog", "todo", "in_progress", "in_review"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RestorableIssueStatus = "backlog" | "todo" | "in_progress" | "in_review";

async function resolvePriorNonBlockedIssueStatus(
  tx: Db,
  scope: { companyId: string; issueId: string; runId: string },
  evidence: Record<string, unknown>,
): Promise<RestorableIssueStatus> {
  const [blockActivity] = await tx
    .select({
      previousStatus: sql<string | null>`${activityLog.details}->>'previousStatus'`,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, scope.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, scope.issueId),
        eq(activityLog.runId, scope.runId),
        sql`${activityLog.details}->>'reason' = 'native_continuation_requires_reconciliation'`,
      ),
    )
    .orderBy(desc(activityLog.createdAt))
    .limit(1);
  if (blockActivity?.previousStatus && RESTORABLE_PRIOR_STATUSES.has(blockActivity.previousStatus)) {
    return blockActivity.previousStatus as RestorableIssueStatus;
  }
  const decisionId = typeof evidence.decisionId === "string" && UUID_PATTERN.test(evidence.decisionId)
    ? evidence.decisionId
    : null;
  if (decisionId) {
    const [decision] = await tx
      .select({ toStatus: statusDecisions.toStatus, fromStatus: statusDecisions.fromStatus })
      .from(statusDecisions)
      .where(
        and(
          eq(statusDecisions.id, decisionId),
          eq(statusDecisions.companyId, scope.companyId),
          eq(statusDecisions.issueId, scope.issueId),
        ),
      )
      .limit(1);
    if (decision?.toStatus && RESTORABLE_PRIOR_STATUSES.has(decision.toStatus)) {
      return decision.toStatus as RestorableIssueStatus;
    }
    if (decision?.fromStatus && RESTORABLE_PRIOR_STATUSES.has(decision.fromStatus)) {
      return decision.fromStatus as RestorableIssueStatus;
    }
  }
  const [assessment] = await tx
    .select({ priorIssueStatus: workAssessments.priorIssueStatus })
    .from(workAssessments)
    .where(
      and(
        eq(workAssessments.companyId, scope.companyId),
        eq(workAssessments.issueId, scope.issueId),
        eq(workAssessments.runId, scope.runId),
      ),
    )
    .orderBy(asc(workAssessments.createdAt))
    .limit(1);
  if (assessment?.priorIssueStatus && RESTORABLE_PRIOR_STATUSES.has(assessment.priorIssueStatus)) {
    return assessment.priorIssueStatus as RestorableIssueStatus;
  }
  return "in_progress";
}

export async function restoreOwnedNativeFailureBlock(
  tx: Db,
  input: {
    scope: { companyId: string; issueId: string; runId: string };
    actions: Array<Pick<typeof issueRecoveryActions.$inferSelect, "id" | "cause" | "evidence" | "createdAt">>;
    issue: Pick<
      typeof issues.$inferSelect,
      | "id"
      | "status"
      | "statusVersion"
      | "lastStatusDecisionId"
      | "blockedTransitionAt"
      | "assigneeAgentId"
      | "assigneeUserId"
      | "executionRunId"
      | "checkoutRunId"
      | "unblockDescriptor"
    >;
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "agentId" | "finishedAt" | "resultJson">;
    resultId: string;
  },
): Promise<void> {
  const { scope, actions, issue, run, resultId } = input;
  const ownedFailureBlockHold = actions.find(
    (action) =>
      action.cause === "workspace_finalization_failed" &&
      action.evidence.nativeFailureBlock !== undefined &&
      holdOwnsBlockedStatus(action, issue, run),
  );
  if (
    !ownedFailureBlockHold ||
    issue.assigneeAgentId !== run.agentId ||
    issue.assigneeUserId ||
    issue.executionRunId ||
    issue.checkoutRunId ||
    issue.unblockDescriptor ||
    preservedResultHasStop(run.resultJson)
  ) {
    return;
  }
  const [acceptedResult] = await tx
    .select({
      terminalState: nativeEffectiveRunTerminalStateSql(nativeRunResults.resultJson),
      disposition: sql<string | null>`${nativeRunResults.resultJson}#>>'{result,reportedWorkDisposition}'`,
    })
    .from(nativeRunResults)
    .where(
      and(
        eq(nativeRunResults.id, resultId),
        eq(nativeRunResults.companyId, scope.companyId),
        eq(nativeRunResults.issueId, scope.issueId),
        eq(nativeRunResults.runId, scope.runId),
        eq(nativeRunResults.schemaStatus, "accepted"),
      ),
    )
    .limit(1);
  if (
    acceptedResult?.terminalState !== "succeeded" ||
    acceptedResult.disposition === "blocked" ||
    (await hasNewerIssueRun(tx, scope)) ||
    (await issueTreeControlService(tx).getActivePauseHoldGate(scope.companyId, scope.issueId)) ||
    !(await issueService(tx).getDependencyReadiness(scope.issueId, tx)).isDependencyReady
  ) {
    return;
  }
  const targetStatus = await resolvePriorNonBlockedIssueStatus(tx, scope, ownedFailureBlockHold.evidence);
  const restored = await issueService(tx).update(issue.id, { status: targetStatus }, tx);
  if (!restored) return;
  await logActivity(tx, {
    companyId: scope.companyId,
    actorType: "system",
    actorId: "native-recovery-notices",
    action: "issue.updated",
    entityType: "issue",
    entityId: issue.id,
    agentId: run.agentId,
    runId: run.id,
    details: {
      status: targetStatus,
      previousStatus: "blocked",
      reason: "native_workspace_finalization_recovered",
      recoveryActionId: ownedFailureBlockHold.id,
      _previous: { status: "blocked" },
    },
  });
}
