import type { Db } from "@paperclipai/db";
import { approvalSnapshotsMatch, approvalTargetChangeMessage } from "./tool-approval-target.js";
import { writeToolReviewChange } from "./tool-review-work-notifications.js";
import { adapterExecutionControls } from "./adapter-execution-control.js";
import { deliveredConnectionInstructions } from "./connection-instructions.js";
import { isGitHubAccessErrorCode } from "./tool-access/github-access-errors.js";
import { HttpError } from "../errors.js";
import { claimSlackRateLimitRetry } from "./connectors/slack-retry.js";
import { claimMicrosoftTeamsPendingUploadRetry, claimMicrosoftTeamsRateLimitRetry, findPendingMicrosoftTeamsUploadInvocation, hasPendingMicrosoftTeamsUploadStage } from "./connectors/microsoft-teams-retry.js";
import { MICROSOFT_TEAMS_TOOLS, SLACK_TOOLS } from "@paperclipai/shared";
import { recordMcpAppView } from "./mcp-app-views.js";
import { GITHUB_DURABLE_PUBLICATION_TOOLS } from "./chat-github-tools.js";
import { githubChatReviewService } from "./chat-github-reviews.js";
import { runIdentityContexts } from "@paperclipai/db";
import { emitConnectionInvoked } from "./connector-telemetry.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { approvals, issueThreadInteractions, toolActionRequests, toolInvocations } from "@paperclipai/db";
import { ToolRuntimeSupervisorError } from "./tool-runtime-supervisor.js";
import { unresolvedRecoveryToolInvocation } from "./recovery-effect-receipts.js";
import { canonicalToolArguments, hashToolValue, readSignedToolArgumentsPayload, summarizeToolValue, toolRequestIdentityHash, ToolContentValidationError, validateToolContent, verifyToolArgumentsSignature } from "./tool-content-guards.js";
import { toolResultErrorMessage, failedCallEventError, connectedToolErrorDetails, ToolGatewayHttpError, RunToolUnavailable, asRecord, executionAuditFromError, sessionOpenerFromInvocation, timeoutMs, isNotionFileUploadTool, summarizeResult, toolAuditMetadata, toolDiscoveryScopes, type ToolGatewayDescriptor, type ExecuteGatewayToolInput } from "./tool-gateway-helpers.js";
import type { promptInjectionPreventionService } from "./prompt-injection-prevention.js";

export type GovernedRemoteToolContext = {
  connection: any;
  entry: any;
  sourceTemplateKey: string | null;
  grant?: any;
};

type Ctx = {
  approvedManagedArgumentsRemainCurrent: (...args: any[]) => Promise<any>;
  assertCurrentGatewayIssuer: (...args: any[]) => Promise<any>;
  assertGatewayTokenAction: (...args: any[]) => Promise<any>;
  assertReviewedToolAccess: (...args: any[]) => Promise<any>;
  checkManagedGitHubWriteReachability: (...args: any[]) => Promise<any>;
  connectedRemoteApprovalSnapshot: (...args: any[]) => Promise<any>;
  db: Db;
  decidedContextFor: (...args: any[]) => any;
  elicitationRetryMatches: (...args: any[]) => Promise<any>;
  executeBuiltinTool: (...args: any[]) => Promise<any>;
  executeLocalStdioTool: (...args: any[]) => Promise<any>;
  executePluginConnectionTool: (...args: any[]) => Promise<any>;
  executeRemoteHttpTool: (...args: any[]) => Promise<any>;
  executeVirtualSearchTools: (...args: any[]) => Promise<any>;
  expireApprovedActionForManagedArgumentDrift: (...args: any[]) => Promise<any>;
  findToolForSession: (...args: any[]) => Promise<any>;
  getActiveSession: (...args: any[]) => Promise<any>;
  injectionPrevention: ReturnType<typeof promptInjectionPreventionService>;
  isOnDemandRemoteTool: (...args: any[]) => any;
  markApprovedActionFailed: (...args: any[]) => Promise<any>;
  markMcpTaskDelivered: (...args: any[]) => Promise<any>;
  mcpTaskArgumentsIdentity: (...args: any[]) => any;
  mcpTaskForKeyedRetry: (...args: any[]) => Promise<any>;
  mcpTasksEnabled: (...args: any[]) => Promise<any>;
  options: any;
  pluginToolDispatcher: any;
  policyErrorStatus: (...args: any[]) => any;
  policyInputForTool: (...args: any[]) => any;
  policyService: any;
  recordToolInvocation: (...args: any[]) => Promise<any>;
  redactedMcpResultMeta: (...args: any[]) => Promise<any>;
  reflectToolActionInteractionLifecycle: (...args: any[]) => Promise<any>;
  replayMatchingAgentAction: (...args: any[]) => Promise<any>;
  requestApprovalForRecordedToolCall: (...args: any[]) => Promise<any>;
  resolveConnectedRemoteTool: (...args: any[]) => Promise<any>;
  resolveConnectionGrant: (...args: any[]) => Promise<any>;
  resolveGovernedToolCall: (...args: any[]) => Promise<any>;
  resultClassifier: (...args: any[]) => any;
  runWithTimeout: (...args: any[]) => Promise<any>;
  verifyRunTool: (...args: any[]) => Promise<any>;
  virtualRunToolInput: (...args: any[]) => any;
  writeAudit: (...args: any[]) => Promise<any>;
  writeToolCallEvent: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayExecuteMethods(ctx: Ctx) {
  const { approvedManagedArgumentsRemainCurrent, assertCurrentGatewayIssuer, assertGatewayTokenAction, assertReviewedToolAccess, checkManagedGitHubWriteReachability, connectedRemoteApprovalSnapshot, db, decidedContextFor, elicitationRetryMatches, executeBuiltinTool, executeLocalStdioTool, executePluginConnectionTool, executeRemoteHttpTool, executeVirtualSearchTools, expireApprovedActionForManagedArgumentDrift, findToolForSession, getActiveSession, injectionPrevention, isOnDemandRemoteTool, markApprovedActionFailed, markMcpTaskDelivered, mcpTaskArgumentsIdentity, mcpTaskForKeyedRetry, mcpTasksEnabled, options, pluginToolDispatcher, policyErrorStatus, policyInputForTool, policyService, recordToolInvocation, redactedMcpResultMeta, reflectToolActionInteractionLifecycle, replayMatchingAgentAction, requestApprovalForRecordedToolCall, resolveConnectedRemoteTool, resolveConnectionGrant, resolveGovernedToolCall, resultClassifier, runWithTimeout, verifyRunTool, virtualRunToolInput, writeAudit, writeToolCallEvent } = ctx;
  return {
    async executeTool(input: ExecuteGatewayToolInput) {
      const session = input.runTarget ? await toolDiscoveryScopes.exit(() => getActiveSession(input.sessionToken)) : await getActiveSession(input.sessionToken, {
        gatewayId: input.gatewayId ?? null,
        gatewayPublicId: input.gatewayPublicId ?? null,
        protocolMethod: "tools/call",
        callerHeaders: input.callerHeaders,
      });
      await assertGatewayTokenAction(session, "tools/call");
      let invocationId = String(randomUUID());
      const startedAt = Date.now();

      // A retry carries the signed originating operation, even if steering has
      // since accepted instructions from someone else in this same run.
      if (input.approvedActionRequestId) {
        const [request] = await db
          .select()
          .from(toolActionRequests)
          .where(
            and(
              eq(toolActionRequests.id, input.approvedActionRequestId),
              eq(toolActionRequests.companyId, session.companyId),
            ),
          );
        const [invocation] = request
          ? await db
              .select()
              .from(toolInvocations)
              .where(
                and(
                  eq(toolInvocations.id, request.invocationId),
                  eq(toolInvocations.companyId, session.companyId),
                  eq(toolInvocations.runId, session.runId!),
                  eq(toolInvocations.agentId, session.agentId!),
                ),
              )
          : [];
        const payload =
          request && invocation
            ? readSignedToolArgumentsPayload({
                signedArguments: request.signedArguments,
                invocationId: invocation.id,
                toolName: invocation.toolName,
                signingSecret: options.toolActionSigningSecret,
              })
            : null;
        if (payload?.identityContextId) {
          const [origin] = await db
            .select()
            .from(runIdentityContexts)
            .where(
              and(
                eq(runIdentityContexts.id, payload.identityContextId),
                eq(runIdentityContexts.companyId, session.companyId),
                eq(runIdentityContexts.runId, session.runId!),
                eq(runIdentityContexts.status, "accepted"),
              ),
            );
          if (!origin)
            throw new ToolGatewayHttpError(
              409,
              "Approved action identity is unavailable",
              "identity_context_unavailable",
            );
          session.identityContextId = origin.id;
          session.responsibleUserId =
            origin.cause === "company_default"
              ? null
              : origin.responsibleUserId;
        }
      }
      let tool: ToolGatewayDescriptor;
      let runDigest: string | undefined;
      if (input.runTarget) {
        try {
          const { tool: verifiedTool, digest, referencedCatalogEntryId } = await verifyRunTool(session, input.runTarget, input.signal, input);
          runDigest = digest;
          const required = verifiedTool.requiredInstructions;
          if (required && !deliveredConnectionInstructions(input.runTarget.deliveredInstructions ?? "", required)) {
            throw new ToolGatewayHttpError(409, "Continue with updated connection instructions before calling this action.",
              "connection_instructions_changed", { digest: hashToolValue(required) });
          }
          if (input.tool !== undefined && verifiedTool.name !== input.tool) {
            throw new RunToolUnavailable(referencedCatalogEntryId, "name_mismatch");
          }
          tool = await findToolForSession(session, verifiedTool.name, verifiedTool);
          input.runTarget.onResolved?.(tool);
          if (tool.connectionId !== verifiedTool.connectionId || tool.catalogEntryId !== verifiedTool.catalogEntryId) {
            throw new RunToolUnavailable(referencedCatalogEntryId, "binding_mismatch");
          }
        } catch (error) {
          if (error instanceof ToolGatewayHttpError) await writeAudit({
            session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
            action: "tool_gateway.call_denied", details: { decision: "deny", reasonCode: error.reasonCode },
            accessAuditOnly: error instanceof RunToolUnavailable ? error.auditDetails() : undefined,
          });
          throw error;
        }
      } else {
        tool = await findToolForSession(session, input.tool);
      }
      if (tool.providerType === "paperclip_slack_chat") {
        const definition = SLACK_TOOLS.find(t => t.name === tool.upstreamToolName);
        const args = definition?.schema.parse(input.parameters ?? {}) as Record<string, unknown> | undefined;
        if (!args) throw new ToolGatewayHttpError(403, "Unknown Slack operation", "slack_task_required");
        if (typeof args.idempotencyKey === "string") {
          const key = `slack:${tool.connectionId}:${session.issueId}:${session.responsibleUserId}:${args.idempotencyKey}`;
          const [prior] = await db.select().from(toolInvocations).where(and(eq(toolInvocations.companyId, session.companyId), eq(toolInvocations.idempotencyKey, key)));
          const currentHash = toolRequestIdentityHash(args, options.toolActionSigningSecret);
          if (prior && (prior.toolName !== tool.name || prior.argumentsHash !== currentHash)) throw new ToolGatewayHttpError(409, "Idempotency key belongs to a different Slack operation", "slack_idempotency_conflict");
          input = { ...input, idempotencyKey: key };
        }
      }
      if (tool.providerType === "paperclip_microsoft_teams_chat") {
        const definition = MICROSOFT_TEAMS_TOOLS.find(t => t.name === tool.upstreamToolName);
        const args = definition?.schema.parse(input.parameters ?? {}) as Record<string, unknown> | undefined;
        if (!args) throw new ToolGatewayHttpError(403, "Unknown Microsoft Teams operation", "teams_task_required");
        if (typeof args.idempotencyKey === "string") {
          const key = `teams:${tool.connectionId}:${session.issueId}:${session.responsibleUserId}:${args.idempotencyKey}`;
          const [prior] = await db.select().from(toolInvocations).where(and(eq(toolInvocations.companyId, session.companyId), eq(toolInvocations.idempotencyKey, key)));
          const currentHash = toolRequestIdentityHash(args, options.toolActionSigningSecret);
          if (prior && (prior.toolName !== tool.name || prior.argumentsHash !== currentHash)) throw new ToolGatewayHttpError(409, "Idempotency key belongs to a different Microsoft Teams operation", "teams_idempotency_conflict");
          input = { ...input, idempotencyKey: key };
        }
      }
      let virtualToolName: string | null = null;
      let requestedParameters: unknown = input.parameters ?? {};

      if (
        tool.name === "search_tools" &&
        tool.providerType === "paperclip_virtual"
      ) {
        const argumentValidation = await validateToolContent({
          value: requestedParameters,
          direction: "arguments",
          sensitiveMode: "redact",
          promptInjectionMode: "ignore",
        });
        const result = await executeVirtualSearchTools(
          session,
          requestedParameters,
        );
        const resultValidation = await validateToolContent({
          value: result, direction: "result", sensitiveMode: "redact",
          promptInjectionMode: "block", classifier: resultClassifier(session, tool, null, { signal: input.signal }),
        }).catch(async (error: unknown) => {
          if (error instanceof ToolContentValidationError) {
            await writeToolCallEvent({ session, eventType: "call_failed", outcome: "failure", toolName: tool.name,
              reasonCode: error.reasonCode, tool, detectorMetadata: error.detectorMetadata, metadata: { findings: error.findings } });
            await writeAudit({ session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
              action: "tool_gateway.call_failed", details: { tool: tool.name, reasonCode: error.reasonCode, promptInjection: error.detectorMetadata } });
            throw new ToolGatewayHttpError(422, error.message, error.reasonCode, { findings: error.findings });
          }
          throw error;
        });
        const [invocation] = await db
          .insert(toolInvocations)
          .values({
            companyId: session.companyId,
            actorType:
              session.actorType ?? (session.agentId ? "agent" : "system"),
            actorId:
              session.actorId ??
              session.agentId ??
              session.gatewayTokenId ??
              session.companyId,
            agentId: session.agentId,
            issueId: session.issueId,
            runId: session.runId,
            providerType: "paperclip_virtual",
            upstreamToolName: "search_tools",
            riskLevel: "read",
            toolName: "search_tools",
            argumentsHash: argumentValidation.summary.sha256 ?? null,
            argumentsSummary: argumentValidation.summary,
            policyDecision: "allow",
            matchedPolicyIds: [],
            approvalState: "not_required",
            status: "succeeded",
            resultHash: resultValidation.summary.sha256 ?? null,
            resultSummary: resultValidation.summary,
            resultSizeBytes: resultValidation.summary.sizeBytes ?? null,
            startedAt: new Date(),
            completedAt: new Date(),
          })
          .returning();
        if (resultValidation.detectorMetadata?.invocationId) await injectionPrevention.linkToolInvocation(
          session.companyId, resultValidation.detectorMetadata.invocationId, invocation.id);
        await writeToolCallEvent({
          invocationId: invocation.id,
          session,
          eventType: "call_completed",
          outcome: "success",
          toolName: "search_tools",
          policyDecision: "allow",
          reasonCode: "virtual_tool_completed",
          argumentsSummary: argumentValidation.summary,
          resultSummary: resultValidation.summary,
          detectorMetadata: resultValidation.detectorMetadata,
          metadata: { virtualToolName: "search_tools" },
          tool,
        });
        await writeAudit({
          session,
          companyId: session.companyId,
          agentId: session.agentId,
          runId: session.runId,
          issueId: session.issueId,
          action: "tool_gateway.call_completed",
          details: {
            invocationId: invocation.id,
            decision: "allow",
            reasonCode: "virtual_tool_completed",
            tool: "search_tools",
            virtualToolName: "search_tools",
            durationMs: Date.now() - startedAt,
            argumentsSummary: argumentValidation.summary,
            result: summarizeResult(resultValidation.auditValue),
            resultSummary: resultValidation.summary,
            promptInjection: resultValidation.detectorMetadata,
          },
        });
        return {
          invocationId: invocation.id,
          status: "completed" as const,
          tool: "search_tools",
          result: resultValidation.value,
        };
      }

      if (
        tool.name === "run_tool" &&
        tool.providerType === "paperclip_virtual"
      ) {
        const { targetToolName, targetParameters } =
          virtualRunToolInput(requestedParameters);
        const targetTool = await findToolForSession(session, targetToolName);
        if (!isOnDemandRemoteTool(targetTool)) {
          throw new ToolGatewayHttpError(
            404,
            `Tool "${targetToolName}" not found`,
            "tool_not_found",
            { tool: targetToolName },
          );
        }
        virtualToolName = "run_tool";
        tool = targetTool;
        requestedParameters = targetParameters;
      }

      // Managed provider arguments are part of the governed call, not a
      // transport decoration. Project them before hashing, policy evaluation,
      // approval signing, previews, and audit summaries. Approved retries
      // re-project only for a compatibility comparison and dispatch the
      // already-reviewed signed payload unchanged.
      let governedRemote: GovernedRemoteToolContext | null = null;
      if (!input.approvedActionRequestId) {
        const governed = await resolveGovernedToolCall(
          session,
          tool,
          requestedParameters,
        );
        requestedParameters = governed.parameters;
        governedRemote = governed.remote;
      }

      const argumentValidation = await validateToolContent({
        value: requestedParameters,
        direction: "arguments",
        sensitiveMode: "redact",
        promptInjectionMode: "ignore",
      });
      let recoveredGitHubPublication: { content: string; data: unknown } | undefined;
      /** A keyed retry collecting its provider task (MCP Tasks); it may only attach to that task. */
      let retryingMcpTaskRecordId: string | null = null;
      let effectiveParameters: unknown = requestedParameters;
      let effectiveArgumentsSummary = argumentValidation.summary;

      if (session.runId && session.issueId && tool.connectionId && tool.risk !== "read" &&
          // This owner has an exact publication receipt/reconciliation protocol.
          !(tool.providerType === "paperclip_github_chat" &&
            (GITHUB_DURABLE_PUBLICATION_TOOLS as readonly string[]).includes(tool.upstreamToolName ?? ""))) {
        const unresolved = await unresolvedRecoveryToolInvocation(db, {
          companyId: session.companyId, issueId: session.issueId, runId: session.runId,
          connectionId: tool.connectionId, toolName: tool.name, risk: tool.risk,
        });
        if (unresolved) throw new ToolGatewayHttpError(409,
          "A previous operation has an unconfirmed outcome. Reconcile it before repeating this operation; reads and independent work remain available.",
          "recovery_effect_outcome_unresolved", { invocationId: unresolved });
      }

      const decisionInput = policyInputForTool({
        session,
        tool,
        parameters: effectiveParameters,
        idempotencyKey: input.idempotencyKey,
        consumeRateLimit: true,
      });
      const readKey = input.runTarget && !input.approvedActionRequestId && !decisionInput.request.sideEffecting ? input.idempotencyKey : null;
      const readHash = readKey ? toolRequestIdentityHash(effectiveParameters, options.toolActionSigningSecret) : null;
      const matchesRequest = (prior: typeof toolInvocations.$inferSelect) =>
        prior.agentId === session.agentId && prior.runId === session.runId && prior.issueId === session.issueId &&
        prior.actorType === decisionInput.actor.actorType && prior.actorId === decisionInput.actor.actorId &&
        prior.gatewayId === null && sessionOpenerFromInvocation(prior) === null &&
        prior.connectionId === tool.connectionId && prior.catalogEntryId === tool.catalogEntryId &&
        prior.policyExplanation?.runOperationDigest === runDigest &&
        prior.toolName === tool.name && (readHash
          ? prior.policyExplanation?.runReadRequestHash === readHash
          : prior.argumentsHash === toolRequestIdentityHash(effectiveParameters, options.toolActionSigningSecret));
      const previous = readKey ? await policyService.findInvocationByKey(session.companyId, readKey) : null;
      const completedRead = previous?.status === "succeeded" && matchesRequest(previous) ? previous : null;
      if (!input.approvedActionRequestId) {
        const replay = await replayMatchingAgentAction({
          runDigest,
          idempotencyKey: input.idempotencyKey,
          session,
          toolName: tool.name,
          argumentsHash: readHash ?? toolRequestIdentityHash(requestedParameters, options.toolActionSigningSecret),
          parameters: requestedParameters,
        });
        const pendingTeamsUploadStage =
          replay?.matched &&
          tool.providerType === "paperclip_microsoft_teams_chat" &&
          tool.upstreamToolName === "teams_upload_file" &&
          session.agentId &&
          session.runId &&
          session.issueId
            ? await hasPendingMicrosoftTeamsUploadStage(
                db,
                {
                  companyId: session.companyId,
                  agentId: session.agentId,
                  runId: session.runId,
                  issueId: session.issueId,
                  endpointId: String(asRecord(tool.providerMetadata)?.endpointId ?? ""),
                  identityContextId: session.identityContextId,
                },
                replay.invocationId,
              )
            : false;
        if (replay?.matched && !pendingTeamsUploadStage) {
          let replayResult: unknown = replay.result;
          const publication = tool.providerType === "paperclip_github_chat" && (GITHUB_DURABLE_PUBLICATION_TOOLS as readonly string[]).includes(tool.upstreamToolName ?? "");
          if (input.runTarget || publication) {
            await assertReviewedToolAccess(session, tool, effectiveParameters, {
              sharedRateDecision: completedRead?.id === replay.invocationId ? completedRead : undefined,
            });
          }
          if (publication) {
            const receipt = await githubChatReviewService(db).readPublicationReceipt(session, tool.upstreamToolName ?? "", effectiveParameters, replay.invocationId);
            if (receipt) {
              // Revalidate the recovered receipt, without mutating the completed
              // invocation or executing its external write again.
              try {
                const validation = await validateToolContent({ value: { content: JSON.stringify(receipt), data: receipt },
                  direction: "result", sensitiveMode: "redact", promptInjectionMode: "block", classifier: resultClassifier(session, tool, replay.invocationId, { signal: input.signal }) });
                replayResult = validation.value;
                await writeToolCallEvent({ invocationId: replay.invocationId, session, eventType: "call_completed", outcome: "success",
                  toolName: tool.name, reasonCode: "receipt_revalidated", tool, detectorMetadata: validation.detectorMetadata, metadata: { replay: true } });
                await writeAudit({ session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
                  action: "tool_gateway.call_completed", details: { invocationId: replay.invocationId, replay: true, promptInjection: validation.detectorMetadata } });
              } catch (error) {
                if (error instanceof ToolContentValidationError) {
                  await writeToolCallEvent({ invocationId: replay.invocationId, session, eventType: "call_failed", outcome: "failure",
                    toolName: tool.name, reasonCode: error.reasonCode, tool, detectorMetadata: error.detectorMetadata, metadata: { replay: true, findings: error.findings } });
                  await writeAudit({ session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
                    action: "tool_gateway.call_failed", details: { invocationId: replay.invocationId, replay: true, reasonCode: error.reasonCode, promptInjection: error.detectorMetadata } });
                  throw new ToolGatewayHttpError(422, error.message, error.reasonCode, { findings: error.findings });
                }
                throw error;
              }
            }
          }
          return {
            invocationId: replay.invocationId,
            status: "replayed" as const,
            tool: virtualToolName ?? tool.name,
            targetTool: virtualToolName ? tool.name : undefined,
            result: replayResult,
          };
        }
      }

      if (input.approvedActionRequestId) {
        let [actionRequest] = await db
          .select()
          .from(toolActionRequests)
          .where(eq(toolActionRequests.id, input.approvedActionRequestId))
          .limit(1);
        if (!actionRequest || actionRequest.companyId !== session.companyId) {
          throw new ToolGatewayHttpError(
            404,
            "Tool action request not found",
            "action_request_not_found",
          );
        }
        const [storedInvocation] = await db
          .select()
          .from(toolInvocations)
          .where(eq(toolInvocations.id, actionRequest.invocationId))
          .limit(1);
        if (
          !storedInvocation ||
          storedInvocation.companyId !== session.companyId
        ) {
          throw new ToolGatewayHttpError(
            404,
            "Tool invocation not found",
            "invocation_not_found",
          );
        }
        const requestingActor = policyInputForTool({ session, tool }).actor;
        if (
          actionRequest.issueId !== session.issueId ||
          storedInvocation.issueId !== session.issueId ||
          storedInvocation.agentId !== session.agentId ||
          storedInvocation.runId !== session.runId ||
          actionRequest.requestedByAgentId !== (requestingActor.actorType === "agent" ? requestingActor.actorId : null)
        ) {
          throw new ToolGatewayHttpError(
            403,
            "Approved action request is not scoped to this gateway session",
            "action_scope_mismatch",
          );
        }
        if (!actionRequest.issueId || !actionRequest.interactionId) {
          throw new ToolGatewayHttpError(
            403,
            "Approved action request is missing issue scope",
            "action_scope_mismatch",
          );
        }
        const actionIssueId: string = actionRequest.issueId;
        const [linkedInteraction] = await db
          .select({
            id: issueThreadInteractions.id,
            issueId: issueThreadInteractions.issueId,
            companyId: issueThreadInteractions.companyId,
          })
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.id, actionRequest.interactionId),
              eq(issueThreadInteractions.companyId, session.companyId),
              eq(issueThreadInteractions.issueId, actionIssueId),
            ),
          )
          .limit(1);
        if (!linkedInteraction) {
          throw new ToolGatewayHttpError(
            403,
            "Approved action request is not linked to its originating interaction",
            "action_scope_mismatch",
          );
        }
        if (storedInvocation.toolName !== tool.name || (runDigest && storedInvocation.policyExplanation?.runOperationDigest !== runDigest)) {
          throw new ToolGatewayHttpError(
            409,
            "Approved action request is for a different tool",
            "action_tool_mismatch",
          );
        }
        if (
          actionRequest.expiresAt &&
          actionRequest.expiresAt.getTime() <= Date.now()
        ) {
          const expiredAt = new Date();
          const [expired] = await writeToolReviewChange(db, actionRequest.companyId, tx => tx
            .update(toolActionRequests)
            .set({
              status: "expired",
              resolvedAt: expiredAt,
              updatedAt: expiredAt,
            })
            .where(
              and(
                eq(toolActionRequests.id, actionRequest.id),
                inArray(toolActionRequests.status, ["pending", "approved"]),
              ),
            )
            .returning({ id: toolActionRequests.id }));
          if (expired) {
            await reflectToolActionInteractionLifecycle({
              actionRequestId: expired.id,
              status: "expired",
            });
          }
          throw new ToolGatewayHttpError(
            409,
            "Tool action request approval has expired",
            "action_expired",
          );
        }
        if (actionRequest.status === "pending" && actionRequest.interactionId) {
          const [interaction] = await db
            .select({
              status: issueThreadInteractions.status,
              kind: issueThreadInteractions.kind,
              resolvedByAgentId: issueThreadInteractions.resolvedByAgentId,
              resolvedByUserId: issueThreadInteractions.resolvedByUserId,
              resolvedAt: issueThreadInteractions.resolvedAt,
            })
            .from(issueThreadInteractions)
            .where(
              and(
                eq(issueThreadInteractions.id, actionRequest.interactionId),
                eq(issueThreadInteractions.companyId, session.companyId),
                eq(issueThreadInteractions.issueId, actionIssueId),
              ),
            )
            .limit(1);
          if (
            interaction?.kind === "request_confirmation" &&
            interaction.status === "accepted"
          ) {
            const [approved] = await writeToolReviewChange(db, actionRequest.companyId, tx => tx
              .update(toolActionRequests)
              .set({
                status: "approved",
                resolvedByAgentId: interaction.resolvedByAgentId ?? null,
                resolvedByUserId: interaction.resolvedByUserId ?? null,
                decidedByAgentId: interaction.resolvedByAgentId ?? null,
                decidedByUserId: interaction.resolvedByUserId ?? null,
                decidedAt: interaction.resolvedAt ?? new Date(),
                resolvedAt: interaction.resolvedAt ?? new Date(),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(toolActionRequests.id, actionRequest.id),
                  eq(toolActionRequests.status, "pending"),
                ),
              )
              .returning());
            if (!approved) {
              throw new ToolGatewayHttpError(
                409,
                "Tool action request has already been resolved",
                "action_already_resolved",
              );
            }
            actionRequest = approved;
            await reflectToolActionInteractionLifecycle({
              actionRequestId: approved.id,
              status: "approved",
            });
            await writeToolCallEvent({
              invocationId: storedInvocation.id,
              actionRequestId: actionRequest.id,
              session,
              eventType: "approval_resolved",
              outcome: "success",
              toolName: tool.name,
              policyDecision: "require_approval",
              reasonCode: "interaction_accepted",
              metadata: {
                actionRequestId: actionRequest.id,
                interactionId: actionRequest.interactionId,
              },
              tool,
            });
          }
        }
        if (actionRequest.status !== "approved") {
          throw new ToolGatewayHttpError(
            409,
            "Tool action request is not approved or was already consumed",
            "action_not_approved",
          );
        }
        if (actionRequest.approvalId) {
          const [formalApproval] = await db
            .select({ status: approvals.status })
            .from(approvals)
            .where(
              and(
                eq(approvals.id, actionRequest.approvalId),
                eq(approvals.companyId, session.companyId),
              ),
            )
            .limit(1);
          if (!formalApproval || formalApproval.status !== "approved") {
            throw new ToolGatewayHttpError(
              409,
              "Tool action request requires formal approval before execution",
              "formal_approval_required",
              { approvalId: actionRequest.approvalId },
            );
          }
        }
        const signedPayload = readSignedToolArgumentsPayload({
          signedArguments: actionRequest.signedArguments,
          invocationId: storedInvocation.id,
          toolName: storedInvocation.toolName,
          signingSecret: options.toolActionSigningSecret,
        });
        if (!signedPayload) {
          throw new ToolGatewayHttpError(
            409,
            "Approved tool action arguments signature is invalid",
            "signed_arguments_invalid",
          );
        }
        if (signedPayload.executionOnApprove !== true) {
          const error = new ToolGatewayHttpError(
            409,
            "This approval predates execute-on-approve and must remain inert",
            "legacy_approved_action_inert",
          );
          await options.beforeLegacyApprovedActionClaim?.();
          const claimedAt = new Date();
          const [claimed] = await writeToolReviewChange(db, actionRequest.companyId, tx => tx
            .update(toolActionRequests)
            .set({
              status: "executing",
              resolvedByAgentId: session.agentId,
              updatedAt: claimedAt,
            })
            .where(
              and(
                eq(toolActionRequests.id, actionRequest.id),
                eq(toolActionRequests.status, "approved"),
              ),
            )
            .returning());
          if (!claimed) {
            throw new ToolGatewayHttpError(
              409,
              "Tool action request was already consumed",
              "action_already_consumed",
            );
          }
          await reflectToolActionInteractionLifecycle({
            actionRequestId: claimed.id,
            status: "executing",
          });
          await markApprovedActionFailed({
            actionRequestId: claimed.id,
            invocationId: storedInvocation.id,
            claimUpdatedAt: claimed.updatedAt,
            expectedInvocationStatus: "awaiting_approval",
            error,
          });
          throw error;
        }
        const liveApprovalSnapshot = await connectedRemoteApprovalSnapshot(
          session,
          tool,
        );
        if (
          !approvalSnapshotsMatch(
            signedPayload.approvalSnapshot,
            liveApprovalSnapshot,
          )
        ) {
          throw new ToolGatewayHttpError(
            409,
            approvalTargetChangeMessage(signedPayload.approvalSnapshot, liveApprovalSnapshot),
            "approved_tool_target_changed",
            {
              invocationId: storedInvocation.id,
              actionRequestId: actionRequest.id,
              tool: tool.name,
            },
          );
        }
        const storedParameters = signedPayload.arguments;
        const storedArgumentValidation = await validateToolContent({
          value: storedParameters,
          direction: "arguments",
          sensitiveMode: "redact",
          promptInjectionMode: "ignore",
        });
        const storedCanonical = canonicalToolArguments(storedParameters);
        if (
          ![
            toolRequestIdentityHash(storedParameters, options.toolActionSigningSecret),
            summarizeToolValue(storedParameters).sha256,
          ].includes(actionRequest.canonicalArgumentsHash) ||
          !verifyToolArgumentsSignature({
            signedArguments: actionRequest.signedArguments,
            invocationId: storedInvocation.id,
            toolName: storedInvocation.toolName,
            canonicalArguments: storedCanonical,
            approvalSnapshot: signedPayload.approvalSnapshot,
            executionOnApprove: signedPayload.executionOnApprove,
            identityContextId: signedPayload.identityContextId,
            signingSecret: options.toolActionSigningSecret,
          })
        ) {
          throw new ToolGatewayHttpError(
            409,
            "Approved tool action arguments do not match reviewed hash",
            "signed_arguments_mismatch",
          );
        }
        if (
          !(await approvedManagedArgumentsRemainCurrent(
            session,
            tool,
            storedParameters,
          ))
        ) {
          throw await expireApprovedActionForManagedArgumentDrift({
            companyId: actionRequest.companyId,
            actionRequestId: actionRequest.id,
            invocationId: storedInvocation.id,
            toolName: storedInvocation.toolName,
          });
        }
        if (input.runTarget) await assertReviewedToolAccess(session, tool, storedParameters, { admittedInvocationId: storedInvocation.id });
        const claimedAt = new Date();
        const [claimed] = await writeToolReviewChange(db, actionRequest.companyId, tx => tx
          .update(toolActionRequests)
          .set({
            status: "executing",
            resolvedByAgentId: session.agentId,
            updatedAt: claimedAt,
          })
          .where(
            and(
              eq(toolActionRequests.id, actionRequest.id),
              eq(toolActionRequests.status, "approved"),
            ),
          )
          .returning());
        if (!claimed) {
          throw new ToolGatewayHttpError(
            409,
            "Tool action request was already consumed",
            "action_already_consumed",
          );
        }
        await reflectToolActionInteractionLifecycle({
          actionRequestId: claimed.id,
          status: "executing",
        });
        invocationId = storedInvocation.id as typeof invocationId;
        effectiveParameters = storedParameters;
        effectiveArgumentsSummary = storedArgumentValidation.summary;
        await db
          .update(toolInvocations)
          .set({
            status: "executing",
            approvalState: "approved",
            startedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(toolInvocations.id, invocationId));
      } else {
        const savedRead = completedRead?.policyDecision === "allow" ? completedRead : null;
        const teamsGatewayBinding = session.agentId && session.runId && session.issueId
          ? { companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId, endpointId: String(asRecord(tool.providerMetadata)?.endpointId ?? ""), identityContextId: session.identityContextId }
          : null;
        const teamsUploadKey = typeof asRecord(effectiveParameters)?.idempotencyKey === "string"
          ? String(asRecord(effectiveParameters)?.idempotencyKey)
          : input.idempotencyKey ?? null;
        const priorPendingTeamsUpload = !savedRead && tool.providerType === "paperclip_microsoft_teams_chat" && tool.upstreamToolName === "teams_upload_file" && teamsGatewayBinding && teamsUploadKey
          ? await findPendingMicrosoftTeamsUploadInvocation(db, teamsGatewayBinding, teamsUploadKey)
          : null;
        const savedTeamsPendingUpload =
          priorPendingTeamsUpload &&
          (priorPendingTeamsUpload.policyDecision === "allow" ||
            (priorPendingTeamsUpload.policyDecision === "require_approval" && priorPendingTeamsUpload.approvalState === "approved")) &&
          priorPendingTeamsUpload.actorType === decisionInput.actor.actorType &&
          priorPendingTeamsUpload.actorId === decisionInput.actor.actorId &&
          priorPendingTeamsUpload.gatewayId === (decisionInput.runContext?.gatewayId ?? null) &&
          (sessionOpenerFromInvocation(priorPendingTeamsUpload) ?? null) === (decisionInput.runContext?.sessionOpenedByUserId ?? null) &&
          priorPendingTeamsUpload.connectionId === tool.connectionId &&
          priorPendingTeamsUpload.catalogEntryId === tool.catalogEntryId &&
          priorPendingTeamsUpload.policyExplanation?.runOperationDigest === runDigest &&
          priorPendingTeamsUpload.toolName === tool.name &&
          priorPendingTeamsUpload.argumentsHash === toolRequestIdentityHash(effectiveParameters, options.toolActionSigningSecret) &&
          (input.idempotencyKey
            ? priorPendingTeamsUpload.idempotencyKey === input.idempotencyKey ||
              (Boolean(decisionInput.runContext?.sessionOpenedByUserId) &&
                Boolean(priorPendingTeamsUpload.idempotencyKey?.startsWith(`${input.idempotencyKey}:opened_by:`)))
            : !priorPendingTeamsUpload.idempotencyKey || priorPendingTeamsUpload.idempotencyKey.startsWith("side_effect:"))
            ? priorPendingTeamsUpload
            : null;
        if (savedRead) decisionInput.consumeRateLimit = false;
        const decided = decidedContextFor(decisionInput);
        let accessDecision = await policyService.decide(decisionInput, {
          sharedRateDecision: savedRead ?? savedTeamsPendingUpload ?? undefined,
          captureContext: decided.captureContext,
        });
        if (readHash) {
          accessDecision.policyExplanation = { ...accessDecision.policyExplanation, runReadRequestHash: readHash };
        }
        if (runDigest) {
          accessDecision.policyExplanation = { ...accessDecision.policyExplanation, runOperationDigest: runDigest,
            ...(tool.requiredInstructions && { runGuidanceDigest: hashToolValue(tool.requiredInstructions) }),
          };
        }
        if (session.createdByUserId) {
          accessDecision = { ...accessDecision, policyExplanation: { ...accessDecision.policyExplanation, sessionOpenedByUserId: session.createdByUserId } };
        }
        if (accessDecision.allowed && tool.providerType === "paperclip_slack_chat" && SLACK_TOOLS.some(t => t.name === tool.upstreamToolName && t.risk === "approval")) {
          accessDecision = { ...accessDecision, allowed: false, decision: "require_approval", reasonCode: "requires_approval_policy", explanation: "Slack destructive actions, channel creation and invitations require approval." };
        }
        if (accessDecision.allowed && tool.providerType === "paperclip_microsoft_teams_chat" && MICROSOFT_TEAMS_TOOLS.some(t => t.name === tool.upstreamToolName && t.risk === "approval")) {
          accessDecision = { ...accessDecision, allowed: false, decision: "require_approval", reasonCode: "requires_approval_policy", explanation: "Deleting Microsoft Teams bot messages requires approval." };
        }
        const unreachableGitHubTarget = accessDecision.decision === "require_approval" && tool.risk !== "read"
          ? await checkManagedGitHubWriteReachability(session, governedRemote, effectiveParameters)
          : null;
        if (unreachableGitHubTarget) {
          accessDecision = {
            ...accessDecision,
            allowed: false,
            decision: "deny",
            reasonCode: "github_repo_outside_app_installations",
            explanation: unreachableGitHubTarget.message,
          };
        }
        const recorded = savedRead ? { invocation: savedRead, replayed: true, actionRequest: null } : await recordToolInvocation(
          decisionInput,
          accessDecision,
          {
            ...(accessDecision.reasonCode === "github_repo_outside_app_installations" ? { claimIdempotencyKey: false } : {}),
            decidedContext: decided.context,
          },
        );
        await policyService.writeAudit(decisionInput, accessDecision, undefined, decided.context);
        invocationId = recorded.invocation.id;
        if (
          savedTeamsPendingUpload?.id === recorded.invocation.id &&
          (Array.isArray(accessDecision.policyExplanation?.consumedRateAdmissions) ||
            Array.isArray(accessDecision.policyExplanation?.delegatedCallerConsumedRateAdmissions))
        ) {
          const nextPolicyExplanation = {
            ...(recorded.invocation.policyExplanation ?? {}),
            ...(Array.isArray(accessDecision.policyExplanation?.consumedRateAdmissions)
              ? { consumedRateAdmissions: accessDecision.policyExplanation.consumedRateAdmissions }
              : {}),
            ...(Array.isArray(accessDecision.policyExplanation?.delegatedCallerConsumedRateAdmissions)
              ? { delegatedCallerConsumedRateAdmissions: accessDecision.policyExplanation.delegatedCallerConsumedRateAdmissions }
              : {}),
          };
          await db
            .update(toolInvocations)
            .set({ policyExplanation: nextPolicyExplanation, updatedAt: new Date() })
            .where(eq(toolInvocations.id, recorded.invocation.id));
          recorded.invocation.policyExplanation = nextPolicyExplanation;
        }
        const approvedPendingTeamsUploadReplay =
          savedTeamsPendingUpload?.id === recorded.invocation.id &&
          accessDecision.decision === "require_approval" &&
          recorded.invocation.approvalState === "approved";
        if (recorded.replayed && input.runTarget) {
          if (!accessDecision.allowed && !approvedPendingTeamsUploadReplay) {
            throw new ToolGatewayHttpError(policyErrorStatus(accessDecision), accessDecision.explanation, accessDecision.reasonCode);
          }
          if (!matchesRequest(recorded.invocation)) {
            throw new ToolGatewayHttpError(409, "Idempotency key belongs to another request", "run_tool_idempotency_conflict");
          }
        }
        const retryCandidate = recorded.replayed && !savedRead;
        const retryingSlackRateLimit = retryCandidate && accessDecision.allowed && tool.providerType === "paperclip_slack_chat" && session.agentId && session.runId && session.issueId
          ? await claimSlackRateLimitRetry(db, { companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId, endpointId: String(asRecord(tool.providerMetadata)?.endpointId ?? ""), identityContextId: session.identityContextId }, invocationId)
          : false;
        const retryingMicrosoftTeamsRateLimit = retryCandidate && accessDecision.allowed && tool.providerType === "paperclip_microsoft_teams_chat" && teamsGatewayBinding
          ? await claimMicrosoftTeamsRateLimitRetry(db, teamsGatewayBinding, invocationId)
          : false;
        const teamsPendingUploadReplay = retryCandidate && !retryingMicrosoftTeamsRateLimit && tool.providerType === "paperclip_microsoft_teams_chat" && tool.upstreamToolName === "teams_upload_file" && teamsGatewayBinding
          ? await hasPendingMicrosoftTeamsUploadStage(db, teamsGatewayBinding, invocationId)
          : false;
        const teamsPendingUploadPolicyAllowed = accessDecision.allowed || (
          accessDecision.decision === "require_approval" &&
          recorded.invocation.approvalState === "approved" &&
          recorded.invocation.runId === session.runId &&
          recorded.invocation.agentId === session.agentId &&
          recorded.invocation.issueId === session.issueId
        );
        const retryingMicrosoftTeamsPendingUpload = teamsPendingUploadReplay && teamsPendingUploadPolicyAllowed && teamsGatewayBinding
          ? await claimMicrosoftTeamsPendingUploadRetry(db, teamsGatewayBinding, invocationId)
          : false;
        const retryingChatRateLimit = retryingSlackRateLimit || retryingMicrosoftTeamsRateLimit || retryingMicrosoftTeamsPendingUpload;
        const gitHubPublicationReplay = retryCandidate &&
          tool.providerType === "paperclip_github_chat" &&
          (tool.upstreamToolName === "begin_review" ||
            (GITHUB_DURABLE_PUBLICATION_TOOLS as readonly string[]).includes(tool.upstreamToolName ?? "")) &&
          recorded.invocation.approvalState === "not_required";
        const gitHubReplayPolicyAllowed = accessDecision.allowed;
        const gitHubReplayBindingMatches =
          recorded.invocation.agentId === session.agentId && recorded.invocation.runId === session.runId &&
          recorded.invocation.issueId === session.issueId && recorded.invocation.connectionId === tool.connectionId &&
          recorded.invocation.toolName === tool.name &&
          ["authorized", "executing", "succeeded", "failed", "timed_out"].includes(recorded.invocation.status);
        if (gitHubPublicationReplay && gitHubReplayPolicyAllowed && !gitHubReplayBindingMatches)
          throw new ToolGatewayHttpError(409, "Idempotency key belongs to a different GitHub publication", "github_idempotency_conflict");
        const retryingGitHubPublication = gitHubPublicationReplay && accessDecision.allowed &&
          recorded.invocation.approvalState === "not_required" && gitHubReplayBindingMatches;
        // A keyed retry of a call whose provider task is still undelivered
        // runs again so it attaches to the task; it never sends tools/call twice.
        retryingMcpTaskRecordId = retryCandidate && accessDecision.allowed && !retryingChatRateLimit && !retryingGitHubPublication
          && recorded.invocation.agentId === session.agentId && await mcpTasksEnabled()
          ? await mcpTaskForKeyedRetry(session.companyId, recorded.invocation, {
              connectionId: tool.connectionId ?? null, argumentsIdentity: mcpTaskArgumentsIdentity(effectiveParameters),
              callerHeaders: input.callerHeaders,
            })
          : null;
        // The same call repeated after the app asked a person a question runs
        // again: it carries the answers back, or waits again without the app.
        // An explicit key may name a different request: only the same tool
        // and arguments as the saved question round run again.
        const retryingElicitation = retryCandidate && accessDecision.allowed && !retryingChatRateLimit && !retryingGitHubPublication
          && !retryingMcpTaskRecordId && recorded.invocation.agentId === session.agentId
          // Whatever the last attempt ended with (a failed send records its
          // own error), a matching unsent round means the answer still has
          // to reach the app.
          && await elicitationRetryMatches(session.companyId, recorded.invocation.id, tool.name, effectiveParameters);
        const retryingMcpTask = Boolean(retryingMcpTaskRecordId) || retryingElicitation;
        if (retryingGitHubPublication) {
          // Invocation hashes describe shortened audit previews. The durable
          // publication checks the complete saved request and current authority.
          let receipt;
          try {
            receipt = await githubChatReviewService(db).readPublicationReceipt(
              session, tool.upstreamToolName!, effectiveParameters, invocationId,
            );
          } catch (error) {
            if (error instanceof HttpError && error.status === 409)
              throw new ToolGatewayHttpError(409, error.message, "github_idempotency_conflict");
            throw error;
          }
          if (receipt) {
            recoveredGitHubPublication = { content: JSON.stringify(receipt), data: receipt };
          } else {
            const canRepeatPreflight = tool.upstreamToolName === "begin_review" ||
              (recorded.invocation.status !== "succeeded" && !recorded.invocation.resultHash);
            const exactRequest = recorded.invocation.argumentsHash ===
              toolRequestIdentityHash(effectiveParameters, options.toolActionSigningSecret);
            if (!canRepeatPreflight || !exactRequest)
              throw new ToolGatewayHttpError(409, "The saved GitHub publication is not available yet", "github_publication_unavailable");
          }
        }
        if (recorded.replayed && !retryingChatRateLimit && !retryingGitHubPublication && !retryingMcpTask) {
          if (gitHubPublicationReplay && !gitHubReplayPolicyAllowed)
            throw new ToolGatewayHttpError(policyErrorStatus(accessDecision), accessDecision.explanation, accessDecision.reasonCode);
          if (teamsPendingUploadReplay && !teamsPendingUploadPolicyAllowed)
            throw new ToolGatewayHttpError(policyErrorStatus(accessDecision), accessDecision.explanation, accessDecision.reasonCode);
          if (recorded.invocation.status !== "succeeded") {
            const priorCode = recorded.invocation.errorCode ?? "idempotent_replay_not_completed";
            const priorMessage = recorded.invocation.errorMessage
              ?? "A previous invocation with this idempotency key did not complete.";
            await writeAudit({
              session,
              companyId: session.companyId,
              agentId: session.agentId,
              runId: session.runId,
              issueId: session.issueId,
              action: "tool_gateway.call_failed",
              details: {
                invocationId,
                decision: "deny",
                reasonCode: priorCode,
                tool: tool.name,
                ...toolAuditMetadata(tool),
                replayed: true,
                priorStatus: recorded.invocation.status,
              },
            });
            throw new ToolGatewayHttpError(
              recorded.invocation.status === "executing" ? 409 : 422,
              priorMessage,
              priorCode,
              { invocationId, replayed: true, priorStatus: recorded.invocation.status },
            );
          }
          await writeAudit({
            session,
            companyId: session.companyId,
            agentId: session.agentId,
            runId: session.runId,
            issueId: session.issueId,
            action: "tool_gateway.call_completed",
            details: {
              invocationId,
              decision: "allow",
              reasonCode: "idempotent_replay",
              tool: tool.name,
              ...toolAuditMetadata(tool),
              replayed: true,
            },
          });
          return {
            invocationId,
            status: "replayed" as const,
            tool: tool.name,
            result: recorded.invocation.resultSummary ?? null,
          };
        }
        if (accessDecision.decision === "require_approval" && !retryingMicrosoftTeamsPendingUpload) {
          await requestApprovalForRecordedToolCall({
            invocation: recorded.invocation,
            actionRequest: recorded.actionRequest,
            session,
            tool,
            parameters: effectiveParameters,
            argumentsSummary: argumentValidation.summary,
            policyDecision: accessDecision,
          });
        }
        if (!accessDecision.allowed && !retryingMicrosoftTeamsPendingUpload) {
          // recordInvocation inserted this row already terminal (denied or
          // rate_limited), so this is its only completion boundary.
          void emitConnectionInvoked(db, invocationId);
          await writeAudit({
            session,
            companyId: session.companyId,
            agentId: session.agentId,
            runId: session.runId,
            issueId: session.issueId,
            action: "tool_gateway.call_denied",
            details: {
              invocationId,
              decision: accessDecision.decision,
              reasonCode: accessDecision.reasonCode,
              matchedPolicyIds: accessDecision.matchedPolicyIds,
              tool: tool.name,
              virtualToolName,
              targetToolName: virtualToolName ? tool.name : undefined,
              ...toolAuditMetadata(tool),
              argumentsSummary: effectiveArgumentsSummary,
              rateLimitState: accessDecision.rateLimitState ?? null,
            },
          });
          throw new ToolGatewayHttpError(
            policyErrorStatus(accessDecision),
            accessDecision.explanation,
            accessDecision.reasonCode,
            {
              invocationId,
              tool: tool.name,
              decision: accessDecision.decision,
              matchedPolicyIds: accessDecision.matchedPolicyIds,
              rateLimitState: accessDecision.rateLimitState ?? null,
            },
          );
        }
        const [started] = await db
          .update(toolInvocations)
          .set({
            status: "executing",
            ...(retryingChatRateLimit || retryingGitHubPublication || retryingMcpTask ? { errorCode: null, errorMessage: null, completedAt: null } : {}),
            executionRunId: session.runId ?? null,
            startedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(and(
            eq(toolInvocations.id, invocationId),
            recorded.replayed
              ? sql`coalesce(${toolInvocations.resultSummary}->>'contentDeletedAt', ${toolInvocations.argumentsSummary}->>'contentDeletedAt') is null`
              : undefined,
          ))
          .returning({ id: toolInvocations.id });
        if (!started) {
          throw new ToolGatewayHttpError(
            409,
            "The saved data of this call was deleted, so it cannot continue. Call the tool again with a new idempotency key to start over.",
            "tool_call_content_deleted",
            { invocationId, tool: tool.name },
          );
        }
      }

      await writeAudit({
        session,
        companyId: session.companyId,
        agentId: session.agentId,
        runId: session.runId,
        issueId: session.issueId,
        action: "tool_gateway.call_allowed",
        details: {
          invocationId,
          decision: input.approvedActionRequestId ? "approved" : "allow",
          reasonCode: input.approvedActionRequestId
            ? "approved_action_request"
            : "profile_allows_tool",
          tool: tool.name,
          virtualToolName,
          targetToolName: virtualToolName ? tool.name : undefined,
          ...toolAuditMetadata(tool),
          argumentsSummary: effectiveArgumentsSummary,
        },
      });

      try {
        await assertCurrentGatewayIssuer(session, tool, effectiveParameters, invocationId, !!input.approvedActionRequestId);
        const executionTimeoutMs = timeoutMs(input.timeoutMs, tool);
        if (
          tool.providerType === "paperclip_plugin" &&
          (!session.agentId || !session.runId)
        ) {
          throw new ToolGatewayHttpError(
            403,
            "Plugin tools require an agent run context",
            "agent_context_required",
          );
        }
        const connectedMcpExecution =
          (tool.providerType === "mcp_remote_http" || tool.providerType === "provider_rest")
            ? await executeRemoteHttpTool(
                session,
                tool,
                effectiveParameters,
                executionTimeoutMs,
                invocationId,
                input.callerHeaders,
                input.timeoutMs === undefined,
                {
                  // Approved actions keep their run's attribution, not its lifetime.
                  run: session.runId && !input.approvedActionRequestId
                    ? adapterExecutionControls.get(session.runId)?.controller.signal : undefined,
                  caller: input.signal,
                  attachToTaskRecordId: retryingMcpTaskRecordId,
                },
              )
            : tool.providerType === "mcp_local_stdio"
              ? await executeLocalStdioTool(
                  session,
                  tool,
                  effectiveParameters,
                  executionTimeoutMs,
                  input.timeoutMs === undefined,
                  invocationId,
                )
              : null;
        const result = recoveredGitHubPublication ?? (connectedMcpExecution
          ? connectedMcpExecution.result
          : tool.providerType === "paperclip_plugin_connection"
            ? await executePluginConnectionTool(session, tool, effectiveParameters, input.timeoutMs)
          : tool.providerType === "paperclip_plugin"
            ? await runWithTimeout(
                pluginToolDispatcher!.executeTool(
                  tool.name,
                  effectiveParameters,
                  {
                    agentId: session.agentId!,
                    runId: session.runId!,
                    companyId: session.companyId,
                    projectId: session.projectId ?? "",
                  },
                ),
                executionTimeoutMs,
              )
            : await runWithTimeout(
                executeBuiltinTool(session, tool, effectiveParameters, invocationId),
                executionTimeoutMs,
              ));

        const resultValidation = await validateToolContent({
          value: result,
          direction: "result",
          sensitiveMode: "redact",
          promptInjectionMode: "block", classifier: resultClassifier(session, tool, invocationId, { approvedAction: Boolean(input.approvedActionRequestId), signal: input.signal }),
          preserveNotionUploadGrant: isNotionFileUploadTool(tool, connectedMcpExecution?.sourceTemplateKey),
        });
        const completedAt = new Date();
        const validatedMcpResult = connectedMcpExecution || tool.providerType === "paperclip_plugin_connection"
          ? asRecord(resultValidation.value)
          : null;
        if (validatedMcpResult?.error) {
          const githubCode = isGitHubAccessErrorCode(validatedMcpResult.errorCode) ? validatedMcpResult.errorCode : null;
          throw new ToolGatewayHttpError(
            githubCode ? 403 : 502,
            toolResultErrorMessage(validatedMcpResult, connectedMcpExecution?.failureInstructions),
            githubCode ?? "tool_error",
            { execution: connectedMcpExecution?.execution, ...connectedToolErrorDetails(connectedMcpExecution, validatedMcpResult) },
          );
        }
        await db
          .update(toolInvocations)
          .set({
            status: "succeeded",
            resultHash: resultValidation.summary.sha256 ?? null,
            resultSummary: resultValidation.summary,
            resultSizeBytes: resultValidation.summary.sizeBytes ?? null,
            completedAt,
            updatedAt: completedAt,
          })
          .where(eq(toolInvocations.id, invocationId));
        // A provider task's result is now recorded; only now is it delivered.
        await markMcpTaskDelivered(session.companyId, invocationId);
        if (input.approvedActionRequestId) {
          const actionRequestId = input.approvedActionRequestId;
          const [executedRequest] = await writeToolReviewChange(db, session.companyId, tx => tx
            .update(toolActionRequests)
            .set({
              status: "executed",
              resolvedAt: completedAt,
              updatedAt: completedAt,
            })
            .where(
              and(
                eq(toolActionRequests.id, actionRequestId),
                eq(toolActionRequests.status, "executing"),
              ),
            )
            .returning({ id: toolActionRequests.id }));
          if (executedRequest) {
            await reflectToolActionInteractionLifecycle({
              actionRequestId: executedRequest.id,
              status: "executed",
            });
          }
        }
        await writeToolCallEvent({
          invocationId,
          actionRequestId: input.approvedActionRequestId ?? null,
          session,
          eventType: "call_completed",
          outcome: "success",
          toolName: tool.name,
          policyDecision: input.approvedActionRequestId ? "allow" : "allow",
          reasonCode: "tool_completed",
          argumentsSummary: effectiveArgumentsSummary,
          resultSummary: resultValidation.summary,
          detectorMetadata: resultValidation.detectorMetadata,
          metadata: {
            ...(virtualToolName
              ? { virtualToolName, targetToolName: tool.name }
              : {}),
            ...(connectedMcpExecution?.headerSummary
              ? { headerSummary: connectedMcpExecution.headerSummary }
              : {}),
            ...(connectedMcpExecution
              ? { execution: connectedMcpExecution.execution }
              : {}),
          },
          tool,
        });

        await writeAudit({
          session,
          companyId: session.companyId,
          agentId: session.agentId,
          runId: session.runId,
          issueId: session.issueId,
          action: "tool_gateway.call_completed",
          details: {
            invocationId,
            decision: "allow",
            reasonCode: "tool_completed",
            tool: tool.name,
            virtualToolName,
            targetToolName: virtualToolName ? tool.name : undefined,
            ...toolAuditMetadata(tool),
            durationMs: Date.now() - startedAt,
            argumentsSummary: effectiveArgumentsSummary,
            result: summarizeResult(resultValidation.auditValue),
            resultSummary: resultValidation.summary,
            promptInjection: resultValidation.detectorMetadata,
            headerSummary: connectedMcpExecution?.headerSummary ?? undefined,
            execution: connectedMcpExecution?.execution ?? undefined,
          },
        });
        // After the bookkeeping above: a throw there is caught below, overwrites
        // the row to failed, and emits — an earlier success emit would make one
        // execution report both outcomes.
        void emitConnectionInvoked(db, invocationId);
        if (connectedMcpExecution && tool.risk === "read") {
          await recordMcpAppView(db, {
            session,
            tool,
            invocationId,
            toolInput: argumentValidation.value,
            result: resultValidation.auditValue,
            resultMeta: await redactedMcpResultMeta(connectedMcpExecution.result),
          });
        }
        return {
          invocationId,
          status: "completed" as const,
          tool: virtualToolName ?? tool.name,
          targetTool: virtualToolName ? tool.name : undefined,
          result: resultValidation.value,
        };
      } catch (err) {
        const normalizedError =
          err instanceof ToolRuntimeSupervisorError
            ? new ToolGatewayHttpError(
                err.status,
                err.message,
                err.reasonCode,
                err.details,
              )
            : err;
        const status =
          normalizedError instanceof ToolGatewayHttpError
            ? normalizedError.status
            : 502;
        const reasonCode =
          normalizedError instanceof ToolContentValidationError
            ? normalizedError.reasonCode
            : normalizedError instanceof ToolGatewayHttpError
              ? normalizedError.reasonCode
              : "tool_execution_failed";
        const isRuntimeDeferred =
          status === 429 &&
          (reasonCode === "runtime_capacity_unavailable" ||
            reasonCode === "runtime_restart_backoff" ||
            reasonCode === "runtime_restart_suppressed");
        const isDeferred = status === 504 || isRuntimeDeferred;
        const message =
          normalizedError instanceof Error
            ? normalizedError.message
            : String(normalizedError);
        if (reasonCode === "elicitation_required") {
          throw normalizedError;
        }
        const completedAt = new Date();
        await db
          .update(toolInvocations)
          .set({
            status:
              status === 504
                ? "timed_out"
                : status === 429
                  ? "rate_limited"
                  : "failed",
            errorCode: reasonCode,
            errorMessage: message,
            completedAt,
            updatedAt: completedAt,
          })
          .where(eq(toolInvocations.id, invocationId));
        void emitConnectionInvoked(db, invocationId);
        if (input.approvedActionRequestId) {
          const actionRequestId = input.approvedActionRequestId;
          const [failedRequest] = await writeToolReviewChange(db, session.companyId, tx => tx
            .update(toolActionRequests)
            .set({
              status: "failed",
              resolvedAt: completedAt,
              updatedAt: completedAt,
            })
            .where(
              and(
                eq(toolActionRequests.id, actionRequestId),
                eq(toolActionRequests.status, "executing"),
              ),
            )
            .returning({ id: toolActionRequests.id }));
          if (failedRequest) {
            await reflectToolActionInteractionLifecycle({
              actionRequestId: failedRequest.id,
              status: "failed",
              errorCode: reasonCode,
              errorMessage: message,
            });
          }
        }
        await writeToolCallEvent({
          invocationId,
          actionRequestId: input.approvedActionRequestId ?? null,
          session,
          eventType: status === 504 ? "call_failed" : "call_failed",
          outcome: status === 504 ? "timeout" : "failure",
          toolName: tool.name,
          policyDecision: isDeferred ? "defer_runtime" : "deny",
          reasonCode,
          ...failedCallEventError(normalizedError, reasonCode),
          argumentsSummary: effectiveArgumentsSummary,
          metadata: {
            ...(virtualToolName
              ? { virtualToolName, targetToolName: tool.name }
              : {}),
            ...(normalizedError instanceof ToolContentValidationError
              ? { findings: normalizedError.findings, promptInjection: normalizedError.detectorMetadata }
              : {}),
            ...(executionAuditFromError(normalizedError)
              ? { execution: executionAuditFromError(normalizedError) }
              : {}),
          },
          tool,
        });
        await writeAudit({
          session,
          companyId: session.companyId,
          agentId: session.agentId,
          runId: session.runId,
          issueId: session.issueId,
          action: isDeferred
            ? "tool_gateway.call_deferred"
            : "tool_gateway.call_failed",
          details: {
            invocationId,
            decision: isDeferred ? "defer_runtime" : "deny",
            reasonCode,
            tool: tool.name,
            virtualToolName,
            targetToolName: virtualToolName ? tool.name : undefined,
            ...toolAuditMetadata(tool),
            argumentsSummary: effectiveArgumentsSummary,
            durationMs: Date.now() - startedAt,
            error: message,
            ...(normalizedError instanceof ToolContentValidationError ? { promptInjection: normalizedError.detectorMetadata } : {}),
            ...(executionAuditFromError(normalizedError)
              ? { execution: executionAuditFromError(normalizedError) }
              : {}),
          },
        });
        if (normalizedError instanceof ToolContentValidationError) {
          throw new ToolGatewayHttpError(422, message, reasonCode, {
            findings: normalizedError.findings,
          });
        }
        throw normalizedError;
      }
    },
  };
}
