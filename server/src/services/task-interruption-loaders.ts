import { and, desc, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  statusDecisions,
  type Db,
} from "@paperclipai/db";
import { EXECUTION_RECONCILIATION_CAUSES } from "@paperclipai/shared";
import { authorizationService } from "./authorization.js";
import { isRestoreHoldCandidateRecoveryAction } from "./execution-blocker.js";
import { NATIVE_AGENT_BLOCKER_HANDOFF_CODE } from "./native-runtime/native-agent-blocker.js";
import { taskWorkspaceProjectRequirements } from "./task-workspace-access.js";

export type RetryDependencies = {
  count: number;
  blocked: boolean;
  cancelled: boolean;
  savingFilesOnly: boolean;
  unresolvedBlockerIssueIds?: string[];
};

export type BatchedRecoveryActionRow = {
  sourceIssueId: string;
  status: string;
  cause: string;
  ownerType: string;
  ownerUserId: string | null;
  updatedAt: Date;
  runId: string | null;
  sourceRunId: string | null;
  continuationDelivery: string | null;
  continuationRunId: string | null;
  hasSystemRecovery: boolean;
  systemRecovery: unknown;
  systemRecoveryActiveAt: unknown;
  hasFreshContinuation: boolean;
  hasFreshSettlement: boolean;
  hasFreshCheck: boolean;
  freshSchema: string | null;
  freshRecordedAt: string | null;
  hasExecutionReconciliation: boolean;
  reconciledRunId: string | null;
  checkKind: string | null;
  nextCheckAt: string | null;
  hasOwnerGoneOrExplicit: boolean;
  hasWorkspaceOwnerStop: boolean;
  workspaceOwnerRecoveryState: string | null;
  workspaceRestoreFailure: string | null;
  workspaceRestoreRecoverySchema: string | null;
};

const RECONCILIATION_CAUSE_SET: ReadonlySet<string> = new Set<string>(EXECUTION_RECONCILIATION_CAUSES);

/**
 * Single batched recovery-action query for `taskInterruptionPresentations`.
 * Only executed when at least one task has an observed run, avoiding an extra
 * query on fresh tasks with no runs (e.g. `GET /api/issues/:id`).
 */
export async function loadBatchedRecoveryActions(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
): Promise<BatchedRecoveryActionRow[]> {
  if (!issueIds.length) return [];
  return db.select({
    sourceIssueId: issueRecoveryActions.sourceIssueId,
    status: issueRecoveryActions.status,
    cause: issueRecoveryActions.cause,
    ownerType: issueRecoveryActions.ownerType,
    ownerUserId: issueRecoveryActions.ownerUserId,
    updatedAt: issueRecoveryActions.updatedAt,
    runId: sql<string | null>`${issueRecoveryActions.evidence}->>'runId'`,
    sourceRunId: sql<string | null>`${issueRecoveryActions.evidence}->>'sourceRunId'`,
    continuationDelivery: sql<string | null>`${issueRecoveryActions.evidence}->>'continuationDelivery'`,
    continuationRunId: sql<string | null>`${issueRecoveryActions.evidence}->>'continuationRunId'`,
    hasSystemRecovery: sql<boolean>`${issueRecoveryActions.evidence} ? 'systemRecovery'`,
    systemRecovery: sql<unknown>`${issueRecoveryActions.evidence}->'systemRecovery'`,
    systemRecoveryActiveAt: sql<unknown>`${issueRecoveryActions.evidence}->'systemRecoveryActiveAt'`,
    hasFreshContinuation: sql<boolean>`${issueRecoveryActions.evidence} ? 'freshContinuation'`,
    hasFreshSettlement: sql<boolean>`${issueRecoveryActions.evidence} ? 'freshContinuationSettlement'`,
    hasFreshCheck: sql<boolean>`${issueRecoveryActions.evidence} ? 'freshContinuationCheck'`,
    freshSchema: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuation,schema}'`,
    freshRecordedAt: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}'`,
    hasExecutionReconciliation: sql<boolean>`${issueRecoveryActions.evidence} ? 'executionReconciliation'`,
    reconciledRunId: sql<string | null>`${issueRecoveryActions.evidence}#>>'{executionReconciliation,runId}'`,
    checkKind: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuationCheck,kind}'`,
    nextCheckAt: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuationCheck,nextCheckAt}'`,
    hasOwnerGoneOrExplicit: sql<boolean>`${issueRecoveryActions.evidence} ?| array['ownerGoneAttestation', 'explicitUserContinuation']`,
    hasWorkspaceOwnerStop: sql<boolean>`${issueRecoveryActions.evidence}->'workspaceOwnerStop' is not null`,
    workspaceOwnerRecoveryState: sql<string | null>`${issueRecoveryActions.evidence}#>>'{workspaceOwnerRecovery,state}'`,
    workspaceRestoreFailure: sql<string | null>`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure'`,
    workspaceRestoreRecoverySchema: sql<string | null>`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema'`,
  })
    .from(issueRecoveryActions)
    .where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.sourceIssueId, [...issueIds])))
    .orderBy(issueRecoveryActions.sourceIssueId, desc(issueRecoveryActions.createdAt));
}

export function deriveRecoveryActionViews(params: {
  recoveryRows: readonly BatchedRecoveryActionRow[];
  runIds: readonly string[];
  recoveringRunIds: readonly string[];
  queuedContinuationIds: readonly string[];
  unfinishedRuns: ReadonlyArray<{ issueId: string; id: string }>;
}) {
  const { recoveryRows, runIds, recoveringRunIds, queuedContinuationIds, unfinishedRuns } = params;
  const runIdSet = new Set(runIds);
  const recoveringRunIdSet = new Set(recoveringRunIds);
  const queuedContinuationIdSet = new Set(queuedContinuationIds);

  const actionMap = new Map<string, Pick<typeof issueRecoveryActions.$inferSelect, "updatedAt" | "evidence">>();
  for (const row of recoveryRows) {
    if (!row.hasSystemRecovery || !row.runId || !runIdSet.has(row.runId)) continue;
    if (!actionMap.has(row.sourceIssueId)) {
      actionMap.set(row.sourceIssueId, {
        updatedAt: row.updatedAt,
        evidence: {
          systemRecovery: row.systemRecovery,
          ...(row.systemRecoveryActiveAt !== null ? { systemRecoveryActiveAt: row.systemRecoveryActiveAt } : {}),
        },
      });
    }
  }

  const freshRows = recoveryRows
    .filter((row) => row.runId && runIdSet.has(row.runId) && (row.hasFreshSettlement || row.hasFreshCheck))
    .map((row) => ({
      issueId: row.sourceIssueId,
      runId: row.runId!,
      delivery: row.continuationDelivery,
      recorded: row.hasFreshContinuation,
      status: row.status,
      schema: row.freshSchema,
      recordedAt: row.freshRecordedAt,
      reconciledRunId: row.reconciledRunId,
      checkKind: row.checkKind,
      nextCheckAt: row.nextCheckAt,
    }));

  const dispositionRows = recoveryRows
    .filter((row) =>
      row.runId && runIdSet.has(row.runId)
      && (row.status === "active" || row.status === "escalated")
      && row.ownerType === "system"
      && RECONCILIATION_CAUSE_SET.has(row.cause)
      && row.ownerUserId === null
      && !row.hasSystemRecovery
      && !row.hasExecutionReconciliation
      && !row.hasFreshContinuation
      && !row.hasFreshCheck
      && !row.hasOwnerGoneOrExplicit,
    )
    .map((row) => ({ issueId: row.sourceIssueId, runId: row.runId!, updatedAt: row.updatedAt }));

  const handedToPerson = new Set(
    recoveringRunIdSet.size === 0
      ? []
      : recoveryRows
          .filter((row) =>
            row.runId && recoveringRunIdSet.has(row.runId)
            && (row.hasOwnerGoneOrExplicit
              || !["exact_recovery_pending", "backoff"].includes(row.checkKind ?? "exact_recovery_pending")),
          )
          .map((row) => row.sourceIssueId),
  );

  const waitingContinuationRunIds = new Set(
    queuedContinuationIdSet.size === 0
      ? []
      : recoveryRows
          .filter((row) =>
            row.hasFreshContinuation
            && row.continuationDelivery === "delivered"
            && row.continuationRunId && queuedContinuationIdSet.has(row.continuationRunId),
          )
          .map((row) => row.continuationRunId!),
  );

  const ownerStopRequired = new Set(
    recoveryRows
      .filter((row) =>
        row.cause === "native_workspace_finalization_owner_unverified"
        && row.ownerType === "board"
        && (row.status === "active" || row.status === "escalated")
        && row.runId && runIdSet.has(row.runId)
        && !row.hasWorkspaceOwnerStop
        && (row.workspaceOwnerRecoveryState ?? "") !== "resuming",
      )
      .map((row) => `${row.sourceIssueId}:${row.runId}`),
  );

  const continuationCandidateRuns = unfinishedRuns.filter((run) =>
    recoveryRows.some((row) =>
      row.sourceIssueId === run.issueId
      && (row.runId ?? row.sourceRunId) === run.id
      && RECONCILIATION_CAUSE_SET.has(row.cause)
      && !row.hasExecutionReconciliation
      && !row.hasFreshContinuation,
    ),
  );

  const restoreHoldCandidateIssueIds = new Set(
    recoveryRows
      .filter((row) => isRestoreHoldCandidateRecoveryAction(row))
      .map((row) => row.sourceIssueId),
  );

  return {
    actionMap,
    freshRows,
    dispositionRows,
    handedToPerson,
    waitingContinuationRunIds,
    ownerStopRequired,
    continuationCandidateRuns,
    restoreHoldCandidateIssueIds,
  };
}

export async function filterAdmittedNativeResumes(params: {
  db: Db;
  companyId: string;
  resumeCandidates: Array<{ id: string; nativeResumeAt: Date | null }>;
  awaitsExactRemoteResume: (
    issue: Pick<typeof issues.$inferSelect, "status" | "executionRunId">,
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "processPid" | "processGroupId">,
    coordinator: Pick<typeof nativeRunFinalizations.$inferSelect, "failureDetail">,
  ) => boolean;
}): Promise<void> {
  const { db, companyId, resumeCandidates, awaitsExactRemoteResume } = params;
  if (!resumeCandidates.length) return;
  const { readNativeSessionResumptionAgent } = await import("./native-runtime/native-session-resumption-admission.js");
  const candidateIds = resumeCandidates.map((run) => run.id);
  const [fullRuns, coordinators] = await Promise.all([
    db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, candidateIds))),
    db.select().from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.companyId, companyId),
      inArray(nativeRunFinalizations.runId, candidateIds),
    )),
  ]);
  const issueIds = [...new Set(fullRuns.flatMap((run) => (run.nativeIssueId ? [run.nativeIssueId] : [])))];
  const issueRows = issueIds.length
    ? await db.select().from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)))
    : [];
  const runById = new Map(fullRuns.map((run) => [run.id, run]));
  const coordinatorByRun = new Map(coordinators.map((row) => [row.runId, row]));
  const issueById = new Map(issueRows.map((row) => [row.id, row]));
  for (let start = 0; start < resumeCandidates.length; start += 4) {
    await Promise.all(resumeCandidates.slice(start, start + 4).map(async (candidate) => {
      const run = runById.get(candidate.id);
      const issue = run?.nativeIssueId ? issueById.get(run.nativeIssueId) : undefined;
      const coordinator = coordinatorByRun.get(candidate.id);
      const admitted = run && issue && coordinator
        && (awaitsExactRemoteResume(issue, run, coordinator)
          || await readNativeSessionResumptionAgent(db, { issue, run, coordinator }).catch(() => null));
      if (!admitted) candidate.nativeResumeAt = null;
    }));
  }
}

export async function clearUnheldDecisionWaits(
  db: Db,
  companyId: string,
  decisionWaits: Array<{
    id: string;
    issueId: string;
    requestedByActorId: string | null;
    sourceRunId: string | null;
    executionWaitReason: string | null;
  }>,
): Promise<void> {
  if (!decisionWaits.length) return;
  const { pendingContinuationDecisionWaits } = await import("./explicit-native-continuation.js");
  const held = await pendingContinuationDecisionWaits(
    db,
    companyId,
    decisionWaits.flatMap((wait) => (wait.requestedByActorId
      ? [{ id: wait.id, issueId: wait.issueId, actorId: wait.requestedByActorId, taskRetrySourceRunId: wait.sourceRunId }]
      : [])),
  );
  for (const wait of decisionWaits) {
    if (!held.has(wait.id)) wait.executionWaitReason = null;
  }
}

export async function loadRetryDependencyMap(
  db: Db,
  companyId: string,
  retryIssueIds: readonly string[],
): Promise<Map<string, RetryDependencies>> {
  const map = new Map<string, RetryDependencies>();
  if (!retryIssueIds.length) return map;
  const { issueService } = await import("./issues.js");
  const readiness = await issueService(db).listDependencyReadiness(companyId, [...retryIssueIds]);
  const blockerIds = [...new Set([...readiness.values()].flatMap((row) => row.unresolvedBlockerIssueIds))];
  const statusRows = blockerIds.length
    ? await db.select({ id: issues.id, status: issues.status }).from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, blockerIds)))
    : [];
  const statusById = new Map(statusRows.map((row) => [row.id, row.status]));
  for (const [waitingIssueId, row] of readiness) {
    const blockerList = [...new Set(row.unresolvedBlockerIssueIds)];
    if (!blockerList.length) continue;
    const statuses = blockerList.map((id) => statusById.get(id));
    const saving = new Set(row.pendingFinalizeBlockerIssueIds);
    map.set(waitingIssueId, {
      count: blockerList.length,
      blocked: statuses.includes("blocked"),
      cancelled: statuses.includes("cancelled"),
      savingFilesOnly: blockerList.every((id) => saving.has(id)),
      unresolvedBlockerIssueIds: blockerList,
    });
  }
  return map;
}

export async function loadWaitingOnBlockers(
  db: Db,
  companyId: string,
  settledIssueIds: readonly string[],
): Promise<Set<string>> {
  const set = new Set<string>();
  if (!settledIssueIds.length) return set;
  const { issueService } = await import("./issues.js");
  const readiness = await issueService(db).listDependencyReadiness(companyId, [...settledIssueIds]);
  for (const [waitingIssueId, row] of readiness) {
    if (row.unresolvedBlockerIssueIds.length) set.add(waitingIssueId);
  }
  return set;
}

export async function loadDeniedProjectAccess(
  db: Db,
  companyId: string,
  deniedIssues: ReadonlyArray<{ id: string; assigneeAgentId: string | null }>,
): Promise<{
  requirements: Map<string, { projectIds: string[]; available: boolean }>;
  currentAccess: Map<string, boolean>;
}> {
  const currentAccess = new Map<string, boolean>();
  if (!deniedIssues.length) {
    return { requirements: new Map(), currentAccess };
  }
  const requirements = await taskWorkspaceProjectRequirements(db, companyId, deniedIssues.map((issue) => issue.id));
  const deniedByAgent = new Map<string, Set<string>>();
  for (const issue of deniedIssues) {
    const reqIds = deniedByAgent.get(issue.assigneeAgentId!) ?? new Set<string>();
    for (const projectId of requirements.get(issue.id)?.projectIds ?? []) reqIds.add(projectId);
    if (reqIds.size) deniedByAgent.set(issue.assigneeAgentId!, reqIds);
  }
  const authorization = authorizationService(db);
  await Promise.all([...deniedByAgent].map(async ([agentId, reqIds]) => {
    const targetProjectIds = [...reqIds];
    const decisions = await authorization.decideReads(
      { type: "agent", agentId, companyId, source: "agent_key" },
      targetProjectIds.map((projectId) => ({ type: "project" as const, companyId, projectId })),
    );
    targetProjectIds.forEach((projectId, index) => currentAccess.set(`${agentId}:${projectId}`, decisions[index]?.allowed === true));
  }));
  return { requirements, currentAccess };
}

export async function loadInterruptWaits(
  db: Db,
  companyId: string,
  interruptQueueIds: readonly string[],
  wakeIssue: SQL<string>,
  queuedInterruptRequestedAt: SQL<string | null>,
) {
  if (!interruptQueueIds.length) return [];
  return db.select({
    issueId: wakeIssue,
    id: agentWakeupRequests.id,
    requestedAt: agentWakeupRequests.requestedAt,
    queuedInterruptRequestedAt,
  })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.id, [...interruptQueueIds]),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload}#>>'{queuedCommentInterrupt,actorId}' is not null`,
    ));
}

export async function loadPersonRequestedRunIds(
  db: Db,
  companyId: string,
  queuedContinuationIds: readonly string[],
): Promise<Set<string>> {
  if (!queuedContinuationIds.length) return new Set();
  const rows = await db.select({ runId: agentWakeupRequests.runId })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.runId, [...queuedContinuationIds]),
      eq(agentWakeupRequests.requestedByActorType, "user"),
    ));
  return new Set(rows.flatMap((row) => (row.runId ? [row.runId] : [])));
}

export async function loadAgentBlockerHandoffRunIds(
  db: Db,
  companyId: string,
  blockedSucceededRunIds: readonly string[],
): Promise<Set<string>> {
  if (!blockedSucceededRunIds.length) return new Set();
  const rows = await db.select({ runId: statusDecisions.runId })
    .from(statusDecisions)
    .where(and(
      eq(statusDecisions.companyId, companyId),
      inArray(statusDecisions.runId, [...blockedSucceededRunIds]),
      eq(statusDecisions.reasonCode, NATIVE_AGENT_BLOCKER_HANDOFF_CODE),
      eq(statusDecisions.applicationState, "applied"),
    ));
  return new Set(rows.map((row) => row.runId));
}

export async function loadWaitingOnOpenSubtasks(
  db: Db,
  companyId: string,
  parentIds: readonly string[],
): Promise<Set<string>> {
  if (!parentIds.length) return new Set();
  const rows = await db.selectDistinct({ parentId: issues.parentId })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      inArray(issues.parentId, [...parentIds]),
      notInArray(issues.status, ["done", "cancelled"]),
    ));
  return new Set(rows.flatMap((row) => (row.parentId ? [row.parentId] : [])));
}
