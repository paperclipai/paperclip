import type { Db } from "@paperclipai/db";
import { googleConnectionIdsAmong, SUPPORT_SESSION_GOOGLE_DATA_CODE, supportSessionGoogleDataRestricted } from "./cloud-support-session.js";
import { approvalSnapshotsMatch, approvalTargetChangeMessage } from "./tool-approval-target.js";
import { isToolApprovalConnectionError, toolApprovalConnectionCanResume, TOOL_APPROVAL_CONNECTION_REQUIRED } from "./tool-approval-connection.js";
import { notifyApprovalWork } from "./approval-work-notifications.js";
import { resolvableApprovalStatuses } from "../lib/approval-records.js";
import { writeToolReviewChange } from "./tool-review-work-notifications.js";
import { logger } from "../middleware/logger.js";
import { and, eq } from "drizzle-orm";
import { approvals, issueThreadInteractions, issues, toolActionRequests, toolInvocations } from "@paperclipai/db";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { commitToolActionReview } from "./tool-action-review.js";
import { readSignedToolArgumentsPayload, summarizeToolValue, toolRequestIdentityHash } from "./tool-content-guards.js";
import { DEFAULT_SESSION_TTL_MS, ToolGatewayHttpError, sessionOpenerFromInvocation, type ToolGatewaySession } from "./tool-gateway-helpers.js";

type Ctx = {
  actionRequestResolution: (...args: any[]) => Promise<any>;
  assertHumanMayActOnToolReview: (...args: any[]) => Promise<any>;
  assertHumanMayResolveFormalApproval: (...args: any[]) => Promise<any>;
  connectedRemoteApprovalSnapshot: (...args: any[]) => Promise<any>;
  db: Db;
  executeApprovedAgentInvocation: (...args: any[]) => Promise<any>;
  findApprovedTool: (...args: any[]) => Promise<any>;
  isTestOriginInvocation: (...args: any[]) => any;
  options: any;
  policyInputForTool: (...args: any[]) => any;
  policyService: any;
  reflectToolActionInteractionLifecycle: (...args: any[]) => Promise<any>;
  restoreApprovedActionIdentity: (...args: any[]) => Promise<any>;
  runApprovedTestInvocation: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayActionReviewMethods(ctx: Ctx) {
  const { actionRequestResolution, assertHumanMayActOnToolReview, assertHumanMayResolveFormalApproval, connectedRemoteApprovalSnapshot, db, executeApprovedAgentInvocation, findApprovedTool, isTestOriginInvocation, options, policyInputForTool, policyService, reflectToolActionInteractionLifecycle, restoreApprovedActionIdentity, runApprovedTestInvocation } = ctx;
  return {
    async approveActionRequest(input: {
      companyId: string;
      recoveringApprovedReview?: boolean;
      rememberAction?: boolean;
      issueId?: string;
      interactionId?: string;
      actionRequestId: string;
      /** `supportSession`: a Paperclip support session, which never runs Google Workspace calls. */
      actor: {
        agentId?: string | null;
        userId?: string | null;
        supportSession?: boolean;
        canApproveFormalApproval?: boolean;
      };
    }) {
      if (input.actor.agentId)
        throw new ToolGatewayHttpError(
          403,
          "Only a human can resolve a tool review",
          "human_review_required",
        );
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
      if (!input.recoveringApprovedReview) await assertHumanMayActOnToolReview(actionRequest, input.actor.userId);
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
      if (input.actor.supportSession && (await googleConnectionIdsAmong(db, input.companyId, [invocation.connectionId])).size > 0) {
        throw new ToolGatewayHttpError(
          403,
          supportSessionGoogleDataRestricted().message,
          SUPPORT_SESSION_GOOGLE_DATA_CODE,
        );
      }
      if (input.issueId !== undefined || input.interactionId !== undefined) {
        if (
          !input.issueId ||
          !input.interactionId ||
          actionRequest.issueId !== input.issueId ||
          actionRequest.interactionId !== input.interactionId ||
          invocation.issueId !== input.issueId
        ) {
          throw new ToolGatewayHttpError(
            409,
            "Tool action request does not belong to this interaction",
            "action_context_mismatch",
          );
        }
        const [originatingInteraction] = await db
          .select({ id: issueThreadInteractions.id })
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.id, input.interactionId),
              eq(issueThreadInteractions.companyId, input.companyId),
              eq(issueThreadInteractions.issueId, input.issueId),
            ),
          )
          .limit(1);
        if (!originatingInteraction) {
          throw new ToolGatewayHttpError(
            409,
            "Tool action request does not belong to this interaction",
            "action_context_mismatch",
          );
        }
      }
      if (
        ["executing", "executed", "failed"].includes(actionRequest.status) &&
        actionRequest.decidedAt
      ) {
        await options.onToolActionSettled?.(actionRequest.id);
        return actionRequestResolution(actionRequest);
      }
      if (
        actionRequest.status !== "pending" &&
        actionRequest.status !== "approved"
      ) {
        throw new ToolGatewayHttpError(
          409,
          "Tool action request is no longer pending",
          "action_not_pending",
        );
      }
      let signedPayload: ReturnType<typeof readSignedToolArgumentsPayload> =
        null;
      try {
        signedPayload = readSignedToolArgumentsPayload({
          signedArguments: actionRequest.signedArguments,
          invocationId: invocation.id,
          toolName: invocation.toolName,
          signingSecret: options.toolActionSigningSecret,
        });
      } catch {
        signedPayload = null;
      }
      if (!signedPayload) {
        if (actionRequest.status === "pending") {
          await writeToolReviewChange(db, actionRequest.companyId, tx => tx
            .update(toolActionRequests)
            .set({
              status: "cancelled",
              resolvedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(toolActionRequests.id, actionRequest.id),
                eq(toolActionRequests.status, "pending"),
              ),
            ));
        }
        await reflectToolActionInteractionLifecycle({
          actionRequestId: actionRequest.id,
          status: "cancelled",
        });
        throw new ToolGatewayHttpError(
          409,
          "Tool action request is no longer approvable; refresh the review queue",
          "action_request_invalidated",
        );
      }
      if (actionRequest.approvalId) {
        const [formalApproval] = await db
          .select({
            id: approvals.id,
            status: approvals.status,
            type: approvals.type,
            requestedByAgentId: approvals.requestedByAgentId,
          })
          .from(approvals)
          .where(
            and(
              eq(approvals.id, actionRequest.approvalId),
              eq(approvals.companyId, input.companyId),
            ),
          )
          .limit(1);
        if (!formalApproval) {
          throw new ToolGatewayHttpError(
            409,
            "Tool action request requires formal approval before execution",
            "formal_approval_required",
            { approvalId: actionRequest.approvalId },
          );
        }
        if (formalApproval.status !== "approved") {
          if (input.recoveringApprovedReview) {
            throw new ToolGatewayHttpError(
              409,
              "Tool action request requires formal approval before execution",
              "formal_approval_required",
              { approvalId: actionRequest.approvalId },
            );
          }
          if (!(resolvableApprovalStatuses as readonly string[]).includes(formalApproval.status)) {
            throw new ToolGatewayHttpError(
              409,
              "Linked formal approval is no longer approvable",
              "formal_approval_unavailable",
              { approvalId: actionRequest.approvalId, approvalStatus: formalApproval.status },
            );
          }
          await assertHumanMayResolveFormalApproval({
            companyId: input.companyId,
            actor: input.actor,
          });
          if (actionRequest.status === "approved") {
            const now = new Date();
            const userId = input.actor.userId!;
            const publications: ActivityPublication[] = [];
            const applied = await db.transaction(async (tx) => {
              const [locked] = await tx
                .select()
                .from(approvals)
                .where(
                  and(
                    eq(approvals.id, formalApproval.id),
                    eq(approvals.companyId, input.companyId),
                  ),
                )
                .for("update");
              if (!locked) return "missing" as const;
              if (locked.status === "approved") return "already_approved" as const;
              if (!(resolvableApprovalStatuses as readonly string[]).includes(locked.status)) {
                return "unavailable" as const;
              }
              await notifyApprovalWork(tx, input.companyId, { approvalId: locked.id });
              await tx
                .update(approvals)
                .set({
                  status: "approved",
                  decidedByUserId: userId,
                  decisionNote: "Approved from tool action review",
                  decidedAt: now,
                  updatedAt: now,
                })
                .where(eq(approvals.id, locked.id));
              await logActivity(
                tx as unknown as Db,
                {
                  companyId: input.companyId,
                  actorType: "user",
                  actorId: userId,
                  action: "approval.approved",
                  entityType: "approval",
                  entityId: locked.id,
                  details: {
                    type: locked.type,
                    requestedByAgentId: locked.requestedByAgentId,
                    actionRequestId: actionRequest.id,
                    issueId: actionRequest.issueId ?? null,
                    source: "tool_action_review",
                  },
                },
                publications,
              );
              return "approved" as const;
            });
            for (const publication of publications) publishActivity(publication);
            if (applied === "missing") {
              throw new ToolGatewayHttpError(
                409,
                "Tool action request requires formal approval before execution",
                "formal_approval_required",
                { approvalId: actionRequest.approvalId },
              );
            }
            if (applied === "unavailable") {
              throw new ToolGatewayHttpError(
                409,
                "Linked formal approval is no longer approvable",
                "formal_approval_unavailable",
                { approvalId: actionRequest.approvalId },
              );
            }
          }
        }
      }
      if (actionRequest.status === "approved") {
        if (invocation.errorCode === TOOL_APPROVAL_CONNECTION_REQUIRED &&
          !await toolApprovalConnectionCanResume(db, invocation.companyId, invocation.connectionId,
            signedPayload.approvalSnapshot, invocation.policyExplanation?.approvalConnectionWait))
          return actionRequest;
        await reflectToolActionInteractionLifecycle({
          actionRequestId: actionRequest.id,
          status: "approved",
        });
        if (isTestOriginInvocation(invocation)) {
          await runApprovedTestInvocation(invocation, signedPayload, actionRequest.id);
          const [settled] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.id, actionRequest.id));
          return actionRequestResolution(settled ?? actionRequest);
        }
        if (signedPayload.executionOnApprove === true) {
          try {
            await executeApprovedAgentInvocation({ actionRequest, invocation });
          } catch {
            // The execution outcome is persisted on the invocation/request and
            // reflected onto the accepted interaction for the continuation wake.
          }
          const [settled] = await db
            .select()
            .from(toolActionRequests)
            .where(eq(toolActionRequests.id, actionRequest.id))
            .limit(1);
          return actionRequestResolution(settled ?? actionRequest);
        }
        return actionRequest;
      }
      if (actionRequest.expiresAt && actionRequest.expiresAt <= new Date())
        throw new ToolGatewayHttpError(
          409,
          "Tool review has expired",
          "action_expired",
        );
      if (
        !isTestOriginInvocation(invocation) &&
        signedPayload.executionOnApprove === true
      ) {
        try {
          const [issue] = await db
            .select()
            .from(issues)
            .where(
              and(
                eq(issues.id, invocation.issueId!),
                eq(issues.companyId, input.companyId),
              ),
            )
            .limit(1);
          if (!issue || issue.status === "done" || issue.status === "cancelled")
            throw new ToolGatewayHttpError(
              409,
              "Task is closed",
              "action_task_closed",
            );
          const session: ToolGatewaySession = {
            id: `review:${actionRequest.id}`,
            token: "",
            companyId: input.companyId,
            agentId: invocation.agentId,
            actorType: "agent",
            actorId: invocation.actorId,
            originatingAgentId: typeof invocation.policyExplanation?.delegatedGatewayIssuer === "string" ? invocation.policyExplanation.delegatedGatewayIssuer : invocation.actorType === "agent" && invocation.gatewayId && !invocation.runId && !invocation.gatewayTokenId ? invocation.actorId : null,
            createdByUserId: sessionOpenerFromInvocation(invocation),
            gatewayId: invocation.gatewayId,
            gatewayPublicId: invocation.gatewayPublicId,
            gatewayTokenId: invocation.gatewayTokenId,
            runId: invocation.runId,
            issueId: issue.id,
            projectId: issue.projectId,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
          };
          await restoreApprovedActionIdentity(
            session,
            signedPayload.identityContextId,
          );
          session.approvedSlackInvocationId = invocation.id;
          const tool = await findApprovedTool(session, invocation);
          const liveApprovalSnapshot = await connectedRemoteApprovalSnapshot(session, tool);
          if (!approvalSnapshotsMatch(signedPayload.approvalSnapshot, liveApprovalSnapshot))
            throw new ToolGatewayHttpError(
              409,
              approvalTargetChangeMessage(signedPayload.approvalSnapshot, liveApprovalSnapshot),
              "approved_tool_target_changed",
            );
          const previewHash = summarizeToolValue(signedPayload.arguments).sha256;
          const access = await policyService.decide(
            policyInputForTool({
              session,
              tool,
              parameters: signedPayload.arguments,
              consumeRateLimit: false,
            }),
            { admittedInvocationId: invocation.id, requiredGatewayAction: "tools/call",
              admittedPreviewHash: [previewHash, toolRequestIdentityHash(signedPayload.arguments, options.toolActionSigningSecret)]
                .includes(actionRequest.canonicalArgumentsHash) ? previewHash : undefined,
            },
          );
          if (!access.allowed && access.decision !== "require_approval")
            throw new ToolGatewayHttpError(
              403,
              access.explanation,
              access.reasonCode,
            );
        } catch (error) {
          // Save the human decision even if the existing authorization needs
          // repair. Dispatch revalidates the signed target after reconnection.
          if (!isToolApprovalConnectionError(error)) throw error;
        }
      }
      const updated = await commitToolActionReview(db, {
        ...input,
        decision: "approved",
      });
      await reflectToolActionInteractionLifecycle({
        actionRequestId: updated.id,
        status: "approved",
      });
      // A test-tab ask-first request has no agent run to carry out the parked
      // call, so approving it is what runs it. Execute against the signed
      // arguments and record the result on the invocation for the live panel.
      if (isTestOriginInvocation(invocation)) {
        await runApprovedTestInvocation(
          { ...invocation, approvalState: "approved" },
          signedPayload,
          updated.id,
        );
      } else if (signedPayload.executionOnApprove === true) {
        try {
          await executeApprovedAgentInvocation({
            actionRequest: updated,
            invocation,
          });
        } catch {
          // Persisted failure is the approval result; accepting the card itself
          // remains successful and the agent wake receives the failure context.
        }
      }
      const [settled] = await db
        .select()
        .from(toolActionRequests)
        .where(eq(toolActionRequests.id, updated.id))
        .limit(1);
      return actionRequestResolution(settled ?? updated);
    },

    async declineActionRequest(input: {
      companyId: string;
      issueId?: string;
      interactionId?: string;
      actionRequestId: string;
      reason?: string;
      actor: {
        agentId?: string | null;
        userId?: string | null;
        canApproveFormalApproval?: boolean;
      };
    }) {
      if (!input.actor.agentId) {
        const [actionRequest] = await db
          .select()
          .from(toolActionRequests)
          .where(and(eq(toolActionRequests.id, input.actionRequestId), eq(toolActionRequests.companyId, input.companyId)))
          .limit(1);
        if (actionRequest) {
          await assertHumanMayActOnToolReview(actionRequest, input.actor.userId);
          if (actionRequest.approvalId) {
            await assertHumanMayResolveFormalApproval({
              companyId: input.companyId,
              actor: input.actor,
            });
          }
        }
      }
      const updated = await commitToolActionReview(db, {
        ...input,
        decision: "rejected",
      });
      await options
        .onToolActionSettled?.(updated.id)
        .catch((error: any) =>
          logger.warn(
            { err: error, actionRequestId: updated.id },
            "Tool review continuation will be retried",
          ),
        );
      return updated;
    },
  };
}
