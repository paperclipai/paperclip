import { notifyIssueReviewState } from "./issue-review-state-notifications.js";
import { notifyChatConfirmationResolution } from "./chat-confirmation-notifications.js";
import { enqueueTerminalIssueInteractionChatPublications } from "./chat-interaction-publications.js";
import { connectionManagementService } from "./connection-management.js";
import { chatCredentialEntryGenerations } from "./chat-channels/credentials.js";
import { and, asc, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { agents, approvals, chatEndpoints, chatExternalPrincipals, chatIdentityLinks, toolConnections, companyMemberships, connectionIntentDeliveries, issueApprovals, issueThreadInteractions, issues, heartbeatRuns, type Db } from "@paperclipai/db";
import { aiConnectionBindingSchema, aiConnectionCatalogSlug, connectionIntentPayloadSchema, getAppStoreDefinition } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { chatCredentialRotationId, connectionIntentService } from "./connection-intents.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { logger } from "../middleware/logger.js";
import { createToolGatewayService } from "./tool-gateway.js";

type Task = Pick<typeof issues.$inferSelect, "id" | "companyId" | "projectId" | "status" | "assigneeAgentId" | "assigneeUserId">;
type Intent = Pick<typeof issueThreadInteractions.$inferSelect, "id" | "companyId" | "issueId" | "kind" | "status" | "payload" | "addresseeUserId"> & Partial<Pick<typeof issueThreadInteractions.$inferSelect, "sourceRunId">> & { createdAt?: Date | string | null };

/** Verify existing access only. This never installs tools, grants access, or adopts an identity. */
async function findAvailableToolConnection(db: Db, task: Task, intent: Intent, policyRunId?: string | null) {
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
  if (payload.purpose === "ai") return findRepairedAiConnection(db, task, intent, payload);
  // Additional permissions and inbox setup still need their governed
  // completion paths. Aggregator cards also name an upstream app.
  if (payload.purpose || payload.accessRequest || payload.upstreamService
    || payload.requestingAgentId !== task.assigneeAgentId || !intent.addresseeUserId) return null;
  if (intent.addresseeUserId !== "local-board") {
    const [membership] = await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, task.companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, intent.addresseeUserId),
    ));
    if (membership?.status !== "active" || !membership.membershipRole || membership.membershipRole === "viewer") return null;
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

/**
 * ORG-1406: an AI authentication card is satisfied once the agent's saved AI
 * binding selects a working account again, whether it was reconnected here,
 * in Settings → AI accounts, or the agent was switched to another account.
 * Only a change made after the card was raised counts, so an unchanged
 * binding can never loop a task through the same failure.
 */
async function findRepairedAiConnection(db: Db, task: Task, intent: Intent,
  payload: { requestingAgentId: string; serviceSlug: string; agentSetup?: true; accessRequest?: unknown }) {
  // Agent-setup repair and first-time adoption keep their governed paths.
  if (payload.agentSetup || payload.accessRequest || payload.requestingAgentId !== task.assigneeAgentId
    || !intent.addresseeUserId || !intent.createdAt) return null;
  if (intent.addresseeUserId !== "local-board") {
    const [membership] = await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, task.companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, intent.addresseeUserId),
    ));
    if (membership?.status !== "active" || !membership.membershipRole || membership.membershipRole === "viewer") return null;
  }
  return connectionIntentService(db).usableConnectionForAgent({ companyId: task.companyId,
    agentId: payload.requestingAgentId, responsibleUserId: intent.addresseeUserId, serviceSlug: payload.serviceSlug,
    purpose: "ai", sourceRunId: intent.sourceRunId ?? null, aiChangedAfter: intent.createdAt });
}

async function findCompletedSetupConnection(db: Db, task: Task, intent: Intent) {
  if (!intent.sourceRunId || !intent.addresseeUserId || !task.assigneeAgentId || task.assigneeUserId) return null;
  const [completed] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(heartbeatRuns).innerJoin(agents, and(
    eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId),
  )).where(and(eq(heartbeatRuns.id, intent.sourceRunId), eq(heartbeatRuns.companyId, task.companyId),
    eq(heartbeatRuns.agentId, task.assigneeAgentId), eq(heartbeatRuns.status, "succeeded"), isNotNull(heartbeatRuns.startedAt)));
  const binding = aiConnectionBindingSchema.safeParse(completed?.runtimeConfig.aiConnection).data;
  if (!binding) return null;
  return connectionIntentService(db).usableConnectionForAgent({
    companyId: task.companyId, agentId: task.assigneeAgentId, responsibleUserId: intent.addresseeUserId,
    serviceSlug: binding.provider, purpose: "ai",
  });
}

export async function findSatisfiedToolConnection(db: Db, task: Task, intent: Intent, policyRunId?: string | null) {
  if (!["in_progress", "in_review"].includes(task.status)) return null;
  return findAvailableToolConnection(db, task, intent, policyRunId);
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
    if (interaction.addresseeUserId !== responsibleUserId) return "interaction";
    const connection = await findAvailableToolConnection(db, task, { ...interaction, status: "pending" }, policyRunId);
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
    async sweepPending(scope?: { companyId: string; userId: string; interactionId?: string }) {
      const candidates = await db.select({ id: issueThreadInteractions.id, issueId: issues.id, companyId: issues.companyId })
        .from(issueThreadInteractions).innerJoin(issues, and(
          eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId),
        )).where(and(eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "pending"),
          notInArray(issues.status, ["done", "cancelled"]), isNull(issues.assigneeUserId),
          ...(scope ? [
            eq(issueThreadInteractions.companyId, scope.companyId),
            eq(issueThreadInteractions.addresseeUserId, scope.userId),
            sql`${issueThreadInteractions.payload}->>'purpose' = 'ai'`,
            ...(scope.interactionId ? [eq(issueThreadInteractions.id, scope.interactionId)] : []),
          ] : afterId ? [gt(issueThreadInteractions.id, afterId)] : [])))
        .orderBy(asc(issueThreadInteractions.id)).limit(50);
      // Rotate past unavailable cards so they cannot starve a later ready one.
      if (!scope) afterId = candidates.length === 50 ? candidates[49]!.id : null;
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
            if (!task || !intent || intent.status !== "pending" || ["done", "cancelled"].includes(task.status)) return false;
            if (scope && intent.addresseeUserId !== scope.userId) return false;
            const payload = connectionIntentPayloadSchema.safeParse(intent.payload).data;
            if (intent.addresseeUserId && intent.addresseeUserId !== "local-board") {
              const [membership] = await tx.select({ status: companyMemberships.status, role: companyMemberships.membershipRole }).from(companyMemberships).where(and(
                eq(companyMemberships.companyId, candidate.companyId), eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, intent.addresseeUserId),
              )).for("share");
              if (payload?.purpose === "ai" && (membership?.status !== "active" || !membership.role || membership.role === "viewer")) return false;
            }
            if (payload?.purpose === "ai" && !payload.agentSetup && !payload.accessRequest &&
                !task.assigneeUserId && payload.requestingAgentId === task.assigneeAgentId) {
              const [current] = await tx.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(and(
                eq(agents.id, payload.requestingAgentId), eq(agents.companyId, task.companyId),
              ));
              const binding = aiConnectionBindingSchema.safeParse(current?.runtimeConfig.aiConnection).data;
              const slug = binding && aiConnectionCatalogSlug(binding.provider);
              const app = slug && getAppStoreDefinition(slug);
              if (app && binding && payload.serviceSlug !== binding.provider && payload.serviceSlug !== slug) {
                // Keep the pending request attached to its original task and responsible user.
                const target = { ...payload, serviceSlug: app.slug, serviceName: app.name,
                  serviceLogoUrl: app.branding.logoUrl ?? null, serviceDarkLogoUrl: app.branding.darkLogoUrl ?? null,
                  phase: "requested" as const };
                await tx.update(issueThreadInteractions).set({ payload: target, title: `Connect ${app.name}`, updatedAt: new Date() })
                  .where(eq(issueThreadInteractions.id, intent.id));
                intent.payload = target;
                await notifyIssueReviewState(tx, candidate);
                await logActivity(txDb, { companyId: task.companyId, actorType: "system", actorId: "connection-reconciliation",
                  action: "issue.connection_intent_retargeted", entityType: "issue", entityId: task.id,
                  details: { interactionId: intent.id, previousService: payload.serviceSlug, service: app.slug },
                }, publications);
              }
            }
            const continues = ["in_progress", "in_review"].includes(task.status);
            const completedSetup = payload?.purpose === "ai" && payload.agentSetup && !payload.accessRequest
              && payload.requestingAgentId === task.assigneeAgentId
              ? await findCompletedSetupConnection(txDb, task, intent) : null;
            const connection = completedSetup ?? await findAvailableToolConnection(txDb, task, intent);
            if (!connection) return false;
            await notifyIssueReviewState(tx, candidate);
            const now = new Date();
            // Retire the obsolete request without inventing a human approval.
            await notifyChatConfirmationResolution(tx, intent);
            const [retired] = await tx.update(issueThreadInteractions).set({ status: "expired", resolvedAt: now, updatedAt: now,
              result: { version: 1, outcome: "expired",
                ...(completedSetup
                  ? { reason: "Agent setup is complete and the original task execution already succeeded." }
                  : { connectionId: connection.id, reason: "An already authorized connection is available to the requesting agent." }),
              },
            }).where(and(eq(issueThreadInteractions.id, intent.id), eq(issueThreadInteractions.status, "pending"))).returning();
            if (!retired) return false;
            const { issueThreadInteractionService } = await import("./issue-thread-interactions.js");
            const interaction = await issueThreadInteractionService(txDb).getById(retired.id);
            if (interaction) await enqueueTerminalIssueInteractionChatPublications(txDb, interaction);
            await tx.update(issues).set({ updatedAt: now }).where(and(eq(issues.id, task.id), eq(issues.companyId, task.companyId)));
            // A repaired AI card also reopens its blocked task through delivery.
            const repairsBlockedAi = task.status === "blocked" && (intent.payload as { purpose?: string } | null)?.purpose === "ai";
            if (!completedSetup && (continues || repairsBlockedAi)) {
              await tx.insert(connectionIntentDeliveries).values({ interactionId: intent.id, companyId: task.companyId }).onConflictDoNothing();
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection);
            }
            await logActivity(txDb, { companyId: task.companyId, actorType: "system", actorId: "connection-reconciliation",
              action: "issue.thread_interaction_resolved", entityType: "issue", entityId: task.id,
              details: { interactionId: intent.id, interactionKind: "connection_intent", status: "expired",
                connectionId: connection.id, resolutionSource: completedSetup ? "completed_agent_setup" : "existing_connection" },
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
