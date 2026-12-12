import { notifyIssueReviewState } from "./issue-review-state-notifications.js";
import { notifyChatConfirmationResolution } from "./chat-confirmation-notifications.js";
import { enqueueTerminalIssueInteractionChatPublications } from "./chat-interaction-publications.js";
import { connectionManagementService } from "./connection-management.js";
import { chatCredentialEntryGenerations } from "./chat-channels/credentials.js";
import { and, asc, desc, eq, gt, gte, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { activityLog, approvals, chatConversations, chatEndpoints, chatExternalPrincipals, chatIdentityLinks, heartbeatRuns, issueRecoveryActions, toolConnections, companyMemberships, connectionIntentDeliveries, issueApprovals, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { connectionIntentPayloadSchema, EXECUTION_RECONCILIATION_CAUSES, type IssueRecoveryAction } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { chatCredentialRotationId, connectionIntentService } from "./connection-intents.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { logger } from "../middleware/logger.js";
import { createToolGatewayService } from "./tool-gateway.js";
import { isAiAuthenticationBlocked, isAiAuthenticationRepairable } from "./ai-auth-failure.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { attributeBlock, blockedStatusDetailsSql } from "./interruption-block-release.js";
import { NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES } from "./native-runtime/native-workspace-reconstruction.js";
import { effectiveReconciliationHoldPredicate } from "./pre-dispatch-execution-evidence.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";

type Task = Pick<typeof issues.$inferSelect, "id" | "companyId" | "projectId" | "status" | "assigneeAgentId" | "assigneeUserId" | "responsibleUserId">;
type Intent = Pick<typeof issueThreadInteractions.$inferSelect, "id" | "companyId" | "issueId" | "kind" | "status" | "payload" | "addresseeUserId"> & Partial<Pick<typeof issueThreadInteractions.$inferSelect, "sourceRunId">>;

const NON_AI_AUTH_BLOCK_CAUSES = new Set<string>([
  "workspace_validation_failed",
  "project_access_denied",
  "native_event_replay_conflict",
  "native_governed_wait_settlement_pending",
  "native_provider_side_effect_pending",
  "native_session_cleanup_quarantined",
  ...NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES,
]);

function isAiAuthRecoveryCause(cause: string, latestErrorCode: string | null | undefined): boolean {
  if (NON_AI_AUTH_BLOCK_CAUSES.has(cause)) return false;
  return cause === "configuration_incomplete"
    || cause === "stranded_assigned_issue"
    || Boolean(latestErrorCode && cause === latestErrorCode)
    || (EXECUTION_RECONCILIATION_CAUSES as readonly string[]).includes(cause);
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

export type AiBlockedTaskRecovery = {
  runId: string;
  action: IssueRecoveryAction | null;
  holdActionIds: string[];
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
    or(
      eq(heartbeatRuns.nativeIssueId, task.id),
      eq(heartbeatRuns.issueId, task.id),
      sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${task.id}`,
    ),
  )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (
    latest?.id !== sourceRunId
    || latest.status !== "failed"
    || latest.agentId !== issue.assigneeAgentId
    || !isAiAuthenticationRepairable(latest)
    || hasRequiredWorkspaceRecovery(latest.resultJson)
  ) {
    return null;
  }
  // Restricted chat keeps its original retry authorization and delivery path.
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

  const activeRecovery = await issueRecoveryActionService(db).getActiveForIssue(task.companyId, task.id);
  const effectiveHolds = await db.select({
    id: issueRecoveryActions.id,
    cause: issueRecoveryActions.cause,
    evidence: issueRecoveryActions.evidence,
  }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, task.companyId),
    eq(issueRecoveryActions.sourceIssueId, task.id),
    effectiveReconciliationHoldPredicate(),
  ));

  const actionMatchesLatestAiFailure = (candidate: { cause: string; evidence: Record<string, unknown> }) => {
    const candidateRunId = candidate.evidence.latestRunId ?? candidate.evidence.runId ?? candidate.evidence.sourceRunId;
    if (candidateRunId !== latest.id) return false;
    if (!isAiAuthRecoveryCause(candidate.cause, latest.errorCode)) return false;
    if (hasWorkspaceRecoveryObligation(candidate.evidence)) return false;
    const failureBlock = candidate.evidence.nativeFailureBlock;
    if (failureBlock && typeof failureBlock === "object" && !Array.isArray(failureBlock)) {
      const blockRecord = failureBlock as { runId?: unknown; statusVersion?: unknown };
      if (blockRecord.runId && blockRecord.runId !== latest.id) return false;
      if (typeof blockRecord.statusVersion === "number" && blockRecord.statusVersion !== Number(issue.statusVersion)) {
        return false;
      }
    }
    return true;
  };

  if (activeRecovery && !actionMatchesLatestAiFailure(activeRecovery)) return null;
  if (effectiveHolds.some((hold) => !actionMatchesLatestAiFailure(hold))) return null;
  if (!activeRecovery && effectiveHolds.length === 0) {
    if (!isAiAuthenticationBlocked(latest) || issue.lastStatusDecisionId !== null) return null;
  }

  return {
    runId: latest.id,
    action: activeRecovery,
    holdActionIds: effectiveHolds.map((hold) => hold.id),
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
  policyRunId?: string | null): Promise<"interaction" | "approval" | null> {
  const interactions = await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, task.companyId), eq(issueThreadInteractions.issueId, task.id),
    or(eq(issueThreadInteractions.status, "pending"), and(eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "expired"))),
  ));
  for (const interaction of interactions) {
    const retired = interaction.status === "expired" && interaction.result?.outcome === "expired"
      && "connectionId" in interaction.result && typeof interaction.result.connectionId === "string";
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
