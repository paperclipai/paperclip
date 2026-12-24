import type { Db } from "@paperclipai/db";
import { TOOL_APPROVAL_CONNECTION_REQUIRED } from "./tool-approval-connection.js";
import { approvedToolReviewCompanies, prepareApprovedToolReview, recoverApprovedToolReviews } from "./tool-review-recovery.js";
import { writeToolReviewChange } from "./tool-review-work-notifications.js";
import { authorizationService, canActorReadIssuePrivacy, type AuthorizationActor } from "./authorization.js";
import { MCP_APP_MAX_HTML_BYTES, mcpAppToolCallableFromApp, readMcpAppResource, type McpAppCallToolResult, type McpAppResource, type McpAppToolUi } from "@paperclipai/shared";
import { mcpAppCallToolResult } from "./mcp-app-views.js";
import { emitConnectionInvoked } from "./connector-telemetry.js";
import { logger } from "../middleware/logger.js";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { companies, issues, toolActionRequests, toolConnections, toolInvocations } from "@paperclipai/db";
import type { ToolConnectionTestCallStatus } from "@paperclipai/shared";
import { canonicalToolArguments, signToolArguments, toolRequestIdentityHash, ToolActionSigningSecretMissingError, validateToolContent } from "./tool-content-guards.js";
import { buildHumanizedActionPreview } from "./tool-action-preview.js";
import { DEFAULT_SESSION_TTL_MS, ToolGatewayHttpError, asRecord, timeoutMs, toolAuditMetadata, type ToolGatewaySession, type ExecuteTestCallInput } from "./tool-gateway-helpers.js";
import type { toolReviewExpiryService } from "./tool-review-expiry.js";
import type { toolReviewInterruptionService } from "./tool-review-interruption.js";
import type { toolReviewProjectionService } from "./tool-review-projection.js";

type Ctx = {
  assertAgentInCompany: (...args: any[]) => Promise<any>;
  assertDelegatedTestCredentialAccess: (...args: any[]) => Promise<any>;
  buildTestCallStatus: (...args: any[]) => Promise<any>;
  callAssignedConnectionProtocol: (...args: any[]) => Promise<any>;
  connectedMcpToolsForConnection: (...args: any[]) => Promise<any>;
  connectedRemoteApprovalSnapshot: (...args: any[]) => Promise<any>;
  db: Db;
  delegatedTestCallerSession: (...args: any[]) => any;
  governedToolArguments: (...args: any[]) => Promise<any>;
  isTestOriginInvocation: (...args: any[]) => any;
  options: any;
  policyInputForTool: (...args: any[]) => any;
  policyService: any;
  recordToolInvocation: (...args: any[]) => Promise<any>;
  reflectToolActionInteractionLifecycle: (...args: any[]) => Promise<any>;
  resolveConnectionGrant: (...args: any[]) => Promise<any>;
  reviewExpiry: ReturnType<typeof toolReviewExpiryService>;
  reviewInterruption: ReturnType<typeof toolReviewInterruptionService>;
  reviewProjection: ReturnType<typeof toolReviewProjectionService>;
  runTestToolInvocation: (...args: any[]) => Promise<any>;
  writeAudit: (...args: any[]) => Promise<any>;
  writeToolCallEvent: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayTestReviewMethods(ctx: Ctx) {
  const { assertAgentInCompany, assertDelegatedTestCredentialAccess, buildTestCallStatus, callAssignedConnectionProtocol, connectedMcpToolsForConnection, connectedRemoteApprovalSnapshot, db, delegatedTestCallerSession, governedToolArguments, isTestOriginInvocation, options, policyInputForTool, policyService, recordToolInvocation, reflectToolActionInteractionLifecycle, resolveConnectionGrant, reviewExpiry, reviewInterruption, reviewProjection, runTestToolInvocation, writeAudit, writeToolCallEvent } = ctx;
  return {
    async executeTestCall(input: ExecuteTestCallInput) {
      await input.managementContext?.reauthorize();
      const actingAgentId = input.managementContext?.actor.type === "agent" ? input.managementContext.actor.agentId : null;
      await assertAgentInCompany(input.companyId, input.agentId);
      const session: ToolGatewaySession = {
        id: "test-call",
        token: "test-call",
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.managementContext?.workContext.runId ?? null,
        issueId: input.issueId ?? input.managementContext?.workContext.issueId ?? null,
        projectId: input.projectId ?? input.managementContext?.workContext.projectId ?? null,
        originatingAgentId: actingAgentId,
        actorType: actingAgentId ? "agent" : "user",
        actorId: actingAgentId ?? input.userId,
        responsibleUserId: input.userId,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
      };
      const tool = (
        await connectedMcpToolsForConnection(
          input.companyId,
          input.connectionId,
        )
      ).find(
        (candidate: any) =>
          candidate.name === input.toolName ||
          candidate.upstreamToolName === input.toolName,
      );
      if (!tool) {
        throw new ToolGatewayHttpError(
          404,
          `Tool "${input.toolName}" not found`,
          "tool_not_found",
          {
            connectionId: input.connectionId,
            tool: input.toolName,
          },
        );
      }

      const requestedParameters = await governedToolArguments(
        session,
        tool,
        input.parameters ?? {},
      );
      const argumentValidation = await validateToolContent({
        value: requestedParameters,
        direction: "arguments",
        sensitiveMode: "redact",
        promptInjectionMode: "ignore",
      });
      const decisionInput = policyInputForTool({
        session,
        tool,
        parameters: requestedParameters,
        idempotencyKey: `test-call:${randomUUID()}`,
        consumeRateLimit: true,
      });
      await assertDelegatedTestCredentialAccess(session, tool);
      const callerSession = delegatedTestCallerSession(session);
      const callerDecisionInput = callerSession ? policyInputForTool({ session: callerSession, tool, parameters: requestedParameters, consumeRateLimit: true }) : null;
      const callerDecision = callerDecisionInput ? await policyService.decide(callerDecisionInput) : null;
      const targetDecision = await policyService.decide(decisionInput, { sharedRateDecision: callerDecision ?? undefined });
      // Both principals' action controls apply. Either denial wins; either
      // Ask first decision creates the ordinary human approval request.
      const chosenDecision = callerDecision && !callerDecision.allowed && callerDecision.decision !== "require_approval" ? callerDecision
        : !targetDecision.allowed ? targetDecision
          : callerDecision?.decision === "require_approval" ? callerDecision : targetDecision;
      const accessDecision = { ...chosenDecision, policyExplanation: {
        ...chosenDecision.policyExplanation,
        consumedRateAdmissions: targetDecision.policyExplanation?.consumedRateAdmissions,
        delegatedCallerConsumedRateAdmissions: callerDecision?.policyExplanation?.consumedRateAdmissions,
      } };
      if (callerDecisionInput && callerDecision) await policyService.writeAudit(callerDecisionInput, callerDecision);
      if (accessDecision.allowed || accessDecision.decision === "require_approval") await assertDelegatedTestCredentialAccess(session, tool);
      const recorded = await recordToolInvocation(
        decisionInput,
        accessDecision,
      );
      await policyService.writeAudit(decisionInput, accessDecision);
      const invocationId = recorded.invocation.id;
      if (input.includeResultMeta) {
        // MCP Apps view call: its approval must run through the test path
        // (app-visible tools, viewer identity) with the view's task rules.
        await db.update(toolInvocations).set({ policyExplanation: {
          ...recorded.invocation.policyExplanation,
          mcpAppViewCall: { issueId: input.issueId ?? null, projectId: input.projectId ?? null },
        } }).where(eq(toolInvocations.id, invocationId));
      }
      if (actingAgentId && input.managementContext) {
        await db.update(toolInvocations).set({ policyExplanation: {
          ...recorded.invocation.policyExplanation,
          delegatedConnectionTest: {
            agentId: actingAgentId, responsibleUserId: input.managementContext.responsibleUserId,
            runId: input.managementContext.actor.runId ?? null, keyId: input.managementContext.actor.keyId ?? null,
            resource: input.managementContext.resource,
          },
        } }).where(eq(toolInvocations.id, invocationId));
      }

      if (accessDecision.decision === "require_approval") {
        if (!recorded.actionRequest) {
          throw new ToolGatewayHttpError(
            500,
            "Approval request was not created",
            "approval_request_missing",
            {
              invocationId,
              tool: tool.name,
            },
          );
        }
        const pendingActionRequest = recorded.actionRequest;
        const canonicalArguments = canonicalToolArguments(requestedParameters);
        const canonicalArgumentsHash = toolRequestIdentityHash(requestedParameters, options.toolActionSigningSecret);
        const approvalSnapshot = await connectedRemoteApprovalSnapshot(
          session,
          tool,
          {
            requireResolvedCredentials: true,
          },
        );
        let signedArguments: ReturnType<typeof signToolArguments>;
        try {
          signedArguments = signToolArguments({
            invocationId,
            toolName: tool.name,
            canonicalArguments,
            approvalSnapshot: approvalSnapshot ?? undefined,
            executionOnApprove: true,
            signingSecret: options.toolActionSigningSecret,
          });
        } catch (error) {
          await writeToolReviewChange(db, pendingActionRequest.companyId, tx => tx
            .update(toolActionRequests)
            .set({
              status: "cancelled",
              resolvedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(toolActionRequests.id, pendingActionRequest.id),
                eq(toolActionRequests.status, "pending"),
              ),
            ));
          if (error instanceof ToolActionSigningSecretMissingError) {
            await db
              .update(toolInvocations)
              .set({
                status: "failed",
                errorCode: "signing_secret_unconfigured",
                errorMessage: error.message,
                completedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(eq(toolInvocations.id, invocationId));
            void emitConnectionInvoked(db, invocationId);
            throw new ToolGatewayHttpError(
              500,
              error.message,
              "signing_secret_unconfigured",
              {
                invocationId,
                tool: tool.name,
              },
            );
          }
          throw error;
        }
        const previewMarkdown = buildHumanizedActionPreview({
          tool,
          parameters: requestedParameters,
          argumentsSummary: argumentValidation.summary,
        });
        await writeToolReviewChange(db, pendingActionRequest.companyId, tx => tx
          .update(toolActionRequests)
          .set({
            canonicalArgumentsHash,
            canonicalArgumentsSummary: argumentValidation.summary,
            signedArguments,
            previewMarkdown,
            expiresAt: pendingActionRequest.expiresAt,
            updatedAt: new Date(),
          })
          .where(eq(toolActionRequests.id, pendingActionRequest.id)));
        await writeToolCallEvent({
          invocationId,
          actionRequestId: recorded.actionRequest.id,
          session,
          eventType: "approval_requested",
          outcome: "pending",
          toolName: tool.name,
          policyDecision: "require_approval",
          reasonCode: accessDecision.reasonCode,
          argumentsSummary: argumentValidation.summary,
          metadata: {
            source: "test",
            actionRequestId: recorded.actionRequest.id,
          },
          tool,
        });
        await writeAudit({
          session,
          companyId: input.companyId,
          agentId: input.agentId,
          runId: session.runId,
          issueId: session.issueId,
          actorType: actingAgentId ? "agent" : "user",
          actorId: actingAgentId ?? input.userId,
          action: "tool_gateway.approval_requested",
          details: {
            source: "test",
            invocationId,
            actionRequestId: recorded.actionRequest.id,
            decision: "require_approval",
            reasonCode: accessDecision.reasonCode,
            matchedPolicyIds: accessDecision.matchedPolicyIds,
            tool: tool.name,
            ...toolAuditMetadata(tool),
            argumentsSummary: argumentValidation.summary,
          },
        });
        return {
          decision: "ask_first" as const,
          invocationId,
          actionRequestId: recorded.actionRequest.id,
        };
      }

      if (!accessDecision.allowed) {
        // recordInvocation inserted this row already terminal (denied or
        // rate_limited), so this is its only completion boundary.
        void emitConnectionInvoked(db, invocationId);
        await writeAudit({
          session,
          companyId: input.companyId,
          agentId: input.agentId,
          runId: session.runId,
          issueId: session.issueId,
          actorType: actingAgentId ? "agent" : "user",
          actorId: actingAgentId ?? input.userId,
          action: "tool_gateway.call_denied",
          details: {
            source: "test",
            invocationId,
            decision: accessDecision.decision,
            reasonCode: accessDecision.reasonCode,
            matchedPolicyIds: accessDecision.matchedPolicyIds,
            tool: tool.name,
            ...toolAuditMetadata(tool),
            argumentsSummary: argumentValidation.summary,
            rateLimitState: accessDecision.rateLimitState ?? null,
          },
        });
        return {
          decision: "off" as const,
          invocationId,
          error: {
            message: accessDecision.explanation,
            reasonCode: accessDecision.reasonCode,
          },
        };
      }

      await input.managementContext?.reauthorize();
      const outcome = await runTestToolInvocation({
        session,
        managementContext: input.managementContext,
        tool,
        parameters: requestedParameters,
        invocationId,
        companyId: input.companyId,
        agentId: input.agentId,
        userId: input.userId,
        argumentsSummary: argumentValidation.summary,
        reasonCode: accessDecision.reasonCode,
        matchedPolicyIds: accessDecision.matchedPolicyIds,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      });
      if (!input.includeResultMeta && "resultMeta" in outcome) {
        const { resultMeta: _viewOnly, ...rest } = outcome;
        return rest;
      }
      return outcome;
    },

    /**
     * MCP Apps: reads the `ui://` view document for a recorded call, through
     * the same connection and credential the agent's call used.
     */
    async readMcpAppViewResource(input: {
      companyId: string;
      userId: string;
      view: { connectionId: string; agentId: string | null; runId: string | null; issueId: string | null; responsibleUserId: string | null; resourceUri: string };
    }): Promise<McpAppResource> {
      const [connection] = await db.select().from(toolConnections)
        .where(and(eq(toolConnections.id, input.view.connectionId), eq(toolConnections.companyId, input.companyId)))
        .limit(1);
      if (!connection) throw new ToolGatewayHttpError(404, "MCP connection not found", "connection_not_found");
      // The document is read with the viewer's own access to the connection
      // (the organization grant or the viewer's personal grant), never with the
      // run's credential: no run on the session, the viewer as responsible user.
      const session: ToolGatewaySession = {
        id: "mcp-app-view",
        token: "mcp-app-view",
        companyId: input.companyId,
        agentId: input.view.agentId,
        runId: null,
        issueId: input.view.issueId,
        projectId: null,
        actorType: "user",
        actorId: input.userId,
        responsibleUserId: input.userId,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
      };
      try {
        await resolveConnectionGrant(session, connection, false);
      } catch {
        throw new ToolGatewayHttpError(404, "View not found", "mcp_app_view_not_accessible");
      }
      const result = await callAssignedConnectionProtocol({
        session,
        connection,
        method: "resources/read",
        params: { uri: input.view.resourceUri },
        // JSON (or SSE) framing escapes the document, so allow headroom over the HTML limit.
        maxResponseBytes: MCP_APP_MAX_HTML_BYTES * 2,
        // A view document that fails to load says nothing about the connection's tools.
        markHealth: false,
      });
      const resource = readMcpAppResource(result, input.view.resourceUri);
      if (!resource) {
        throw new ToolGatewayHttpError(502, "The app did not return a view for this tool", "mcp_app_resource_invalid");
      }
      if (Buffer.byteLength(resource.html, "utf8") > MCP_APP_MAX_HTML_BYTES) {
        throw new ToolGatewayHttpError(502, "The app's view is too large to show", "mcp_app_resource_too_large");
      }
      return resource;
    },

    /**
     * MCP Apps: a view's `tools/call`. Only tools of the view's own connection
     * that are visible to apps can be called. The call runs with the viewer's
     * authority and the agent's connection access, through the same policy,
     * approval and audit path as a connection test call.
     */
    async callMcpAppViewTool(input: {
      companyId: string;
      userId: string;
      view: { connectionId: string; agentId: string | null; issueId: string | null };
      toolName: string;
      arguments: Record<string, unknown>;
      signal?: AbortSignal;
    }): Promise<McpAppCallToolResult> {
      if (!input.view.agentId) {
        throw new ToolGatewayHttpError(409, "This view's agent no longer exists", "mcp_app_agent_missing");
      }
      const tool = (await connectedMcpToolsForConnection(input.companyId, input.view.connectionId))
        .find((candidate: any) => candidate.upstreamToolName === input.toolName);
      if (!tool || !mcpAppToolCallableFromApp((asRecord(tool.providerMetadata)?.ui ?? null) as McpAppToolUi | null)) {
        throw new ToolGatewayHttpError(404, `Tool "${input.toolName}" is not available to this app`, "mcp_app_tool_not_found");
      }
      // Task- and project-scoped rules (block, Ask first) see the view's task.
      const [issue] = input.view.issueId
        ? await db.select({ id: issues.id, projectId: issues.projectId }).from(issues)
          .where(and(eq(issues.id, input.view.issueId), eq(issues.companyId, input.companyId))).limit(1)
        : [];
      const outcome = await this.executeTestCall({
        companyId: input.companyId,
        issueId: issue?.id ?? null,
        projectId: issue?.projectId ?? null,
        connectionId: input.view.connectionId,
        agentId: input.view.agentId,
        userId: input.userId,
        toolName: tool.name,
        parameters: input.arguments,
        signal: input.signal,
        includeResultMeta: true,
      });
      if (outcome.decision === "ask_first") {
        return { content: [{ type: "text", text: "This action needs approval first. It was sent for review." }], isError: true };
      }
      if ("error" in outcome && outcome.error) {
        return { content: [{ type: "text", text: outcome.error.message }], isError: true };
      }
      return mcpAppCallToolResult(
        "result" in outcome ? outcome.result : null,
        "resultMeta" in outcome ? outcome.resultMeta : undefined,
      );
    },

    /**
     * Live status of an ask-first test call, polled by the Test tab panel.
     * Scoped to the connection the panel is bound to and to test-origin
     * requests only, so it can't be used to read arbitrary action requests.
     */
    async getTestCallStatus(input: {
      companyId: string;
      connectionId: string;
      actionRequestId: string;
      actor?: AuthorizationActor;
    }): Promise<ToolConnectionTestCallStatus> {
      const [actionRequest] = await db
        .select()
        .from(toolActionRequests)
        .where(eq(toolActionRequests.id, input.actionRequestId))
        .limit(1);
      if (!actionRequest || actionRequest.companyId !== input.companyId) {
        throw new ToolGatewayHttpError(
          404,
          "Tool action request not found",
          "action_request_not_found",
        );
      }
      const [invocation] = await db
        .select()
        .from(toolInvocations)
        .where(eq(toolInvocations.id, actionRequest.invocationId))
        .limit(1);
      if (!invocation || invocation.companyId !== input.companyId) {
        throw new ToolGatewayHttpError(
          404,
          "Tool invocation not found",
          "invocation_not_found",
        );
      }
      if (
        invocation.connectionId !== input.connectionId ||
        !isTestOriginInvocation(invocation)
      ) {
        throw new ToolGatewayHttpError(
          404,
          "Tool action request not found",
          "action_request_not_found",
        );
      }
      if (input.actor?.type === "agent" && invocation.actorId !== input.actor.agentId) {
        throw new ToolGatewayHttpError(403, "Test belongs to another principal", "test_principal_access_denied");
      }
      if (invocation.issueId) {
        if (!input.actor) throw new ToolGatewayHttpError(403, "Task access is required", "test_task_access_denied");
        const [issue] = await db.select().from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, invocation.issueId)));
        const decision = issue ? await authorizationService(db).decide({ actor: input.actor, action: "issue:read", resource: {
          type: "issue", companyId: input.companyId, issueId: issue.id, projectId: issue.projectId,
          parentIssueId: issue.parentId, assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
        } }) : null;
        if (!issue || !decision?.allowed || (input.actor.type === "agent" && (
          !(await canActorReadIssuePrivacy(db, input.actor, issue)) || !input.actor.onBehalfOfUserId
          || !(await canActorReadIssuePrivacy(db, { type: "board", userId: input.actor.onBehalfOfUserId }, issue))
        ))) {
          throw new ToolGatewayHttpError(403, "Task is unavailable to this principal", "test_task_access_denied");
        }
      }
      return buildTestCallStatus(actionRequest, invocation);
    },

    repairActionReviewProjections: reviewProjection.sweep,
    actionReviewProjectionCompanies: reviewProjection.companies,
    settleInterruptedActionReviews: reviewInterruption.sweep,
    nextActionReviewInterruptionAt: reviewInterruption.next,
    sweepExpiredActionReviews: reviewExpiry.sweep,
    nextActionReviewExpiryAt: reviewExpiry.next,
    actionReviewExpiryDeadlines: reviewExpiry.deadlines,
    sweepExpiredActionReviewsForCompany: reviewExpiry.sweepForCompany,

    approvedActionReviewCompanies: (companyId?: string) => approvedToolReviewCompanies(db, companyId),

    async recoverApprovedActionReviews(companyId?: string) {
      return recoverApprovedToolReviews(db, async row => {
        try {
          const prepared = await prepareApprovedToolReview(db, { actionRequestId: row.request.id,
            invocationId: row.invocation.id, signingSecret: options.toolActionSigningSecret });
          if (prepared.kind === "skip") return false;
          if (prepared.kind === "settled") {
            await reflectToolActionInteractionLifecycle(prepared.projection);
            return false;
          }
          const { request, invocation, payload } = prepared;
          if (!isTestOriginInvocation(invocation) && payload.executionOnApprove !== true) return false;
          await (this as any).approveActionRequest({ companyId: request.companyId, actionRequestId: request.id,
            actor: { userId: request.decidedByUserId ?? request.resolvedByUserId }, recoveringApprovedReview: true });
          const [remaining] = await db.select({ status: toolActionRequests.status, errorCode: toolInvocations.errorCode })
            .from(toolActionRequests).innerJoin(toolInvocations, eq(toolInvocations.id, toolActionRequests.invocationId))
            .where(eq(toolActionRequests.id, request.id));
          return remaining?.status === "approved" && remaining.errorCode !== TOOL_APPROVAL_CONNECTION_REQUIRED;
        } catch (err) {
          logger.warn({ err, actionRequestId: row.request.id }, "Could not recover approved tool action");
          return true;
        }
      }, companyId);
    },

    async sweepActionReviews(input: { includeExpiry?: boolean; includeApproved?: boolean; includeInterrupted?: boolean } = {}) {
      await reviewProjection.sweep();
      let scanned = input.includeExpiry === false ? 0 : (await reviewExpiry.sweep()).scanned;
      if (input.includeApproved !== false) scanned += (await this.recoverApprovedActionReviews()).scanned;
      if (input.includeInterrupted !== false) scanned += (await reviewInterruption.sweep()).scanned;
      return { scanned };
    },
  };
}
