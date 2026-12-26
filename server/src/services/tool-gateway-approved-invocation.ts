import type { Db } from "@paperclipai/db";
import { approvalSnapshotsMatch, approvalTargetChangeMessage } from "./tool-approval-target.js";
import { isToolApprovalConnectionError, toolApprovalConnectionRevision, TOOL_APPROVAL_CONNECTION_MESSAGE, TOOL_APPROVAL_CONNECTION_REQUIRED } from "./tool-approval-connection.js";
import { releaseToolApproval, startToolInvocation, type ToolApprovalClaim } from "./tool-approval-execution.js";
import { writeToolReviewChange } from "./tool-review-work-notifications.js";
import { isGitHubAccessErrorCode } from "./tool-access/github-access-errors.js";
import { emitConnectionInvoked } from "./connector-telemetry.js";
import { and, eq } from "drizzle-orm";
import { toolActionRequests, toolInvocations } from "@paperclipai/db";
import { canonicalToolArguments, readSignedToolArgumentsPayload, summarizeToolValue, toolRequestIdentityHash, ToolContentValidationError, validateToolContent, verifyToolArgumentsSignature } from "./tool-content-guards.js";
import { DEFAULT_SESSION_TTL_MS, APPROVED_EXECUTION_TIMEOUT_MS, toolResultErrorMessage, failedCallEventError, connectedToolErrorDetails, ToolGatewayHttpError, asRecord, sessionOpenerFromInvocation, timeoutMs, isNotionFileUploadTool, type ToolGatewaySession } from "./tool-gateway-helpers.js";
import type { createToolGatewayRemoteHttpExecutor } from "./tool-gateway-remote-http-executor.js";

type Ctx = {
  approvedManagedArgumentsRemainCurrent: (...args: any[]) => Promise<any>;
  assertCurrentGatewayIssuer: (...args: any[]) => Promise<any>;
  assertIssueOpenForApprovedAction: (...args: any[]) => Promise<any>;
  bindVerifiedApprovalArguments: (...args: any[]) => Promise<any>;
  connectedRemoteApprovalSnapshot: (...args: any[]) => Promise<any>;
  db: Db;
  executeBuiltinTool: (...args: any[]) => Promise<any>;
  executeLocalStdioTool: (...args: any[]) => Promise<any>;
  executePluginConnectionTool: (...args: any[]) => Promise<any>;
  executeRemoteHttpTool: ReturnType<typeof createToolGatewayRemoteHttpExecutor>["executeRemoteHttpTool"];
  expireApprovedActionForManagedArgumentDrift: (...args: any[]) => Promise<any>;
  findApprovedTool: (...args: any[]) => Promise<any>;
  isApprovalPreparationRejection: (...args: any[]) => any;
  isTestOriginInvocation: (...args: any[]) => any;
  markApprovedActionFailed: (...args: any[]) => Promise<any>;
  markMcpTaskDelivered: (...args: any[]) => Promise<any>;
  options: any;
  policyInputForTool: (...args: any[]) => any;
  policyService: any;
  prepareApprovedConnectionAuthorization: (...args: any[]) => Promise<any>;
  reflectToolActionInteractionLifecycle: (...args: any[]) => Promise<any>;
  restoreApprovedActionIdentity: (...args: any[]) => Promise<any>;
  resultClassifier: (...args: any[]) => any;
  resumeApprovedActionForPendingTask: (...args: any[]) => Promise<any>;
  runWithTimeout: (...args: any[]) => Promise<any>;
  storedInvocationResult: (...args: any[]) => any;
  waitForActionRequestExecution: (...args: any[]) => Promise<any>;
  writeToolCallEvent: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayApprovedInvocation(ctx: Ctx) {
  const { approvedManagedArgumentsRemainCurrent, assertCurrentGatewayIssuer, assertIssueOpenForApprovedAction, bindVerifiedApprovalArguments, connectedRemoteApprovalSnapshot, db, executeBuiltinTool, executeLocalStdioTool, executePluginConnectionTool, executeRemoteHttpTool, expireApprovedActionForManagedArgumentDrift, findApprovedTool, isApprovalPreparationRejection, isTestOriginInvocation, markApprovedActionFailed, markMcpTaskDelivered, options, policyInputForTool, policyService, prepareApprovedConnectionAuthorization, reflectToolActionInteractionLifecycle, restoreApprovedActionIdentity, resultClassifier, resumeApprovedActionForPendingTask, runWithTimeout, storedInvocationResult, waitForActionRequestExecution, writeToolCallEvent } = ctx;
  async function executeApprovedAgentInvocation(input: {
    actionRequest: typeof toolActionRequests.$inferSelect;
    invocation: typeof toolInvocations.$inferSelect;
  }) {
    const { actionRequest, invocation } = input;
    if (
      !invocation.agentId ||
      !invocation.issueId ||
      isTestOriginInvocation(invocation)
    ) {
      throw new ToolGatewayHttpError(
        409,
        "Tool action request is not an agent-origin action",
        "action_origin_invalid",
      );
    }

    const [claimed] = await writeToolReviewChange(db, actionRequest.companyId, tx => tx
      .update(toolActionRequests)
      .set({ status: "executing", updatedAt: new Date() })
      .where(
        and(
          eq(toolActionRequests.id, actionRequest.id),
          eq(toolActionRequests.status, "approved"),
        ),
      )
      .returning());
    if (!claimed) {
      const settled = await waitForActionRequestExecution(actionRequest.id);
      const [settledInvocation] = await db
        .select()
        .from(toolInvocations)
        .where(eq(toolInvocations.id, invocation.id))
        .limit(1);
      if (settled?.status === "executed" && settledInvocation) {
        return storedInvocationResult(settledInvocation);
      }
      if (settled?.status === "failed") {
        throw new ToolGatewayHttpError(
          502,
          settledInvocation?.errorMessage ?? "Approved tool action failed",
          settledInvocation?.errorCode ?? "tool_execution_failed",
          { actionRequestId: actionRequest.id, invocationId: invocation.id },
        );
      }
      throw new ToolGatewayHttpError(
        409,
        "Tool action request was already consumed",
        "action_already_consumed",
      );
    }

    const claim: ToolApprovalClaim = {
      actionRequestId: claimed.id, invocationId: invocation.id, claimedAt: claimed.updatedAt,
    };
    const agentId = invocation.agentId;
    let connectionRevision: string | null = null;
    async function prepareExecution() {
      // Terminal-issue expiry revokes pending/approved requests, but a claim that
      // committed just before the issue closed slips past that revocation. Recheck
      // the issue after winning the claim so a governed action never runs external
      // side effects for an issue that is already done or cancelled.
      const issue = await assertIssueOpenForApprovedAction({
        claimed,
        invocation,
      });

      const signedPayload = readSignedToolArgumentsPayload({
        signedArguments: claimed.signedArguments,
        invocationId: invocation.id,
        toolName: invocation.toolName,
        signingSecret: options.toolActionSigningSecret,
      });
      if (!signedPayload) {
        const error = new ToolGatewayHttpError(
          409,
          "Approved tool action arguments signature is invalid",
          "signed_arguments_invalid",
        );
        throw error;
      }
      if (signedPayload.executionOnApprove !== true) {
        const error = new ToolGatewayHttpError(
          409,
          "This approval predates execute-on-approve and must remain inert",
          "legacy_approved_action_inert",
        );
        throw error;
      }
      claim.enforceDeadline = asRecord(signedPayload.approvalSnapshot)?.approvalSnapshotVersion === 2;

      const session: ToolGatewaySession = {
        id: `approved-action:${claimed.id}`,
        token: "",
        companyId: invocation.companyId,
        agentId,
        runId: invocation.runId,
        issueId: invocation.issueId,
        projectId: issue?.projectId ?? null,
        gatewayId: invocation.gatewayId,
        gatewayPublicId: invocation.gatewayPublicId,
        gatewayTokenId: invocation.gatewayTokenId,
        actorType: invocation.actorType as ToolGatewaySession["actorType"],
        actorId: invocation.actorId,
        originatingAgentId: typeof invocation.policyExplanation?.delegatedGatewayIssuer === "string" ? invocation.policyExplanation.delegatedGatewayIssuer : invocation.actorType === "agent" && invocation.gatewayId && !invocation.runId && !invocation.gatewayTokenId ? invocation.actorId : null,
        createdByUserId: sessionOpenerFromInvocation(invocation),
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
      };
      await restoreApprovedActionIdentity(
        session,
        signedPayload.identityContextId,
      );
      session.approvedInvocationId = invocation.id;
      session.approvedSlackInvocationId = invocation.id;
      connectionRevision = await toolApprovalConnectionRevision(db, invocation.companyId,
        invocation.connectionId, signedPayload.approvalSnapshot);
      const tool = await findApprovedTool(session, invocation);
      await prepareApprovedConnectionAuthorization(session, tool, signedPayload.approvalSnapshot);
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
        const error = new ToolGatewayHttpError(
          409,
          approvalTargetChangeMessage(signedPayload.approvalSnapshot, liveApprovalSnapshot),
          "approved_tool_target_changed",
        );
        throw error;
      }
      const parameters = signedPayload.arguments;
      const canonicalArguments = canonicalToolArguments(parameters);
      if (
        ![
          toolRequestIdentityHash(parameters, options.toolActionSigningSecret),
          // Historical approvals used the redacted preview hash. Their signature
          // still binds the complete canonical arguments checked below.
          summarizeToolValue(parameters).sha256,
        ].includes(claimed.canonicalArgumentsHash) ||
        !verifyToolArgumentsSignature({
          signedArguments: claimed.signedArguments,
          invocationId: invocation.id,
          toolName: invocation.toolName,
          canonicalArguments,
          approvalSnapshot: signedPayload.approvalSnapshot,
          executionOnApprove: true,
          identityContextId: signedPayload.identityContextId,
          signingSecret: options.toolActionSigningSecret,
        })
      ) {
        const error = new ToolGatewayHttpError(
          409,
          "Approved tool action arguments do not match reviewed hash",
          "signed_arguments_mismatch",
        );
        throw error;
      }
      const managedArgumentsRemainCurrent =
        await approvedManagedArgumentsRemainCurrent(session, tool, parameters);
      if (!managedArgumentsRemainCurrent) {
        throw await expireApprovedActionForManagedArgumentDrift({
          companyId: claimed.companyId,
          actionRequestId: claimed.id,
          invocationId: invocation.id,
          toolName: invocation.toolName,
          ownsExecutingClaim: true,
        });
      }

      const argumentsSummary = (await validateToolContent({
        value: parameters,
        direction: "arguments",
        sensitiveMode: "redact",
        promptInjectionMode: "ignore",
      })).summary;
      // Validate the signed and managed payload before consuming admission.
      // Historical payload drift belongs to the expiry owner above.
      await bindVerifiedApprovalArguments(invocation, claim, signedPayload.arguments);
      const currentAccess = await policyService.admitInvocation(
        policyInputForTool({
          session,
          tool,
          parameters: signedPayload.arguments,
          consumeRateLimit: false,
        }),
        invocation.id,
        claim,
      );
      if (
        !currentAccess.allowed &&
        currentAccess.decision !== "require_approval"
      )
        throw new ToolGatewayHttpError(
          403,
          currentAccess.explanation,
          currentAccess.reasonCode,
        );
      // Final recheck at the last DB write before dispatch: tool and snapshot
      // resolution above involve network calls, so re-verify the issue is still
      // open now that only the provider call remains. A close that commits after
      // this read has raced an execution that was approved, claimed, and verified
      // while the issue was open; that instant is irreducible for an external
      // side effect gated by DB state (holding a DB lock across a remote provider
      // call is not an option), and the accepted linearization is that the
      // execution wins — its result still lands on the expired card via
      // reflectToolActionInteractionLifecycle.
      await assertIssueOpenForApprovedAction({ claimed, invocation });
      return { session, tool, parameters, argumentsSummary };
    }
    let prepared: Awaited<ReturnType<typeof prepareExecution>>;
    try {
      prepared = await prepareExecution();
    } catch (error) {
      if (connectionRevision !== null && isToolApprovalConnectionError(error)) {
        if (await releaseToolApproval(db, claim, connectionRevision)) {
          await reflectToolActionInteractionLifecycle({ actionRequestId: claimed.id, status: "approved",
            errorCode: TOOL_APPROVAL_CONNECTION_REQUIRED, errorMessage: TOOL_APPROVAL_CONNECTION_MESSAGE });
        }
      } else if (isApprovalPreparationRejection(error)) {
        await markApprovedActionFailed({
          actionRequestId: claimed.id,
          invocationId: invocation.id,
          claimUpdatedAt: claimed.updatedAt,
          expectedInvocationStatus: "awaiting_approval",
          error,
        });
      } else {
        await releaseToolApproval(db, claim);
      }
      throw error;
    }
    const { session, tool, parameters, argumentsSummary } = prepared;

    const startedAt = Date.now();
    // Keep dispatch and outcome persistence outside the preparation retry
    // boundary. Only the still-current claim may record the provider start.
    if (!(await startToolInvocation(db, invocation.id, claim))) {
      throw new ToolGatewayHttpError(409, "Tool action execution claim is no longer current", "action_already_consumed");
    }
    await reflectToolActionInteractionLifecycle({
      actionRequestId: claimed.id,
      status: "executing",
    });

    try {
      await assertCurrentGatewayIssuer(session, tool, parameters, invocation.id, true);
      const executionTimeoutMs = timeoutMs(APPROVED_EXECUTION_TIMEOUT_MS);
      const connectedMcpExecution =
        (tool.providerType === "mcp_remote_http" || tool.providerType === "provider_rest")
          ? await executeRemoteHttpTool(
              session,
              tool,
              parameters,
              executionTimeoutMs,
              invocation.id,
            )
          : tool.providerType === "mcp_local_stdio"
            ? await executeLocalStdioTool(
                session,
                tool,
                parameters,
                executionTimeoutMs,
                false,
                invocation.id,
              )
            : null;
      const result = connectedMcpExecution
        ? connectedMcpExecution.result
        : tool.providerType === "paperclip_plugin_connection"
          ? await executePluginConnectionTool(session, tool, parameters, executionTimeoutMs)
        : tool.providerType !== "paperclip_plugin"
          ? await runWithTimeout(
              executeBuiltinTool(session, tool, parameters, invocation.id),
              executionTimeoutMs,
            )
          : (() => {
              throw new ToolGatewayHttpError(
                409,
                "Plugin actions cannot execute outside their originating run",
                "approved_execution_unsupported",
              );
            })();
      const resultValidation = await validateToolContent({
        value: result,
        direction: "result",
        sensitiveMode: "redact",
        promptInjectionMode: "block", classifier: resultClassifier(session, tool, invocation.id, { approvedAction: true }),
        preserveNotionUploadGrant: isNotionFileUploadTool(tool, connectedMcpExecution?.sourceTemplateKey),
      });
      const resultRecord = asRecord(resultValidation.value);
      if (resultRecord?.error) {
        const githubCode = isGitHubAccessErrorCode(resultRecord.errorCode) ? resultRecord.errorCode : null;
        throw new ToolGatewayHttpError(
          githubCode ? 403 : 502,
          toolResultErrorMessage(resultRecord, connectedMcpExecution?.failureInstructions),
          githubCode ?? "tool_execution_failed",
          connectedToolErrorDetails(connectedMcpExecution, resultRecord),
        );
      }
      const now = new Date();
      await db
        .update(toolInvocations)
        .set({
          status: "succeeded",
          resultHash: resultValidation.summary.sha256 ?? null,
          resultSummary: resultValidation.summary,
          resultSizeBytes: resultValidation.summary.sizeBytes ?? null,
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(toolInvocations.id, invocation.id));
      await markMcpTaskDelivered(invocation.companyId, invocation.id);
      void emitConnectionInvoked(db, invocation.id);
      await writeToolReviewChange(db, claimed.companyId, tx => tx
        .update(toolActionRequests)
        .set({ status: "executed", resolvedAt: now, updatedAt: now })
        .where(eq(toolActionRequests.id, claimed.id)));
      await reflectToolActionInteractionLifecycle({
        actionRequestId: claimed.id,
        status: "executed",
        resultSummary: resultValidation.summary.summary,
      });
      await writeToolCallEvent({
        invocationId: invocation.id,
        actionRequestId: claimed.id,
        session,
        eventType: "call_completed",
        outcome: "success",
        toolName: tool.name,
        policyDecision: "allow",
        reasonCode: "approved_action_executed",
        argumentsSummary,
        resultSummary: resultValidation.summary,
        detectorMetadata: resultValidation.detectorMetadata,
        metadata: {
          durationMs: Date.now() - startedAt,
          timeoutMs: executionTimeoutMs,
        },
        tool,
      });
      return resultValidation.value;
    } catch (error) {
      // The provider is still working on the approved action. Keep the
      // approval: the next execution attaches to the same task instead of
      // asking the person again or starting the work twice.
      if (error instanceof ToolGatewayHttpError && error.reasonCode === "provider_task_pending"
        && await resumeApprovedActionForPendingTask({ actionRequestId: claimed.id, invocationId: invocation.id, claimUpdatedAt: claimed.updatedAt, message: error.message })) {
        throw error;
      }
      // The app asked the person a question: keep the approval, so the
      // repeated call carries the answer instead of failing the action.
      if (error instanceof ToolGatewayHttpError && error.reasonCode === "elicitation_required"
        && await resumeApprovedActionForPendingTask({ actionRequestId: claimed.id, invocationId: invocation.id, claimUpdatedAt: claimed.updatedAt, message: error.message, errorCode: "elicitation_required" })) {
        throw error;
      }
      const { reasonCode } = await markApprovedActionFailed({
        actionRequestId: claimed.id,
        invocationId: invocation.id,
        claimUpdatedAt: claimed.updatedAt,
        expectedInvocationStatus: "executing",
        error,
      });
      await writeToolCallEvent({
        invocationId: invocation.id,
        actionRequestId: claimed.id,
        session,
        eventType: "call_failed",
        outcome: "failure",
        toolName: tool.name,
        policyDecision: "deny",
        reasonCode,
        ...failedCallEventError(error, reasonCode),
        argumentsSummary,
        metadata: { durationMs: Date.now() - startedAt, ...(error instanceof ToolContentValidationError ? { promptInjection: error.detectorMetadata, findings: error.findings } : {}) },
        tool,
      });
      throw error;
    }
  }
  return { executeApprovedAgentInvocation };
}
