import { createHash } from "node:crypto";
import {
  assets,
  chatActions,
  chatConversations,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  companyMemberships,
  heartbeatRuns,
  issueAttachments,
  issues,
  runIdentityContexts,
  toolCatalogEntries,
  toolConnections,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, gt, gte, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { MAX_ATTACHMENT_BYTES } from "../../attachment-types.js";
import { getStorageService } from "../../storage/index.js";
import { normalizeMicrosoftTeamsCredentialIds } from "../chat-teams-credentials.js";
import {
  buildTeamsUploadedFileCard,
  exchangeTeamsFileUpload,
  sealTeamsFileUpload,
  type TeamsFileConsentBinding,
  type TeamsFileUploadCapability,
} from "../chat-teams-file-consent.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { guardedRemoteHttpFetch } from "../remote-http-fetch.js";
import { instanceSettingsService } from "../instance-settings.js";
import { boundRunIssueId, boundRunIssueIdSql } from "../run-task-binding.js";
import { secretService } from "../secrets.js";
import { toolAccessPolicyService } from "../tool-access-policy.js";
import { toolRequestIdentityHash } from "../tool-content-guards.js";
import { teamsPublicationAllowed } from "./microsoft-teams-access.js";
import { isMicrosoftTeamsBotEnabled } from "./microsoft-teams-authority.js";
import {
  createMicrosoftTeamsClient,
  teamsObject,
} from "./microsoft-teams-client.js";
import {
  computeLegacyMicrosoftTeamsAuthorityRevisionHash,
  computeMicrosoftTeamsAuthorityRevisionHash,
  microsoftTeamsAuthorizationRevision,
} from "./microsoft-teams-revision.js";
import {
  buildToolUploadPrivateContext,
  teamsUploadActionStatusForPhase,
  TOOL_UPLOAD_ATTEMPT_LEASE_MS,
  type ToolUploadConsentAuthoritySnapshot,
} from "./microsoft-teams-tool-file-consent.js";

class UploadAuthorizationRevokedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Teams upload authorization revoked (${reason})`);
    this.reason = reason;
  }
}

class UploadAttemptOwnershipLostError extends Error {
  constructor() {
    super("Teams upload attempt lease is no longer owned by this worker");
  }
}

async function resolveEndpointClientCredentials(
  db: Db,
  companyId: string,
  connection: typeof toolConnections.$inferSelect,
) {
  const secrets = secretService(db);
  const fields = ["clientId", "tenantId", "clientSecret"] as const;
  const pairs = await Promise.all(
    fields.map(async (field) => {
      const ref = connection.credentialSecretRefs.find((entry) => entry.configPath === `credentials.${field}`);
      if (!ref) throw new Error(`Missing Microsoft Teams credential (${field})`);
      const val = await secrets.resolveSecretValue(companyId, ref.secretId, ref.versionSelector ?? "latest", {
        consumerType: "tool_connection",
        consumerId: connection.id,
        configPath: ref.configPath,
        actorType: "system",
        actorId: null,
      });
      return [field, val] as const;
    }),
  );
  return normalizeMicrosoftTeamsCredentialIds(Object.fromEntries(pairs));
}

async function loadVerifiedAttachmentBytes(
  companyId: string,
  objectKey: string,
  expectedSha256: string,
  expectedByteSize: number,
): Promise<Buffer> {
  const maxBytes = Math.min(MAX_ATTACHMENT_BYTES, 20 * 1024 * 1024);
  if (expectedByteSize <= 0 || expectedByteSize > maxBytes) {
    throw new Error("Teams upload attachment exceeds size bounds");
  }
  const stored = await getStorageService().getObject(companyId, objectKey);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stored.stream) {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) throw new Error("Teams upload attachment exceeded limit during read");
      chunks.push(buf);
    }
  } finally {
    stored.stream.destroy();
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length !== expectedByteSize || createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
    throw new Error("Teams upload attachment digest mismatch");
  }
  return bytes;
}

async function hasUploadToolPermissionInTx(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  companyId: string,
  endpointId: string,
  connection: typeof toolConnections.$inferSelect,
  agentId: string,
  scopeContext: {
    runId: string | null;
    issueId: string;
    projectId: string | null;
    arguments: Record<string, unknown>;
    invocationId: string | null;
  },
): Promise<boolean> {
  const [catalog] = await tx
    .select({
      id: toolCatalogEntries.id,
      applicationId: toolCatalogEntries.applicationId,
    })
    .from(toolCatalogEntries)
    .where(
      and(
        eq(toolCatalogEntries.companyId, companyId),
        eq(toolCatalogEntries.connectionId, connection.id),
        eq(toolCatalogEntries.toolName, "teams_upload_file"),
        eq(toolCatalogEntries.status, "active"),
        isNull(toolCatalogEntries.quarantinedAt),
      ),
    )
    .limit(1);
  if (!catalog) return false;

  const [invocation] = scopeContext.invocationId
    ? await tx
        .select({
          approvalState: toolInvocations.approvalState,
          argumentsHash: toolInvocations.argumentsHash,
          toolName: toolInvocations.toolName,
          gatewayId: toolInvocations.gatewayId,
          gatewayPublicId: toolInvocations.gatewayPublicId,
          gatewayTokenId: toolInvocations.gatewayTokenId,
          clientSubjectType: toolInvocations.clientSubjectType,
          clientSubjectId: toolInvocations.clientSubjectId,
          clientName: toolInvocations.clientName,
        })
        .from(toolInvocations)
        .where(and(
          eq(toolInvocations.companyId, companyId),
          eq(toolInvocations.id, scopeContext.invocationId),
          eq(toolInvocations.agentId, agentId),
          eq(toolInvocations.issueId, scopeContext.issueId),
          eq(toolInvocations.connectionId, connection.id),
          eq(toolInvocations.catalogEntryId, catalog.id),
          ...(scopeContext.runId ? [eq(toolInvocations.runId, scopeContext.runId)] : []),
        ))
        .limit(1)
    : [];
  if (scopeContext.invocationId && !invocation) return false;
  if (invocation?.argumentsHash && invocation.argumentsHash !== toolRequestIdentityHash(scopeContext.arguments)) {
    return false;
  }

  const decision = await toolAccessPolicyService(tx as unknown as Db).decide({
    companyId,
    actor: { actorType: "agent", actorId: agentId, agentId },
    runContext: {
      ...(scopeContext.runId ? { heartbeatRunId: scopeContext.runId } : {}),
      issueId: scopeContext.issueId,
      ...(scopeContext.projectId ? { projectId: scopeContext.projectId } : {}),
      originatingAgentId: agentId,
      ...(invocation?.gatewayId ? { gatewayId: invocation.gatewayId } : {}),
      ...(invocation?.gatewayPublicId ? { gatewayPublicId: invocation.gatewayPublicId } : {}),
      ...(invocation?.gatewayTokenId ? { gatewayTokenId: invocation.gatewayTokenId } : {}),
      ...(invocation?.clientSubjectType ? { clientSubjectType: invocation.clientSubjectType } : {}),
      ...(invocation?.clientSubjectId ? { clientSubjectId: invocation.clientSubjectId } : {}),
      ...(invocation?.clientName ? { clientName: invocation.clientName } : {}),
    },
    request: {
      toolName: invocation?.toolName ?? `teams-bot.${endpointId}:teams_upload_file`,
      upstreamToolName: "teams_upload_file",
      providerType: "paperclip_microsoft_teams_chat",
      applicationId: catalog.applicationId ?? connection.applicationId,
      applicationKey: "microsoft-teams-chat",
      connectionId: connection.id,
      catalogEntryId: catalog.id,
      riskLevel: "write",
      arguments: scopeContext.arguments,
      sideEffecting: true,
    },
    consumeRateLimit: false,
  });
  if (decision.decision === "allow") return true;
  return decision.decision === "require_approval" && invocation?.approvalState === "approved";
}

export interface ToolUploadVerificationScope {
  companyId: string;
  endpointId: string;
  tenantId: string;
  botAppId: string;
  aadObjectId: string;
  agentId: string | null;
  runId?: string | null;
  identityContextId?: string | null;
  conversationId: string | null;
}

export async function verifyCurrentToolUploadAuthorityInTx(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  scope: ToolUploadVerificationScope,
  snapshot: ToolUploadConsentAuthoritySnapshot,
  payload: Record<string, unknown> = {},
) {
  const boundAgentId = scope.agentId ?? snapshot.agentId ?? null;
  const boundRunId = scope.runId ?? snapshot.runId ?? null;
  if (!boundAgentId) return null;

  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`chat-identity:${scope.companyId}:${snapshot.principalId}`}, 0))`,
  );
  const [endpoint] = await tx
    .select()
    .from(chatEndpoints)
    .where(
      and(
        eq(chatEndpoints.companyId, scope.companyId),
        eq(chatEndpoints.id, scope.endpointId),
      ),
    )
    .for("share");
  if (
    !endpoint ||
    endpoint.provider !== "microsoft-teams" ||
    endpoint.status !== "active" ||
    endpoint.assignedAgentId !== boundAgentId ||
    !endpoint.allowDirectMessages ||
    endpoint.providerAccountId?.toLowerCase() !== scope.tenantId ||
    endpoint.botExternalId?.toLowerCase() !== scope.botAppId
  ) {
    return null;
  }

  const [connection] = await tx
    .select()
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, scope.companyId),
        eq(toolConnections.id, endpoint.connectionId),
      ),
    )
    .for("share");
  if (!connection?.enabled || connection.status !== "active") {
    return null;
  }

  const [issue] = await tx
    .select({
      id: issues.id,
      workMode: issues.workMode,
      projectId: issues.projectId,
      assigneeAgentId: issues.assigneeAgentId,
      responsibleUserId: issues.responsibleUserId,
      conversationUserId: issues.conversationUserId,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, scope.companyId),
        eq(issues.id, snapshot.issueId),
      ),
    )
    .for("share");
  if (
    !issue ||
    issue.workMode !== "standard" ||
    issue.assigneeAgentId !== boundAgentId ||
    (issue.responsibleUserId !== null &&
      issue.responsibleUserId !== snapshot.responsibleUserId) ||
    (issue.conversationUserId !== null &&
      issue.conversationUserId !== snapshot.responsibleUserId)
  ) {
    return null;
  }

  let conversationSessionGeneration: number | null = null;
  if (scope.conversationId) {
    const [conv] = await tx
      .select({
        id: chatConversations.id,
        state: chatConversations.state,
        sessionGeneration: chatConversations.sessionGeneration,
      })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, scope.companyId),
          eq(chatConversations.endpointId, endpoint.id),
          eq(chatConversations.id, scope.conversationId),
          eq(chatConversations.issueId, snapshot.issueId),
        ),
      );
    if (!conv || conv.state === "closed" || conv.state === "superseded") {
      return null;
    }
    conversationSessionGeneration = conv.sessionGeneration;
  }

  const links = await tx
    .select({ principal: chatExternalPrincipals })
    .from(chatIdentityLinks)
    .innerJoin(
      chatExternalPrincipals,
      and(
        eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
        eq(chatExternalPrincipals.companyId, scope.companyId),
      ),
    )
    .where(
      and(
        eq(chatIdentityLinks.companyId, scope.companyId),
        eq(chatIdentityLinks.endpointId, endpoint.id),
        eq(chatIdentityLinks.principalId, snapshot.principalId),
        eq(chatIdentityLinks.paperclipUserId, snapshot.responsibleUserId),
        eq(chatIdentityLinks.status, "linked"),
        eq(chatExternalPrincipals.provider, "microsoft-teams"),
        eq(chatExternalPrincipals.isBot, false),
      ),
    )
    .for("share", { of: chatIdentityLinks });
  if (
    links.length !== 1 ||
    links[0]!.principal.providerAccountId.toLowerCase() !== scope.tenantId ||
    links[0]!.principal.externalId.toLowerCase() !== scope.aadObjectId
  ) {
    return null;
  }

  const [member] = await tx
    .select({ id: companyMemberships.id })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, scope.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, snapshot.responsibleUserId),
        eq(companyMemberships.status, "active"),
        ne(companyMemberships.membershipRole, "viewer"),
      ),
    )
    .for("share");
  if (!member) return null;

  if (boundRunId) {
    const [originRun] = await tx
      .select({
        id: heartbeatRuns.id,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        issueId: heartbeatRuns.issueId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        responsibleUserId: heartbeatRuns.responsibleUserId,
        activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, scope.companyId),
          eq(heartbeatRuns.id, boundRunId),
          eq(heartbeatRuns.agentId, boundAgentId),
        ),
      );
    if (
      !originRun ||
      boundRunIssueId(originRun) !== snapshot.issueId ||
      originRun.responsibleUserId !== snapshot.responsibleUserId
    ) {
      return null;
    }

    const expectedContextId =
      scope.identityContextId ?? snapshot.identityContextId ?? null;
    if (
      expectedContextId &&
      originRun.activeIdentityContextId !== expectedContextId
    ) {
      return null;
    }
    const activeContextId =
      expectedContextId ?? originRun.activeIdentityContextId ?? null;
    if (activeContextId) {
      const [ctx] = await tx
        .select({
          id: runIdentityContexts.id,
          revision: runIdentityContexts.revision,
          responsibleUserId: runIdentityContexts.responsibleUserId,
        })
        .from(runIdentityContexts)
        .where(
          and(
            eq(runIdentityContexts.companyId, scope.companyId),
            eq(runIdentityContexts.id, activeContextId),
            eq(runIdentityContexts.runId, originRun.id),
            eq(runIdentityContexts.status, "accepted"),
          ),
        );
      if (!ctx || ctx.responsibleUserId !== snapshot.responsibleUserId) {
        return null;
      }
      // Earlier requesters remain marked accepted in runIdentityContexts history;
      // only reject if a NEWER revision after the saved upload identity took over.
      const [supersededAfterSnapshot] = await tx
        .select({ id: runIdentityContexts.id })
        .from(runIdentityContexts)
        .where(
          and(
            eq(runIdentityContexts.companyId, scope.companyId),
            eq(runIdentityContexts.runId, originRun.id),
            eq(runIdentityContexts.status, "accepted"),
            gt(runIdentityContexts.revision, ctx.revision),
            ne(runIdentityContexts.responsibleUserId, snapshot.responsibleUserId),
          ),
        )
        .limit(1);
      if (supersededAfterSnapshot) return null;
    } else {
      const [latestCtx] = await tx
        .select({ responsibleUserId: runIdentityContexts.responsibleUserId })
        .from(runIdentityContexts)
        .where(and(eq(runIdentityContexts.companyId, scope.companyId), eq(runIdentityContexts.runId, originRun.id), eq(runIdentityContexts.status, "accepted")))
        .orderBy(desc(runIdentityContexts.revision))
        .limit(1);
      if (latestCtx && latestCtx.responsibleUserId !== snapshot.responsibleUserId) return null;
    }

    const newerCommon = sql`${heartbeatRuns.createdAt} >= ${originRun.createdAt.toISOString()}::timestamptz
      and ${heartbeatRuns.id} <> ${originRun.id}::uuid
      and ${heartbeatRuns.responsibleUserId} is not null
      and ${heartbeatRuns.responsibleUserId} <> ${snapshot.responsibleUserId}`;
    const boundIssueExpr = boundRunIssueIdSql();
    const newerRunCheck = await tx.execute<{ id: string }>(sql`
      select id from (
        (select ${heartbeatRuns.id} as id from ${heartbeatRuns}
         where ${heartbeatRuns.companyId} = ${scope.companyId}::uuid and ${heartbeatRuns.nativeIssueId} is not null
           and ${heartbeatRuns.nativeIssueId} = ${snapshot.issueId}::uuid and ${newerCommon}
         order by ${heartbeatRuns.createdAt} desc limit 1)
        union all
        (select ${heartbeatRuns.id} as id from ${heartbeatRuns}
         where ${heartbeatRuns.companyId} = ${scope.companyId}::uuid and ${heartbeatRuns.nativeIssueId} is null
           and ${heartbeatRuns.issueId} = ${snapshot.issueId}::uuid and ${newerCommon}
         order by ${heartbeatRuns.createdAt} desc limit 1)
        union all
        (select ${heartbeatRuns.id} as id from ${heartbeatRuns}
         where ${heartbeatRuns.companyId} = ${scope.companyId}::uuid
           and ${boundIssueExpr} is not null and ${boundIssueExpr} = ${snapshot.issueId}
           and ${heartbeatRuns.nativeIssueId} is null and ${heartbeatRuns.issueId} is null and ${newerCommon}
         order by ${heartbeatRuns.updatedAt} desc limit 1)
      ) as newer_other_user_runs limit 1
    `);
    const newerRows = Array.isArray(newerRunCheck)
      ? newerRunCheck
      : (newerRunCheck as { rows?: Array<{ id: string }> }).rows ?? [];
    if (newerRows.length > 0) return null;
  }

  const [attachmentRow] = await tx
    .select({ asset: assets })
    .from(issueAttachments)
    .innerJoin(assets, and(eq(assets.id, issueAttachments.assetId), eq(assets.companyId, scope.companyId)))
    .where(and(
      eq(issueAttachments.id, snapshot.attachmentId),
      eq(issueAttachments.companyId, scope.companyId),
      eq(issueAttachments.issueId, snapshot.issueId),
    ));
  if (!attachmentRow || attachmentRow.asset.sha256 !== snapshot.sha256 || attachmentRow.asset.byteSize !== snapshot.byteSize) {
    return null;
  }

  if (!(await teamsPublicationAllowed(tx, scope.companyId, endpoint.id, snapshot.issueId, snapshot.conversationId, scope.aadObjectId))) {
    return null;
  }

  const effectiveAgentId = boundAgentId;
  const effectiveArguments =
    payload.requestedArgs && typeof payload.requestedArgs === "object" && !Array.isArray(payload.requestedArgs)
      ? (payload.requestedArgs as Record<string, unknown>)
      : teamsObject(payload.args);
  const invocationId = typeof payload.invocationId === "string" && payload.invocationId.length > 0 ? payload.invocationId : null;
  const policyAllowed = await hasUploadToolPermissionInTx(
    tx, scope.companyId, endpoint.id, connection, effectiveAgentId,
    { runId: boundRunId, issueId: snapshot.issueId, projectId: issue.projectId ?? null, arguments: effectiveArguments, invocationId },
  );
  if (!policyAllowed) return null;

  return {
    endpoint,
    connection,
    issue,
    effectiveAgentId,
    conversationSessionGeneration,
    asset: attachmentRow.asset,
  };
}

/**
 * Recompute and verify the exact governed authorization revision saved on the
 * upload action without requiring the originating heartbeat_run to remain
 * running (users routinely click Allow in Teams after the agent finishes its turn).
 */
export async function verifyLiveGovernedUploadRevision(
  db: Db,
  payload: Record<string, unknown>,
  scope: ToolUploadVerificationScope,
  snapshot: ToolUploadConsentAuthoritySnapshot,
  verified: NonNullable<
    Awaited<ReturnType<typeof verifyCurrentToolUploadAuthorityInTx>>
  >,
): Promise<boolean> {
  const savedRevision =
    typeof payload.revision === "string" && payload.revision.length > 0
      ? payload.revision
      : null;
  if (!savedRevision) return false;
  try {
    const [experimental, creds, revisionDigest] = await Promise.all([
      instanceSettingsService(db).getExperimental(),
      resolveEndpointClientCredentials(db, scope.companyId, verified.connection),
      microsoftTeamsAuthorizationRevision(
        db,
        scope.companyId,
        verified.endpoint.id,
        verified.connection.id,
        verified.effectiveAgentId,
        snapshot.responsibleUserId,
        {
          issueId: snapshot.issueId,
          projectId: verified.issue.projectId ?? null,
        },
      ),
    ]);
    if (!isMicrosoftTeamsBotEnabled(experimental)) return false;
    if (
      creds.tenantId !== scope.tenantId ||
      creds.clientId !== scope.botAppId
    ) {
      return false;
    }
    const computedRevision = computeMicrosoftTeamsAuthorityRevisionHash({
      endpointStatus: verified.endpoint.status,
      endpointAssignedAgentId: verified.endpoint.assignedAgentId ?? null,
      issueAssigneeAgentId: verified.issue.assigneeAgentId ?? null,
      allowDirectMessages: verified.endpoint.allowDirectMessages,
      allowGroupChats: verified.endpoint.allowGroupChats,
      conversationSessionGeneration: verified.conversationSessionGeneration,
      userId: snapshot.responsibleUserId,
      teamsUserId: scope.aadObjectId,
      tenantId: scope.tenantId,
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      revisionDigest,
    });
    if (computedRevision === savedRevision) return true;
    const legacyRevision = computeLegacyMicrosoftTeamsAuthorityRevisionHash({
      endpointStatus: verified.endpoint.status,
      allowDirectMessages: verified.endpoint.allowDirectMessages,
      allowGroupChats: verified.endpoint.allowGroupChats,
      conversationSessionGeneration: verified.conversationSessionGeneration,
      userId: snapshot.responsibleUserId,
      teamsUserId: scope.aadObjectId,
      tenantId: scope.tenantId,
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      revisionDigest,
    });
    return legacyRevision === savedRevision;
  } catch {
    return false;
  }
}

export async function executeClaimedToolUploadStages(input: {
  db: Db;
  actionId: string;
  attemptId: string;
  stage: "upload" | "file_info";
  scope: ToolUploadVerificationScope;
  payload: Record<string, unknown>;
  snapshot: ToolUploadConsentAuthoritySnapshot;
  binding: TeamsFileConsentBinding;
  upload: TeamsFileUploadCapability;
  connection: typeof toolConnections.$inferSelect;
  objectKey: string;
  options: {
    uploadRequest?: Parameters<typeof exchangeTeamsFileUpload>[0]["request"];
    fetchImpl?: typeof fetch;
    sendUploadedFileCard?: (
      threadId: string,
      card: ReturnType<typeof buildTeamsUploadedFileCard>,
    ) => Promise<{ id: string }>;
  };
}): Promise<"recorded" | "denied"> {
  const { db, actionId, attemptId, scope, payload, snapshot, binding, upload, connection, objectKey, options } = input;

  let authorizationRevokedReason: string | null = null;
  let attemptOwnershipLost = false;

  const verifyLiveOrThrow = async (
    expectedPhase: "uploading" | "file_info_sending",
  ) => {
    const checkResult = await db.transaction(
      async (tx): Promise<"ok" | "revoked" | "ownership_lost"> => {
        const txAuthorized = await verifyCurrentToolUploadAuthorityInTx(
          tx,
          scope,
          snapshot,
          payload,
        );
        if (!txAuthorized) return "revoked";
        const revOk = await verifyLiveGovernedUploadRevision(
          tx as unknown as Db,
          payload,
          scope,
          snapshot,
          txAuthorized,
        );
        if (!revOk) return "revoked";

        const [currentAction] = await tx
          .select({ result: chatActions.result })
          .from(chatActions)
          .where(eq(chatActions.id, actionId))
          .for("update");
        if (!currentAction) return "ownership_lost";
        const curRes = teamsObject(currentAction.result);
        const leaseExpiresMs =
          typeof curRes.consentAttemptExpiresAt === "string"
            ? Date.parse(curRes.consentAttemptExpiresAt)
            : Number.NaN;
        if (
          curRes.consentAttemptId !== attemptId ||
          curRes.consentPhase !== expectedPhase ||
          !Number.isFinite(leaseExpiresMs) ||
          leaseExpiresMs <= Date.now()
        ) {
          return "ownership_lost";
        }
        return "ok";
      },
    );
    if (checkResult === "ownership_lost") {
      attemptOwnershipLost = true;
      throw new UploadAttemptOwnershipLostError();
    }
    if (checkResult !== "ok") {
      authorizationRevokedReason = "authorization_changed";
      throw new UploadAuthorizationRevokedError("authorization_changed");
    }
  };

  const settleActionState = async (
    nextPhase: string,
    patch: Record<string, unknown>,
    opts?: { resealAttemptedUpload?: boolean },
  ): Promise<boolean> => {
    const nextStatus = teamsUploadActionStatusForPhase(nextPhase);
    return db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      const [current] = await tx
        .select()
        .from(chatActions)
        .where(eq(chatActions.id, actionId))
        .for("update");
      if (!current) return false;
      const curRes = teamsObject(current.result);
      if (curRes.consentAttemptId !== attemptId) {
        return false;
      }
      const resealedPatch = opts?.resealAttemptedUpload
        ? {
            sealedUploadCapability: await sealTeamsFileUpload(
              buildToolUploadPrivateContext(
                scope.companyId,
                scope.endpointId,
                actionId,
                typeof curRes.consentAuthorityDigest === "string"
                  ? curRes.consentAuthorityDigest
                  : "",
              ),
              binding,
              upload,
            ),
          }
        : {};
      await tx
        .update(chatActions)
        .set({
          status: nextStatus,
          result: {
            ...curRes,
            ...patch,
            ...resealedPatch,
            consentPhase: nextPhase,
            consentAttemptId: null,
            consentAttemptExpiresAt: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, actionId));
      return true;
    });
  };

  if (input.stage === "upload") {
    let uploadProviderAttempted = false;
    authorizationRevokedReason = null;
    attemptOwnershipLost = false;
    let uploadOutcome: Awaited<ReturnType<typeof exchangeTeamsFileUpload>>;
    try {
      const bytes = await loadVerifiedAttachmentBytes(
        scope.companyId,
        objectKey,
        binding.sha256,
        binding.byteSize,
      );
      uploadOutcome = await exchangeTeamsFileUpload({
        upload,
        binding,
        operation: "put",
        bytes,
        authorize: () => verifyLiveOrThrow("uploading"),
        request: (...reqArgs) => {
          uploadProviderAttempted = true;
          return (options.uploadRequest ?? guardedRemoteHttpFetch)(...reqArgs);
        },
      });
    } catch (error) {
      if (
        (error instanceof UploadAttemptOwnershipLostError ||
          attemptOwnershipLost) &&
        !uploadProviderAttempted
      ) {
        return "denied";
      }
      if (
        (error instanceof UploadAuthorizationRevokedError ||
          authorizationRevokedReason !== null) &&
        !uploadProviderAttempted
      ) {
        await settleActionState("cancelled", {
          code: "teams_authorization_changed",
          consentReason: authorizationRevokedReason ?? "authorization_changed",
        });
        return "denied";
      }
      if (!uploadProviderAttempted) {
        await settleActionState("upload_pending", {
          consentReason: "provider_not_attempted",
        });
        throw error;
      }
      await settleActionState(
        "upload_unknown",
        {
          code: "teams_delivery_uncertain",
          consentReason: "upload_outcome_unknown",
        },
        { resealAttemptedUpload: true },
      );
      throw error;
    }

    if (uploadOutcome.kind !== "uploaded") {
      if (!uploadProviderAttempted && attemptOwnershipLost) {
        return "denied";
      }
      if (!uploadProviderAttempted && authorizationRevokedReason !== null) {
        await settleActionState("cancelled", {
          code: "teams_authorization_changed",
          consentReason: authorizationRevokedReason,
        });
        return "denied";
      }
      if (
        !uploadProviderAttempted &&
        uploadOutcome.kind === "uncertain" &&
        uploadOutcome.reason === "session_unavailable"
      ) {
        await settleActionState("expired", {
          code: "unused_consent_expired",
          consentReason: "expired",
        });
        return "denied";
      }
      if (!uploadProviderAttempted) {
        await settleActionState("upload_pending", {
          consentReason: "provider_not_attempted",
        });
        throw new Error("Teams OneDrive upload did not start");
      }
      await settleActionState(
        "upload_unknown",
        {
          code: "teams_delivery_uncertain",
          consentReason:
            uploadOutcome.kind === "uncertain"
              ? uploadOutcome.reason
              : "incomplete_upload",
        },
        { resealAttemptedUpload: true },
      );
      throw new Error("Teams OneDrive upload outcome is uncertain");
    }

    const claimedForFileInfo = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(chatActions)
        .where(eq(chatActions.id, actionId))
        .for("update");
      if (!current) return false;
      const curRes = teamsObject(current.result);
      if (curRes.consentAttemptId !== attemptId) {
        return false;
      }
      const authorityDigest =
        typeof curRes.consentAuthorityDigest === "string"
          ? curRes.consentAuthorityDigest
          : "";
      const privateCtx = buildToolUploadPrivateContext(
        scope.companyId,
        scope.endpointId,
        actionId,
        authorityDigest,
      );
      const confirmedSealedUpload = await sealTeamsFileUpload(
        privateCtx,
        binding,
        upload,
      );
      await tx
        .update(chatActions)
        .set({
          result: {
            ...curRes,
            consentPhase: "file_info_sending",
            uploadConfirmed: true,
            sealedUploadCapability: confirmedSealedUpload,
            consentAttemptId: attemptId,
            consentAttemptExpiresAt: new Date(
              Date.now() + TOOL_UPLOAD_ATTEMPT_LEASE_MS,
            ).toISOString(),
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, actionId));
      return true;
    });
    if (!claimedForFileInfo) {
      return "denied";
    }
  }

  let fileInfoProviderAttempted = false;
  let fileInfoMessageId: string | null = null;
  authorizationRevokedReason = null;
  attemptOwnershipLost = false;
  const fileInfoCard = buildTeamsUploadedFileCard(upload, { kind: "uploaded" });
  const personalThreadId = `teams:${Buffer.from(binding.conversationId, "utf8").toString("base64url")}:personal`;

  try {
    await verifyLiveOrThrow("file_info_sending");
    if (options.sendUploadedFileCard) {
      fileInfoProviderAttempted = true;
      const sent = await options.sendUploadedFileCard(
        personalThreadId,
        fileInfoCard,
      );
      fileInfoMessageId = sent.id;
    } else {
      const creds = await resolveEndpointClientCredentials(
        db,
        scope.companyId,
        connection,
      );
      const client = createMicrosoftTeamsClient(
        db,
        {
          companyId: scope.companyId,
          endpointId: scope.endpointId,
          tenantId: creds.tenantId,
          clientId: creds.clientId,
          clientSecret: creds.clientSecret,
        },
        options.fetchImpl ?? fetch,
      );
      fileInfoProviderAttempted = true;
      const sent = await client.postActivity({
        conversationId: binding.conversationId,
        activity: { attachments: [fileInfoCard] },
      });
      fileInfoMessageId = typeof sent.id === "string" ? sent.id.trim() : "";
    }
    if (!fileInfoMessageId || !fileInfoMessageId.trim()) {
      throw new Error(
        "Microsoft Teams did not return a message ID for the uploaded file card",
      );
    }
    fileInfoMessageId = fileInfoMessageId.trim();
  } catch (error) {
    if (
      (error instanceof UploadAttemptOwnershipLostError ||
        attemptOwnershipLost) &&
      !fileInfoProviderAttempted
    ) {
      return "denied";
    }
    if (
      (error instanceof UploadAuthorizationRevokedError ||
        authorizationRevokedReason !== null) &&
      !fileInfoProviderAttempted
    ) {
      await settleActionState("cancelled", {
        code: "teams_authorization_changed",
        consentReason: "cancelled_after_upload",
      });
      return "denied";
    }
    if (!fileInfoProviderAttempted) {
      await settleActionState("file_info_pending", {
        consentReason: "provider_not_attempted",
      });
      throw error;
    }
    await settleActionState("file_info_unknown", {
      code: "teams_delivery_uncertain",
      consentReason: "file_info_post_unknown",
    });
    throw error;
  }

  const settled = await settleActionState("delivered", {
    fileInfoMessageId,
    consentReason: null,
  });
  return settled ? "recorded" : "denied";
}
