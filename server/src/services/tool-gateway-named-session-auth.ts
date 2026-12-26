import type { Db } from "@paperclipai/db";
import { connectionManagementService } from "./connection-management.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, toolMcpGateways, toolMcpGatewayTokens, toolProfiles } from "@paperclipai/db";
import { type VerifiedGatewaySessionRows } from "./tool-gateway-session-attribution.js";
import { runContextSnapshotString } from "./tool-access-policy.js";
import { ACTIVE_GATEWAY_RUN_STATUSES, uuidPattern, hashGatewayToken, namedGatewayTokenId, safeClientMetadata, GATEWAY_TOKEN_LAST_USED_REFRESH_INTERVAL_MS, type McpGatewayProtocolMethod, type ToolGatewaySession } from "./tool-gateway-helpers.js";
import type { createGatewaySessionAttribution } from "./tool-gateway-session-attribution.js";

type Ctx = {
  assertNamedGatewayProtocolLimit: (...args: any[]) => Promise<any>;
  captureSessionIdentity: (...args: any[]) => Promise<any>;
  db: Db;
  normalizeGatewayTokenActions: (...args: any[]) => any;
  recordNamedGatewayAuthFailure: (...args: any[]) => Promise<any>;
  resolveRunContext: (...args: any[]) => Promise<any>;
  sessionAttribution: ReturnType<typeof createGatewaySessionAttribution>;
} & Record<string, any>;

export function createToolGatewayNamedSessionAuth(ctx: Ctx) {
  const { assertNamedGatewayProtocolLimit, captureSessionIdentity, db, normalizeGatewayTokenActions, recordNamedGatewayAuthFailure, resolveRunContext, sessionAttribution } = ctx;
  async function namedGatewaySessionFromBearer(input: {
    gatewayId?: string | null;
    gatewayPublicId?: string | null;
    bearerToken: string;
    protocolMethod: McpGatewayProtocolMethod;
    callerHeaders?: Record<string, string | string[] | undefined>;
  }): Promise<ToolGatewaySession> {
    const clientMetadata = safeClientMetadata(input.callerHeaders);
    const bearerToken = input.bearerToken.trim();
    const tokenId = namedGatewayTokenId(bearerToken.trim());
    const tokenHash = hashGatewayToken(bearerToken.trim());
    const conditions = [eq(toolMcpGatewayTokens.tokenHash, tokenHash)];
    if (input.gatewayId)
      conditions.push(eq(toolMcpGatewayTokens.gatewayId, input.gatewayId));
    if (input.gatewayPublicId)
      conditions.push(
        eq(toolMcpGateways.gatewayPublicId, input.gatewayPublicId),
      );
    const [row] = await db
      .select({
        gateway: toolMcpGateways,
        token: toolMcpGatewayTokens,
        profileKey: toolProfiles.profileKey,
        profileStatus: toolProfiles.status,
        profileSource: sql<string | null>`${toolProfiles.metadata}->>'source'`,
        profileAgentId: sql<string | null>`${toolProfiles.metadata}->>'agentId'`,
        profileAssignmentDigest: sql<string | null>`${toolProfiles.metadata}->>'assignmentDigest'`,
      })
      .from(toolMcpGatewayTokens)
      .innerJoin(
        toolMcpGateways,
        eq(toolMcpGatewayTokens.gatewayId, toolMcpGateways.id),
      )
      .leftJoin(
        toolProfiles,
        and(
          eq(toolProfiles.id, toolMcpGateways.profileId),
          eq(toolProfiles.companyId, toolMcpGateways.companyId),
        ),
      )
      .where(and(...conditions))
      .limit(1);
    if (!row) {
      await recordNamedGatewayAuthFailure({
        gatewayId: input.gatewayId,
        gatewayPublicId: input.gatewayPublicId,
        bearerToken,
        reasonCode: "gateway_token_invalid",
        clientMetadata,
      });
    }
    if (row.gateway.status !== "active") {
      await recordNamedGatewayAuthFailure({
        gatewayId: input.gatewayId,
        gatewayPublicId: input.gatewayPublicId,
        bearerToken,
        reasonCode: "gateway_disabled",
        clientMetadata,
      });
    }
    if (row.token.revokedAt) {
      await recordNamedGatewayAuthFailure({
        gatewayId: input.gatewayId,
        gatewayPublicId: input.gatewayPublicId,
        bearerToken,
        reasonCode: "gateway_token_revoked",
        clientMetadata,
      });
    }
    if (row.token.pendingReveal) {
      await recordNamedGatewayAuthFailure({
        gatewayId: input.gatewayId,
        gatewayPublicId: input.gatewayPublicId,
        bearerToken,
        reasonCode: "gateway_token_invalid",
        clientMetadata,
      });
    }
    if (row.token.expiresAt && row.token.expiresAt.getTime() <= Date.now()) {
      await recordNamedGatewayAuthFailure({
        gatewayId: input.gatewayId,
        gatewayPublicId: input.gatewayPublicId,
        bearerToken,
        reasonCode: "gateway_token_expired",
        clientMetadata,
      });
    }
    const nativeMetadata = row.gateway.metadata;
    const profile = row.profileKey !== null
      ? {
          profileKey: row.profileKey,
          status: row.profileStatus,
          source: row.profileSource,
          agentId: row.profileAgentId,
          assignmentDigest: row.profileAssignmentDigest,
        }
      : undefined;
    // The immutable native profile also identifies legacy assignments when an
    // update has cleared the gateway metadata. Missing metadata must fail closed.
    const nativeAssignment = Object.hasOwn(nativeMetadata ?? {}, "nativeRuntimeAssignmentDigest") ||
      profile?.profileKey.startsWith("native:") || profile?.source === "paperclip_runner";
    const nativeOwner = nativeMetadata?.agentId;
    if (nativeAssignment && (
      typeof nativeOwner !== "string" || !uuidPattern.test(nativeOwner) ||
      typeof nativeMetadata?.nativeRuntimeAssignmentDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(nativeMetadata.nativeRuntimeAssignmentDigest) ||
      (row.gateway.agentId && row.gateway.agentId !== nativeOwner) ||
      row.token.subjectType !== "heartbeat_run"
    )) {
      return recordNamedGatewayAuthFailure({
        gatewayId: input.gatewayId, gatewayPublicId: input.gatewayPublicId,
        bearerToken, reasonCode: "gateway_token_run_context_invalid", clientMetadata,
      });
    }
    if (nativeAssignment) {
      if (profile?.status !== "active" || profile.source !== "paperclip_runner" ||
          profile.agentId !== nativeOwner ||
          profile.assignmentDigest !== nativeMetadata!.nativeRuntimeAssignmentDigest) {
        return recordNamedGatewayAuthFailure({
          gatewayId: input.gatewayId, gatewayPublicId: input.gatewayPublicId,
          bearerToken, reasonCode: "gateway_token_run_context_invalid", clientMetadata,
        });
      }
    }
    let agentId = row.gateway.agentId ?? (nativeAssignment ? nativeOwner as string : null);
    let runId: string | null = null;
    let verifiedRows: VerifiedGatewaySessionRows | undefined;
    let verifiedRunResponsibleUserId: string | null = null;
    let responsibleUserId: string | null = null;
    let issueId = row.gateway.issueId;
    let projectId = row.gateway.projectId;
    if (row.token.subjectType === "heartbeat_run") {
      const tokenRunId = row.token.subjectId;
      if (!tokenRunId || !uuidPattern.test(tokenRunId)) {
        return recordNamedGatewayAuthFailure({
          gatewayId: input.gatewayId,
          gatewayPublicId: input.gatewayPublicId,
          bearerToken,
          reasonCode: "gateway_token_run_invalid",
          clientMetadata,
        });
      }
      const [run] = await db
        .select({
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          responsibleUserId: heartbeatRuns.responsibleUserId,
          issueId: boundRunIssueIdSql(),
          projectId: runContextSnapshotString("projectId"),
          routineId: runContextSnapshotString("routineId"),
          executionPolicy: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'executionPolicy'`,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, tokenRunId))
        .limit(1);
      if (!run || run.companyId !== row.gateway.companyId) {
        return recordNamedGatewayAuthFailure({
          gatewayId: input.gatewayId,
          gatewayPublicId: input.gatewayPublicId,
          bearerToken,
          reasonCode: "gateway_token_run_invalid",
          clientMetadata,
        });
      }
      if (!ACTIVE_GATEWAY_RUN_STATUSES.has(run.status)) {
        return recordNamedGatewayAuthFailure({
          gatewayId: input.gatewayId,
          gatewayPublicId: input.gatewayPublicId,
          bearerToken,
          reasonCode: "gateway_token_run_inactive",
          clientMetadata,
        });
      }
      if (agentId && agentId !== run.agentId) {
        return recordNamedGatewayAuthFailure({
          gatewayId: input.gatewayId,
          gatewayPublicId: input.gatewayPublicId,
          bearerToken,
          reasonCode: "gateway_token_run_context_invalid",
          clientMetadata,
        });
      }
      try {
        const runContext = await resolveRunContext({
          companyId: row.gateway.companyId,
          agentId: run.agentId,
          runId: tokenRunId,
          issueId: row.gateway.issueId,
          projectId: row.gateway.projectId,
          preloadedRun: run,
        });
        agentId = run.agentId;
        runId = tokenRunId;
        responsibleUserId = run.responsibleUserId;
        issueId = runContext.issueId;
        projectId = runContext.projectId;
        // resolveRunContext verified these exact rows: the issue and project
        // are in the gateway's company and the project is the issue's.
        verifiedRunResponsibleUserId = run.responsibleUserId;
        verifiedRows = {
          run: {
            id: tokenRunId,
            companyId: run.companyId,
            agentId: run.agentId,
            issueId: run.issueId,
            projectId: run.projectId,
            routineId: run.routineId,
            executionPolicy: run.executionPolicy ?? null,
          },
          ...(runContext.issueId ? {
            issue: {
              id: runContext.issueId,
              companyId: row.gateway.companyId,
              projectId: runContext.projectId,
              executionPolicy: runContext.issueExecutionPolicy ?? null,
            },
          } : {}),
          ...(runContext.projectId ? {
            project: {
              id: runContext.projectId,
              companyId: row.gateway.companyId,
              executionWorkspacePolicy: runContext.projectExecutionWorkspacePolicy ?? null,
            },
          } : {}),
        };
      } catch {
        return recordNamedGatewayAuthFailure({
          gatewayId: input.gatewayId,
          gatewayPublicId: input.gatewayPublicId,
          bearerToken,
          reasonCode: "gateway_token_run_context_invalid",
          clientMetadata,
        });
      }
    }
    if (row.token.subjectType === "gateway_client" && (row.token.createdByAgentId || row.token.responsibleUserId)) {
      // Durable clients inherit current issuer/user authority, not the setup run's lifetime.
      // The issuer FK is cleared on agent deletion. Retain the responsible-user
      // marker so deletion cannot turn delegated credentials into system clients.
      if (!row.token.createdByAgentId || !row.token.responsibleUserId) return recordNamedGatewayAuthFailure({
        gatewayId: input.gatewayId, gatewayPublicId: input.gatewayPublicId, bearerToken,
        reasonCode: "gateway_token_run_context_invalid", clientMetadata,
      });
      const delegatedActor = { type: "agent" as const, companyId: row.gateway.companyId,
        agentId: row.token.createdByAgentId, onBehalfOfUserId: row.token.responsibleUserId };
      const resource = { type: "connection_management" as const, companyId: row.gateway.companyId,
        gatewayId: row.gateway.id, profileId: row.gateway.profileId, purpose: "tool" as const, operation: "gateway_token.use", targetAgentId: row.gateway.agentId,
        projectId: row.gateway.projectId, issueId: row.gateway.issueId };
      try {
        await connectionManagementService(db).authorize(delegatedActor, "connections:gateway", resource, { mutation: false });
        await connectionManagementService(db).authorize(delegatedActor, "connections:test", resource, { mutation: false });
      } catch {
        return recordNamedGatewayAuthFailure({ gatewayId: input.gatewayId, gatewayPublicId: input.gatewayPublicId,
          bearerToken, reasonCode: "gateway_token_run_context_invalid", clientMetadata });
      }
      agentId ??= row.token.createdByAgentId;
      responsibleUserId = row.token.responsibleUserId;
    }
    const now = new Date();
    const session: ToolGatewaySession = {
      id: `gateway:${row.gateway.id}`,
      token: "",
      companyId: row.gateway.companyId,
      agentId,
      runId,
      issueId,
      projectId,
      gatewayId: row.gateway.id,
      gatewayPublicId: row.gateway.gatewayPublicId,
      gatewayName: row.gateway.name,
      gatewayProfileId: row.gateway.profileId,
      gatewayTokenId: row.token.id || tokenId,
      originatingAgentId: row.token.subjectType === "gateway_client" && row.token.responsibleUserId ? row.token.createdByAgentId : null,
      gatewayTokenAllowedActions: normalizeGatewayTokenActions(
        row.token.allowedActions,
      ),
      actorType: runId || responsibleUserId ? "agent" : "system",
      actorId: runId ? agentId : responsibleUserId ? row.token.createdByAgentId : row.token.id,
      responsibleUserId,
      createdAt: row.token.createdAt,
      expiresAt:
        row.token.expiresAt ??
        new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000),
    };
    // Every request of a run presents the same token. Refresh its last-used
    // time at most once per interval so concurrent calls do not queue on the
    // token row lock for a display-only timestamp.
    const lastUsedAt = row.token.lastUsedAt;
    const lastUsedIsRecent = lastUsedAt instanceof Date
      && now.getTime() - lastUsedAt.getTime() >= 0
      && now.getTime() - lastUsedAt.getTime() < GATEWAY_TOKEN_LAST_USED_REFRESH_INTERVAL_MS;
    const [lastUsedResult, limitResult] = await Promise.allSettled([
      lastUsedIsRecent ? Promise.resolve() : db
        .update(toolMcpGatewayTokens)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(eq(toolMcpGatewayTokens.id, row.token.id)),
      assertNamedGatewayProtocolLimit(
        session,
        input.protocolMethod,
        clientMetadata,
      ),
    ]);
    if (lastUsedResult.status === "rejected") throw lastUsedResult.reason;
    if (limitResult.status === "rejected") throw limitResult.reason;
    const authenticated = await captureSessionIdentity(session);
    if (verifiedRows) sessionAttribution.recordAuthentication(authenticated, verifiedRows, verifiedRunResponsibleUserId);
    return authenticated;
  }
  return { namedGatewaySessionFromBearer };
}
