import type { Db } from "@paperclipai/db";
import { textAsUuid } from "../database-id-filter.js";
import { searchRunPage, type RunSearchInput } from "./run-tool-search.js";
import { operationDigest, runToolReference, schemaChunk } from "./run-tool-reference.js";
import { notifyDeliveryWork, DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, issues, projects, toolGatewaySessions } from "@paperclipai/db";
import { type LogActivityInput } from "./activity-log.js";
import { runContextSnapshotString } from "./tool-access-policy.js";
import { resolveToolActionSigningSecret } from "./tool-content-guards.js";
import { ACTIVE_GATEWAY_RUN_STATUSES, uuidPattern, ToolGatewayHttpError, stringValue, generateGatewayToken, hashGatewayToken, sessionTtlMs, toolDiscoveryScopes, type ToolGatewayDescriptor, type ToolGatewaySession, type RunToolBinding } from "./tool-gateway-helpers.js";
import type { createGatewaySessionAttribution } from "./tool-gateway-session-attribution.js";

export type VerifiedRunToolBinding = {
  mode: string;
  run: { responsibleUserId: string | null; invocationSource: string | null };
  verifiedRows: {
    agent: { companyId: string; agentId: string; permissions?: unknown };
    run: {
      id: string;
      companyId: string;
      agentId: string;
      issueId: string | null;
      projectId: string | null;
      routineId: string | null;
      executionPolicy?: unknown;
    };
    issue?: { id: string; companyId: string; projectId: string | null; executionPolicy?: unknown };
    project?: { id: string; companyId: string; executionWorkspacePolicy?: unknown };
  };
};

type Ctx = {
  assertAgentInCompany: (...args: any[]) => Promise<any>;
  captureSessionIdentity: (...args: any[]) => Promise<any>;
  db: Db;
  exactRunToolFilter: (...args: any[]) => any;
  getActiveSession: (...args: any[]) => Promise<any>;
  listToolsForContext: (...args: any[]) => Promise<any>;
  options: any;
  readRunCandidateRows: (...args: any[]) => any;
  referenceCodec: (...args: any[]) => any;
  resolveRunCandidates: (...args: any[]) => Promise<ToolGatewayDescriptor[]>;
  sessionAttribution: ReturnType<typeof createGatewaySessionAttribution>;
  verifyRunTool: (...args: any[]) => Promise<any>;
  verifyRunToolBinding: (...args: any[]) => Promise<any>;
  writeAudit: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayRunToolMethods(ctx: Ctx) {
  const { assertAgentInCompany, captureSessionIdentity, db, exactRunToolFilter, getActiveSession, listToolsForContext, options, readRunCandidateRows, referenceCodec, resolveRunCandidates, sessionAttribution, verifyRunTool, verifyRunToolBinding, writeAudit } = ctx;
  return {
    async searchRunTools(input: RunSearchInput) {
      const session = await toolDiscoveryScopes.exit(() => getActiveSession(input.sessionToken));
      const verified = await verifyRunToolBinding(session, input);
      const secret = options.toolActionSigningSecret?.trim() || resolveToolActionSigningSecret();
      if (verified.mode === "skill_test") return { tools: [], nextCursor: null };
      const result = await searchRunPage(db, session, secret, input, exactRunToolFilter, ids =>
        resolveRunCandidates(session, input, ids, "discovery", input.signal, verified));
      if (result.error) {
        throw new ToolGatewayHttpError(400, "Restart the search with a valid query and no cursor.", result.error);
      }
      const { page, scanned } = result;
      await writeAudit({
        session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
        action: "tool_gateway.discovery",
        details: { decision: "allow", reasonCode: "discovery_filtered", visibleToolCount: page.tools.length, candidateToolCount: scanned },
      });
      return page;
    },

    async createSessionAndResolveRunTools(input: RunToolBinding & {
      projectId?: string | null;
      ttlMs?: number;
      actorType?: LogActivityInput["actorType"];
      actorId?: string;
      createdByUserId?: string | null;
      catalogEntryIds: readonly string[];
      signal?: AbortSignal;
    }) {
      input.signal?.throwIfAborted();
      const candidatesValid =
        input.catalogEntryIds.length <= 256 &&
        !input.catalogEntryIds.some(id => !uuidPattern.test(id));
      const [agentCheck, runRowResult, candidateRowsResult] = await Promise.allSettled([
        assertAgentInCompany(input.companyId, input.agentId, input.runId),
        db
          .select({
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            status: heartbeatRuns.status,
            responsibleUserId: heartbeatRuns.responsibleUserId,
            invocationSource: heartbeatRuns.invocationSource,
            activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
            issueId: boundRunIssueIdSql(),
            snapshotProjectId: runContextSnapshotString("projectId"),
            routineId: runContextSnapshotString("routineId"),
            runExecutionPolicy: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'executionPolicy'`,
            joinedIssueCompanyId: issues.companyId,
            joinedIssueProjectId: issues.projectId,
            joinedIssueWorkMode: issues.workMode,
            joinedIssueExecutionPolicy: issues.executionPolicy,
            joinedProjectCompanyId: projects.companyId,
            joinedProjectExecutionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(heartbeatRuns)
          .leftJoin(issues, eq(issues.id, textAsUuid(boundRunIssueIdSql())))
          .leftJoin(
            projects,
            eq(
              projects.id,
              sql`coalesce(${textAsUuid(runContextSnapshotString("projectId"))}, ${issues.projectId})`,
            ),
          )
          .where(eq(heartbeatRuns.id, input.runId))
          .limit(1)
          .then(rows => rows[0] ?? null),
        candidatesValid && input.catalogEntryIds.length > 0
          ? readRunCandidateRows(input, input.catalogEntryIds)
          : Promise.resolve([]),
      ]);
      if (agentCheck.status === "rejected") throw agentCheck.reason;
      if (runRowResult.status === "rejected") throw runRowResult.reason;
      const run = runRowResult.value;
      if (!run || run.companyId !== input.companyId) {
        throw new ToolGatewayHttpError(403, "Run does not belong to company", "run_company_mismatch");
      }
      if (run.agentId !== input.agentId) {
        throw new ToolGatewayHttpError(403, "Run does not belong to agent", "run_agent_mismatch");
      }
      if (!ACTIVE_GATEWAY_RUN_STATUSES.has(run.status)) {
        throw new ToolGatewayHttpError(403, "Run is not active", "run_inactive");
      }
      const snapshotIssueId = stringValue(run.issueId);
      const snapshotProjectId = stringValue(run.snapshotProjectId);
      if (
        (input.issueId && snapshotIssueId && input.issueId !== snapshotIssueId) ||
        (input.projectId && snapshotProjectId && input.projectId !== snapshotProjectId)
      ) {
        throw new ToolGatewayHttpError(
          403,
          "Supplied run context does not match stored heartbeat context",
          "run_context_mismatch",
        );
      }
      const issueId = snapshotIssueId ?? input.issueId ?? null;
      let projectId = snapshotProjectId ?? input.projectId ?? null;
      let workMode: string | null = null;
      let issueExecutionPolicy: unknown = null;
      let projectExecutionWorkspacePolicy: unknown = null;
      const joinedIssueMatches = Boolean(snapshotIssueId && issueId === snapshotIssueId);
      if (issueId) {
        const issue = joinedIssueMatches
          ? (run.joinedIssueCompanyId
              ? {
                  companyId: run.joinedIssueCompanyId,
                  projectId: run.joinedIssueProjectId ?? null,
                  workMode: run.joinedIssueWorkMode ?? null,
                  executionPolicy: run.joinedIssueExecutionPolicy ?? null,
                }
              : null)
          : (await db
              .select({
                companyId: issues.companyId,
                projectId: issues.projectId,
                workMode: issues.workMode,
                executionPolicy: issues.executionPolicy,
              })
              .from(issues)
              .where(eq(issues.id, issueId))
              .limit(1))[0] ?? null;
        if (!issue || issue.companyId !== input.companyId) {
          throw new ToolGatewayHttpError(403, "Issue context is outside the run company", "run_context_mismatch");
        }
        if (projectId && projectId !== issue.projectId) {
          throw new ToolGatewayHttpError(403, "Project context does not match issue context", "run_context_mismatch");
        }
        projectId = projectId ?? issue.projectId;
        workMode = issue.workMode;
        issueExecutionPolicy = issue.executionPolicy ?? null;
      }
      if (projectId) {
        const joinedProjectTargetId = snapshotProjectId ?? (joinedIssueMatches ? run.joinedIssueProjectId ?? null : null);
        const joinedProjectMatches = Boolean(joinedProjectTargetId && projectId === joinedProjectTargetId);
        const project = joinedProjectMatches
          ? (run.joinedProjectCompanyId
              ? {
                  companyId: run.joinedProjectCompanyId,
                  executionWorkspacePolicy: run.joinedProjectExecutionWorkspacePolicy ?? null,
                }
              : null)
          : (await db
              .select({
                companyId: projects.companyId,
                executionWorkspacePolicy: projects.executionWorkspacePolicy,
              })
              .from(projects)
              .where(eq(projects.id, projectId))
              .limit(1))[0] ?? null;
        if (!project || project.companyId !== input.companyId) {
          throw new ToolGatewayHttpError(403, "Project context is outside the run company", "run_context_mismatch");
        }
        projectExecutionWorkspacePolicy = project.executionWorkspacePolicy ?? null;
      }
      if (
        input.createdByUserId ||
        snapshotIssueId !== (input.issueId ?? null) ||
        issueId !== input.issueId ||
        (issueId && !workMode)
      ) {
        throw new ToolGatewayHttpError(403, "Invalid tool session for this run", "run_tool_scope_mismatch");
      }
      if (!candidatesValid) {
        throw new ToolGatewayHttpError(400, "Invalid tool candidate batch", "run_tool_candidates_invalid");
      }
      if (candidateRowsResult.status === "rejected") throw candidateRowsResult.reason;

      const now = new Date();
      const sessionId = randomUUID();
      const token = generateGatewayToken(sessionId);
      const baseSession: ToolGatewaySession = {
        id: sessionId,
        token,
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        issueId,
        projectId,
        createdByUserId: input.createdByUserId ?? null,
        responsibleUserId: run.responsibleUserId ?? null,
        createdAt: now,
        expiresAt: new Date(now.getTime() + sessionTtlMs(input.ttlMs)),
      };
      const session = await captureSessionIdentity(baseSession, run.activeIdentityContextId);
      const verifiedRows: VerifiedRunToolBinding["verifiedRows"] = {
        agent: { companyId: input.companyId, agentId: input.agentId, permissions: agentCheck.value.permissions },
        run: {
          id: input.runId,
          companyId: input.companyId,
          agentId: input.agentId,
          issueId,
          projectId: snapshotProjectId,
          routineId: stringValue(run.routineId),
          executionPolicy: run.runExecutionPolicy ?? null,
        },
        ...(issueId ? { issue: { id: issueId, companyId: input.companyId, projectId, executionPolicy: issueExecutionPolicy } } : {}),
        ...(projectId ? { project: { id: projectId, companyId: input.companyId, executionWorkspacePolicy: projectExecutionWorkspacePolicy } } : {}),
      };
      sessionAttribution.recordAuthentication(session, verifiedRows, run.responsibleUserId ?? null);
      const verified: VerifiedRunToolBinding = {
        mode: workMode ?? "standard",
        run: {
          responsibleUserId: run.responsibleUserId ?? null,
          invocationSource: run.invocationSource ?? null,
        },
        verifiedRows,
      };

      const retirePersistedSessionOnFailure = async () => {
        const revokedAt = new Date();
        await db
          .update(toolGatewaySessions)
          .set({ revokedAt, updatedAt: revokedAt })
          .where(
            and(
              eq(toolGatewaySessions.id, session.id),
              eq(toolGatewaySessions.companyId, session.companyId),
            ),
          )
          .catch(() => {});
      };

      const persistSessionPromise = db.transaction(async tx => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.gatewayCredentialExpiry);
        await tx.insert(toolGatewaySessions).values({
          id: session.id,
          companyId: session.companyId,
          agentId: input.agentId,
          runId: input.runId,
          issueId: session.issueId,
          projectId: session.projectId,
          createdByUserId: session.createdByUserId,
          tokenHash: hashGatewayToken(token),
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
          updatedAt: session.createdAt,
        } as any);
      });
      const resolveToolsPromise =
        verified.mode === "skill_test" || !input.catalogEntryIds.length
          ? Promise.resolve([])
          : resolveRunCandidates(
              session,
              input,
              input.catalogEntryIds,
              "discovery",
              input.signal,
              verified,
              candidateRowsResult.value,
            );
      const [persistResult, toolsResult] = await Promise.allSettled([
        persistSessionPromise,
        resolveToolsPromise,
      ]);
      if (persistResult.status === "rejected") throw persistResult.reason;
      if (toolsResult.status === "rejected") {
        await retirePersistedSessionOnFailure();
        throw toolsResult.reason;
      }
      const tools = toolsResult.value;

      try {
        await Promise.all([
          writeAudit({
            session,
            companyId: session.companyId,
            agentId: session.agentId,
            runId: session.runId,
            issueId: session.issueId,
            actorType: input.actorType,
            actorId: input.actorId,
            action: "tool_gateway.session_created",
            details: {
              decision: "allow",
              reasonCode: "session_created",
              expiresAt: session.expiresAt.toISOString(),
            },
          }),
          writeAudit({
            session,
            companyId: session.companyId,
            agentId: session.agentId,
            runId: session.runId,
            issueId: session.issueId,
            action: "tool_gateway.discovery",
            details: {
              decision: "allow",
              reasonCode: "discovery_filtered",
              visibleToolCount: tools.length,
              candidateToolCount: input.catalogEntryIds.length,
            },
          }),
        ]);
      } catch (error) {
        await retirePersistedSessionOnFailure();
        throw error;
      }

      if (!tools.length) return { session, tools: [] };
      const codec = referenceCodec(session);
      return {
        session,
        tools: tools.map((tool: any) => {
          const { versionHash: _version, schemaHash: _schema, operationDescription: _description, requiredInstructions: _guidance, ...descriptor } = tool;
          return { ...descriptor, ref: runToolReference(codec, tool), operationDigest: operationDigest(tool) };
        }),
      };
    },

    async resolveRunTools(input: RunToolBinding & { sessionToken: string; catalogEntryIds: readonly string[]; signal?: AbortSignal }): Promise<Array<ToolGatewayDescriptor & { ref: string; operationDigest: string }>> {
      const session = await toolDiscoveryScopes.exit(() => getActiveSession(input.sessionToken));
      const tools = await resolveRunCandidates(session, input, input.catalogEntryIds, "discovery", input.signal);
      await writeAudit({
        session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
        action: "tool_gateway.discovery",
        details: { decision: "allow", reasonCode: "discovery_filtered", visibleToolCount: tools.length,
          candidateToolCount: input.catalogEntryIds.length },
      });
      if (!tools.length) return [];
      const codec = referenceCodec(session);
      return tools.map((tool) => {
        const { versionHash: _version, schemaHash: _schema, operationDescription: _description, requiredInstructions: _guidance, ...descriptor } = tool;
        return { ...descriptor, ref: runToolReference(codec, tool), operationDigest: operationDigest(tool) };
      });
    },

    async isRunToolReadOnly(input: RunToolBinding & { sessionToken: string; ref: string }) {
      const session = await toolDiscoveryScopes.exit(() => getActiveSession(input.sessionToken));
      const { tool } = await verifyRunTool(session, input);
      return tool.risk === "read";
    },

    async readRunToolSchema(input: RunToolBinding & {
      sessionToken: string; ref: string; schemaOffset: number; maxCharacters?: number; signal?: AbortSignal;
    }) {
      const session = await toolDiscoveryScopes.exit(() => getActiveSession(input.sessionToken));
      const { tool } = await verifyRunTool(session, input, input.signal);
      const chunk = schemaChunk(tool, input.schemaOffset, input.maxCharacters ?? 64 * 1024);
      if (!chunk) throw new ToolGatewayHttpError(400, "Invalid schema chunk", "run_tool_schema_range_invalid");
      return chunk;
    },

    async listToolsForSession(
      sessionToken: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<ToolGatewayDescriptor[]> {
      options.signal?.throwIfAborted();
      const session = await getActiveSession(sessionToken);
      const tools = await listToolsForContext(session, options.signal);
      await writeAudit({
        session,
        companyId: session.companyId,
        agentId: session.agentId,
        runId: session.runId,
        issueId: session.issueId,
        action: "tool_gateway.discovery",
        details: {
          decision: "allow",
          reasonCode: "discovery_filtered",
          visibleToolCount: tools.length,
          visibleToolsHash: createHash("sha256").update(JSON.stringify(tools.map((tool: any) => tool.name).sort())).digest("hex"),
        },
      });
      return tools;
    },
  };
}
