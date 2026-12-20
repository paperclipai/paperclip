import { notifyIssueReviewState } from "./issue-review-state-notifications.js";
import { notifyChatConfirmationResolution } from "./chat-confirmation-notifications.js";
import { enqueueTerminalIssueInteractionChatPublications } from "./chat-interaction-publications.js";
import { connectionManagementService } from "./connection-management.js";
import { chatCredentialEntryGenerations } from "./chat-channels/credentials.js";
import { and, asc, desc, eq, gt, gte, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { activityLog, approvals, chatConversations, chatEndpoints, chatExternalPrincipals, chatIdentityLinks, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations, toolConnections, toolInvocations, companyMemberships, connectionIntentDeliveries, issueApprovals, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { connectionIntentPayloadSchema, isRetiredSatisfiedConnectionIntent } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { chatCredentialRotationId, connectionIntentService } from "./connection-intents.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { logger } from "../middleware/logger.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import { createToolGatewayService } from "./tool-gateway.js";
import { isAiAuthenticationBlocked, isAiAuthenticationFailure, isAiAuthenticationRepairable } from "./ai-auth-failure.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { activeIssueInteractionCondition } from "./issue-question-context.js";
import { attributeBlock, blockedStatusDetailsSql } from "./interruption-block-release.js";
import {
  hasNativeLocalProcessStop,
  PROCESS_IDENTITY_RECORDED,
  PROCESS_START_REQUESTED,
  recordedLocalExecutionStopped,
  recordUnidentifiedLocalRunnerStop,
} from "./native-local-process-stop.js";
import { effectiveReconciliationHoldPredicate } from "./pre-dispatch-execution-evidence.js";
import { hasRecoveredCleanupStopReceipt, hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";
import { latestHeartbeatRunIdForIssueSubquery } from "./heartbeat-run-issue-lookup.js";

type Task = Pick<typeof issues.$inferSelect, "id" | "companyId" | "projectId" | "status" | "assigneeAgentId" | "assigneeUserId" | "responsibleUserId">;
type Intent = Pick<typeof issueThreadInteractions.$inferSelect, "id" | "companyId" | "issueId" | "kind" | "status" | "payload" | "addresseeUserId"> & Partial<Pick<typeof issueThreadInteractions.$inferSelect, "sourceRunId">>;

const PROVIDER_SIDE_EFFECT_ITEM_KINDS = new Set<string>([
  "command_execution",
  "commandExecution",
  "file_change",
  "fileChange",
  "collabAgentToolCall",
  "subAgentActivity",
]);

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function isAiAuthRecoveryCause(cause: string, latestErrorCode?: string | null): boolean {
  return cause === "configuration_incomplete"
    || cause === "stranded_assigned_issue"
    || cause === "native_provider_terminal_failed"
    || isAiAuthenticationFailure(cause)
    || Boolean(latestErrorCode && isAiAuthenticationFailure(latestErrorCode) && cause === latestErrorCode);
}

function hasWorkspaceRecoveryObligation(evidence: Record<string, unknown> | null | undefined): boolean {
  if (!evidence) return false;
  return Boolean(
    evidence.workspaceFinalizationBlock
    || evidence.workspaceRestoreFailure
    || evidence.workspaceRestoreRecovery
    || evidence.workspaceRecovery,
  );
}

function localProcessStopped(pid: number | null): boolean {
  if (pid === null) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function hasUnconfirmedRunProcessStop(
  db: Db,
  companyId: string,
  run: typeof heartbeatRuns.$inferSelect,
): Promise<boolean> {
  const leases = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, companyId),
    eq(environmentLeases.heartbeatRunId, run.id),
  ));
  if (leases.some((lease) => lease.provider !== "local")) {
    return !leases.every((lease) => hasRemoteTerminationReceipt(lease) || hasRecoveredCleanupStopReceipt(lease));
  }
  if (leases.some((lease) => !lease.releasedAt || lease.cleanupStatus === "failed")) {
    return true;
  }
  if (run.processPid !== null || run.processGroupId !== null) {
    if (run.runtimeMode === "native") {
      const stopped =
        await recordedLocalExecutionStopped(db, run)
        || await hasNativeLocalProcessStop(db, companyId, run.id);
      return !stopped;
    }
    return !localProcessStopped(run.processPid) || !localProcessStopped(run.processGroupId ? -run.processGroupId : null);
  }
  if (run.runtimeMode === "native") {
    const [latestProcessEvent] = await db.select({ eventType: heartbeatRunEvents.eventType })
      .from(heartbeatRunEvents)
      .where(and(
        eq(heartbeatRunEvents.companyId, companyId),
        eq(heartbeatRunEvents.runId, run.id),
        isNull(heartbeatRunEvents.sourceEventId),
        inArray(heartbeatRunEvents.eventType, [
          PROCESS_START_REQUESTED,
          PROCESS_IDENTITY_RECORDED,
          "native.local_process_stopped",
        ]),
      ))
      .orderBy(desc(heartbeatRunEvents.seq))
      .limit(1);
    if (
      latestProcessEvent?.eventType === PROCESS_START_REQUESTED
      && !await recordUnidentifiedLocalRunnerStop(db, run, { record: false })
    ) {
      return true;
    }
  }
  return false;
}

async function hasUnconfirmedRunActionOutcome(
  db: Db,
  companyId: string,
  run: typeof heartbeatRuns.$inferSelect,
): Promise<boolean> {
  if (await hasUnconfirmedRunProcessStop(db, companyId, run)) return true;
  const apiReceipts = recordOf(recordOf(run.resultJson).apiToolReceipts);
  for (const receipt of Object.values(apiReceipts)) {
    const entry = recordOf(receipt);
    if (entry.state !== "completed" || typeof entry.operationId !== "string") {
      return true;
    }
    if (!("result" in entry) && !entry.encryptedResult) {
      return true;
    }
    let decodedResult: Record<string, unknown>;
    if (entry.encryptedResult) {
      try {
        const decrypted = await getSecretProvider("local_encrypted").resolveVersion({
          material: recordOf(entry.encryptedResult),
          externalRef: null,
        });
        decodedResult = recordOf(JSON.parse(decrypted));
      } catch {
        return true;
      }
    } else {
      decodedResult = recordOf(entry.result);
    }
    if (decodedResult.outcome === "unknown" || decodedResult.error === "api_outcome_unknown") {
      return true;
    }
  }
  const [finalization] = await db.select({
    leaseOwner: nativeRunFinalizations.leaseOwner,
    failureDetail: nativeRunFinalizations.failureDetail,
  }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, companyId),
    eq(nativeRunFinalizations.runId, run.id),
  )).limit(1);
  if (finalization) {
    if (finalization.leaseOwner !== null) return true;
    const detail = recordOf(finalization.failureDetail);
    if (detail.successorRunId) return true;
    if (detail.replacementDenied && detail.replacementDenied !== "ai_connection_restored") return true;
    if (Array.isArray(detail.unconfirmedActions) && detail.unconfirmedActions.length > 0) return true;
  }
  const [unverifiedInvocation] = await db.select({ id: toolInvocations.id }).from(toolInvocations).where(and(
    eq(toolInvocations.companyId, companyId),
    eq(toolInvocations.runId, run.id),
    sql`(${toolInvocations.riskLevel} is distinct from 'read'
      or ${toolInvocations.status} <> 'succeeded'
      or ${toolInvocations.completedAt} is null
      or ${toolInvocations.resultHash} is null)`,
  )).limit(1);
  if (unverifiedInvocation) return true;
  const events = await db.select({
    seq: heartbeatRunEvents.seq,
    eventType: heartbeatRunEvents.eventType,
    payload: heartbeatRunEvents.payload,
  }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, companyId),
    eq(heartbeatRunEvents.runId, run.id),
    inArray(heartbeatRunEvents.eventType, [
      "item.started",
      "item.updated",
      "item.completed",
      "tool.execution.started",
      "tool.execution.completed",
    ]),
  ));
  if (!events.length) return false;
  const startedToolIds = new Map<string, number>();
  const completedToolIds = new Map<string, number>();
  for (const event of events) {
    const outer = recordOf(event.payload);
    const inner = outer.prpEvent ? recordOf(recordOf(outer.prpEvent).payload) : outer;
    if (event.eventType.startsWith("item.")) {
      const item = inner.item ? recordOf(inner.item) : inner;
      if (PROVIDER_SIDE_EFFECT_ITEM_KINDS.has(String(item.kind ?? item.type ?? ""))) {
        return true;
      }
      continue;
    }
    const execKey = String(inner.executionId ?? inner.name ?? "");
    if (!execKey) return true;
    if (event.eventType === "tool.execution.started") {
      startedToolIds.set(execKey, event.seq);
    } else if (
      event.eventType === "tool.execution.completed"
      && inner.status === "completed"
      && (inner.exitCode == null || inner.exitCode === 0)
      && inner.error == null
    ) {
      completedToolIds.set(execKey, event.seq);
    }
  }
  for (const [execKey, startSeq] of startedToolIds) {
    const completeSeq = completedToolIds.get(execKey);
    if (completeSeq === undefined || completeSeq <= startSeq) return true;
  }
  return false;
}

function actionMatchesLatestAiFailure(
  candidate: { cause: string; evidence: Record<string, unknown> },
  latest: Pick<typeof heartbeatRuns.$inferSelect, "id" | "errorCode">,
  issueStatusVersion: number,
): boolean {
  const candidateRunId = candidate.evidence.latestRunId ?? candidate.evidence.runId ?? candidate.evidence.sourceRunId;
  if (candidateRunId !== latest.id) return false;
  if (!isAiAuthRecoveryCause(candidate.cause, latest.errorCode)) return false;
  if (hasWorkspaceRecoveryObligation(candidate.evidence)) return false;
  if (recordOf(candidate.evidence.automaticRecovery).replay === "blocked") return false;
  const failureBlock = candidate.evidence.nativeFailureBlock;
  if (failureBlock && typeof failureBlock === "object" && !Array.isArray(failureBlock)) {
    const blockRecord = failureBlock as { runId?: unknown; statusVersion?: unknown };
    if (blockRecord.runId && blockRecord.runId !== latest.id) return false;
    if (typeof blockRecord.statusVersion === "number" && blockRecord.statusVersion !== issueStatusVersion) {
      return false;
    }
  }
  return true;
}

export type AiBlockedTaskRecovery = {
  runId: string;
  actionIds: string[];
};

/** The same recovery must own both automatic retirement and reopening a block. */
export async function currentAiBlockedTaskRecovery(
  db: Db,
  task: Pick<Task, "id" | "companyId" | "status">,
  sourceRunId: string | null | undefined,
): Promise<AiBlockedTaskRecovery | null> {
  if (task.status !== "blocked" || !sourceRunId) return null;
  const [issue] = await db.select({
    id: issues.id,
    status: issues.status,
    statusVersion: issues.statusVersion,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
    unblockDescriptor: issues.unblockDescriptor,
    lastStatusDecisionId: issues.lastStatusDecisionId,
  }).from(issues).where(and(
    eq(issues.companyId, task.companyId),
    eq(issues.id, task.id),
  )).limit(1);
  if (!issue || issue.status !== "blocked" || issue.assigneeUserId || !issue.assigneeAgentId || issue.unblockDescriptor) {
    return null;
  }
  const [latest] = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, task.companyId),
    sql`${heartbeatRuns.id} = (${latestHeartbeatRunIdForIssueSubquery(task.companyId, task.id)})`,
  ));
  if (
    latest?.id !== sourceRunId
    || latest.status !== "failed"
    || latest.agentId !== issue.assigneeAgentId
    || !isAiAuthenticationRepairable(latest)
    || hasRequiredWorkspaceRecovery(latest.resultJson)
  ) {
    return null;
  }
  const [restrictedChat] = await db.select({ id: chatConversations.id }).from(chatConversations)
    .innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId))
    .where(and(eq(chatConversations.companyId, task.companyId), eq(chatConversations.issueId, task.id),
      eq(chatEndpoints.externalExecutionPolicy, "restricted"))).limit(1);
  if (restrictedChat) return null;

  const blockFloor = latest.startedAt ?? latest.createdAt;
  const [latestBlockActivity] = await db.select({
    actorType: activityLog.actorType,
    actorId: activityLog.actorId,
    agentId: activityLog.agentId,
    details: activityLog.details,
  }).from(activityLog).where(and(
    eq(activityLog.companyId, task.companyId),
    eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, task.id),
    gte(activityLog.createdAt, blockFloor),
    blockedStatusDetailsSql(activityLog.details),
  )).orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1);
  if (latestBlockActivity && ["user", "assignee"].includes(attributeBlock(latestBlockActivity, issue.assigneeAgentId))) {
    return null;
  }

  const openActions = await db.select({
    id: issueRecoveryActions.id,
    status: issueRecoveryActions.status,
    cause: issueRecoveryActions.cause,
    evidence: issueRecoveryActions.evidence,
  }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, task.companyId),
    eq(issueRecoveryActions.sourceIssueId, task.id),
    or(
      inArray(issueRecoveryActions.status, ["active", "escalated"]),
      effectiveReconciliationHoldPredicate(),
    ),
  ));

  const issueStatusVersion = Number(issue.statusVersion);
  if (openActions.some((row) => !actionMatchesLatestAiFailure(row, latest, issueStatusVersion))) {
    return null;
  }
  if (openActions.length === 0) {
    if (!isAiAuthenticationBlocked(latest) || issue.lastStatusDecisionId !== null) return null;
  }
  if (await hasUnconfirmedRunActionOutcome(db, task.companyId, latest)) return null;

  return {
    runId: latest.id,
    actionIds: openActions
      .filter((row) => row.status === "active" || row.status === "escalated")
      .map((row) => row.id),
  };
}

/** Verify existing access only. This never installs tools, grants access, or adopts an identity. */
async function findAvailableConnection(db: Db, task: Task, intent: Intent, policyRunId?: string | null) {
  if (intent.kind !== "connection_intent" || intent.status !== "pending"
    || intent.companyId !== task.companyId || intent.issueId !== task.id
    || task.assigneeUserId) return null;
  const parsed = connectionIntentPayloadSchema.safeParse(intent.payload);
  if (!parsed.success) return null;
  const payload = parsed.data;
  if (payload.savedSetup && payload.purpose === "channel") {
    if (payload.requestingAgentId !== task.assigneeAgentId || !intent.addresseeUserId) return null;
    const [endpoint] = await db.select().from(chatEndpoints).where(and(eq(chatEndpoints.id, payload.savedSetup.endpointId),
      eq(chatEndpoints.companyId, task.companyId), eq(chatEndpoints.connectionId, payload.savedSetup.connectionId),
      eq(chatEndpoints.assignedAgentId, payload.requestingAgentId), eq(chatEndpoints.status, "active")));
    if (!endpoint || endpoint.sponsorUserId !== intent.addresseeUserId) return null;
    const [connection] = await db.select().from(toolConnections).where(and(eq(toolConnections.id, endpoint.connectionId),
      eq(toolConnections.companyId, task.companyId), eq(toolConnections.status, "active"), eq(toolConnections.enabled, true)));
    if (!connection || !["ok", "healthy"].includes(connection.healthStatus)) return null;
    if (payload.savedSetup.action === "confirm_identity") {
      if (!endpoint.providerAccountId) return null;
      const [link] = await db.select({ id: chatIdentityLinks.id }).from(chatIdentityLinks)
        .innerJoin(chatExternalPrincipals, and(eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
          eq(chatExternalPrincipals.companyId, chatIdentityLinks.companyId)))
        .where(and(eq(chatIdentityLinks.companyId, task.companyId), eq(chatIdentityLinks.endpointId, endpoint.id),
          eq(chatIdentityLinks.paperclipUserId, intent.addresseeUserId), eq(chatIdentityLinks.status, "linked"),
          eq(chatExternalPrincipals.provider, endpoint.provider), eq(chatExternalPrincipals.providerAccountId, endpoint.providerAccountId)))
        .limit(1);
      if (!link) return null;
    }
    if (payload.savedSetup.action === "enter_credentials") {
      const proof = payload.savedSetup.credentialEntry;
      if (!proof) return null;
      const generations = chatCredentialEntryGenerations(endpoint.setup);
      const fields = Object.keys(proof.previousGenerations);
      const changed = fields.filter(field => typeof generations[field] === "string" && generations[field] !== proof.previousGenerations[field]);
      if (!changed.length || (proof.requireAll && changed.length !== fields.length)) return null;
      if (changed.some(field => field === "signingSecret" || field === "webhookSecret") && !endpoint.setup.webhookVerifiedAt) return null;
    }
    if (payload.savedSetup.credentialRotation) {
      // Rotation commits its generation and clears webhook verification in the
      // same transaction as vault refs. Old health cannot satisfy this request.
      const generation = chatCredentialRotationId(endpoint.setup);
      if (!generation || generation === payload.savedSetup.credentialRotation.previousId || !endpoint.setup.webhookVerifiedAt) return null;
    }
    const capability = await connectionManagementService(db).capability({ type: "agent", agentId: payload.requestingAgentId,
      companyId: task.companyId, onBehalfOfUserId: intent.addresseeUserId }, "connections:configure", {
      type: "connection_management", companyId: task.companyId, connectionId: connection.id, projectId: task.projectId,
      issueId: task.id, targetAgentId: payload.requestingAgentId, purpose: "chat", operation: "chat.authentication_handoff",
    });
    return capability.allowed ? connection : null;
  }
  // Setup, access changes and inbox requests still need their governed paths.
  if ((payload.purpose && payload.purpose !== "ai") || payload.agentSetup || payload.savedSetup || payload.accessRequest || payload.upstreamService
    || payload.requestingAgentId !== task.assigneeAgentId || !intent.addresseeUserId) return null;
  if (intent.addresseeUserId !== "local-board") {
    const [membership] = await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, task.companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, intent.addresseeUserId),
    ));
    if (membership?.status !== "active" || !membership.membershipRole || membership.membershipRole === "viewer") return null;
  }
  if (payload.purpose === "ai") {
    if (!intent.sourceRunId || task.responsibleUserId === undefined
      || (task.responsibleUserId && task.responsibleUserId !== intent.addresseeUserId)) return null;
    const [source] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, intent.sourceRunId), eq(heartbeatRuns.companyId, task.companyId),
      eq(heartbeatRuns.agentId, payload.requestingAgentId),
    ));
    // Only an obsolete authentication repair can retire automatically. A live
    // agent's request for a different account is still a human decision.
    if (!source || source.status !== "failed" || source.responsibleUserId !== intent.addresseeUserId
      || (source.nativeIssueId ?? source.contextSnapshot?.issueId ?? source.contextSnapshot?.taskId) !== task.id
      || !isAiAuthenticationRepairable(source)) return null;
    return connectionIntentService(db).usableConnectionForAgent({ companyId: task.companyId,
      agentId: payload.requestingAgentId, responsibleUserId: intent.addresseeUserId, serviceSlug: payload.serviceSlug,
      purpose: "ai", sourceRunId: intent.sourceRunId });
  }
  const connection = await connectionIntentService(db).usableConnectionForAgent({ companyId: task.companyId,
    agentId: payload.requestingAgentId, responsibleUserId: intent.addresseeUserId, serviceSlug: payload.serviceSlug });
  if (!connection) return null;
  // Use the gateway's exact descriptors and listing policy, including task,
  // project and routine context. Per-invocation approvals remain enforced.
  const access = await createToolGatewayService(db).summarizeConnectionAccessForAgent({
    companyId: task.companyId, connectionId: connection.id, agentId: payload.requestingAgentId,
    heartbeatRunId: policyRunId === undefined ? intent.sourceRunId ?? null : policyRunId,
    issueId: task.id, projectId: task.projectId,
  });
  return access.allowedCount + access.askFirstCount > 0 ? connection : null;
}

export async function findSatisfiedConnection(db: Db, task: Task, intent: Intent, policyRunId?: string | null) {
  const aiRepair = connectionIntentPayloadSchema.safeParse(intent.payload).data?.purpose === "ai";
  if (!["in_progress", "in_review"].includes(task.status) && !(aiRepair && task.status === "blocked")) return null;
  // Only the current repair may retire a card or restore a blocked task. Older
  // retired cards still recheck current access without owning the later block.
  if (task.status === "blocked" && !await currentAiBlockedTaskRecovery(db, task, intent.sourceRunId)) return null;
  return findAvailableConnection(db, task, intent, policyRunId);
}

/** Recheck both live requests and system-retired cards against the next run. */
export async function connectionContinuationPendingResponse(db: Db, task: Task, responsibleUserId: string | null,
  policyRunId?: string | null, verifiedAnswerTarget?: string): Promise<"interaction" | "approval" | null> {
  const interactions = await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, task.companyId), eq(issueThreadInteractions.issueId, task.id),
    or(
      and(
        eq(issueThreadInteractions.status, "pending"),
        activeIssueInteractionCondition({ runId: policyRunId, responsibleUserId }),
      ),
      and(eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "expired")),
    ),
  ));
  for (const interaction of interactions) {
    // The recipient is waiting to answer this exact card. All other waits still apply.
    if (interaction.id === verifiedAnswerTarget) continue;
    const retired = isRetiredSatisfiedConnectionIntent(interaction);
    if (interaction.status !== "pending" && !retired) continue;
    if (retired && (interaction.payload as { requestingAgentId?: string }).requestingAgentId !== task.assigneeAgentId) continue;
    const payload = connectionIntentPayloadSchema.safeParse(interaction.payload).data;
    if (retired && payload?.purpose === "ai" && await connectionIntentService(db).aiRequestHasSupersededProvider(
      task.companyId, payload.requestingAgentId, payload.serviceSlug,
    )) continue;
    if (interaction.addresseeUserId !== responsibleUserId) return "interaction";
    const connection = await findAvailableConnection(db, task, { ...interaction, status: "pending" }, policyRunId);
    // Historical system retirements describe a service need, not a permanent
    // binding to an account the user may later replace. Delivery and native
    // response projection still validate their own exact recorded connection.
    if (!connection) return "interaction";
  }
  const [approval] = await db.select({ id: approvals.id }).from(issueApprovals).innerJoin(approvals, and(
    eq(approvals.id, issueApprovals.approvalId), eq(approvals.companyId, issueApprovals.companyId),
  )).where(and(eq(issueApprovals.companyId, task.companyId), eq(issueApprovals.issueId, task.id),
    inArray(approvals.status, ["pending", "revision_requested"]))).limit(1);
  return approval ? "approval" : null;
}

export function satisfiedConnectionIntentService(db: Db) {
  let afterId: string | null = null;
  return {
    async sweepPending() {
      const candidates = await db.select({ id: issueThreadInteractions.id, issueId: issues.id, companyId: issues.companyId })
        .from(issueThreadInteractions).innerJoin(issues, and(
          eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId),
        )).where(and(eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "pending"),
          notInArray(issues.status, ["done", "cancelled"]), isNull(issues.assigneeUserId),
          ...(afterId ? [gt(issueThreadInteractions.id, afterId)] : [])))
        .orderBy(asc(issueThreadInteractions.id)).limit(50);
      // Rotate past unavailable cards so they cannot starve a later ready one.
      afterId = candidates.length === 50 ? candidates[49]!.id : null;
      let satisfied = 0;
      let failed = 0;
      for (const candidate of candidates) {
        const publications: ActivityPublication[] = [];
        try {
          const updated = await db.transaction(async (tx) => {
            const txDb = tx as unknown as Db;
            const [task] = await tx.select().from(issues).where(and(
              eq(issues.id, candidate.issueId), eq(issues.companyId, candidate.companyId),
            )).for("update");
            const [intent] = await tx.select().from(issueThreadInteractions).where(and(
              eq(issueThreadInteractions.id, candidate.id), eq(issueThreadInteractions.companyId, candidate.companyId),
              eq(issueThreadInteractions.issueId, candidate.issueId),
            )).for("update");
            if (!task || !intent) return false;
            if (intent.addresseeUserId && intent.addresseeUserId !== "local-board") {
              await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
                eq(companyMemberships.companyId, candidate.companyId), eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, intent.addresseeUserId),
              )).for("share");
            }
            const aiRepair = connectionIntentPayloadSchema.safeParse(intent.payload).data?.purpose === "ai";
            const continues = ["in_progress", "in_review"].includes(task.status) || (aiRepair && task.status === "blocked");
            const connection = continues ? await findSatisfiedConnection(txDb, task, intent)
              : ["done", "cancelled"].includes(task.status) ? null : await findAvailableConnection(txDb, task, intent);
            if (!connection) return false;
            await notifyIssueReviewState(tx, candidate);
            const now = new Date();
            // Retire the obsolete request without inventing a human approval.
            await notifyChatConfirmationResolution(tx, intent);
            const [retired] = await tx.update(issueThreadInteractions).set({ status: "expired", resolvedAt: now, updatedAt: now,
              result: { version: 1, outcome: "expired", connectionId: connection.id,
                reason: "An already authorized connection is available to the requesting agent." },
            }).where(and(eq(issueThreadInteractions.id, intent.id), eq(issueThreadInteractions.status, "pending"))).returning();
            if (!retired) return false;
            const { issueThreadInteractionService } = await import("./issue-thread-interactions.js");
            const interaction = await issueThreadInteractionService(txDb).getById(retired.id);
            if (interaction) await enqueueTerminalIssueInteractionChatPublications(txDb, interaction);
            await tx.update(issues).set({ updatedAt: now }).where(and(eq(issues.id, task.id), eq(issues.companyId, task.companyId)));
            if (continues) {
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection);
              await tx.insert(connectionIntentDeliveries).values({ interactionId: intent.id, companyId: task.companyId }).onConflictDoNothing();
            }
            await logActivity(txDb, { companyId: task.companyId, actorType: "system", actorId: "connection-reconciliation",
              action: "issue.thread_interaction_resolved", entityType: "issue", entityId: task.id,
              details: { interactionId: intent.id, interactionKind: "connection_intent", status: "expired",
                connectionId: connection.id, resolutionSource: "existing_connection" },
            }, publications);
            return true;
          });
          for (const publication of publications) publishActivity(publication);
          if (updated) satisfied += 1;
        } catch (error) {
          failed += 1;
          logger.warn({ err: error, interactionId: candidate.id }, "Could not reconcile an already available connection");
        }
      }
      return { scanned: candidates.length, satisfied, failed };
    },
  };
}
