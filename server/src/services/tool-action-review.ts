import { notifyApprovalWork } from "./approval-work-notifications.js";
import { notifyChatRunMilestones } from "./chat-run-milestone-notifications.js";
import { notifyToolReviewChange } from "./tool-review-work-notifications.js";
import { notifyDeliveryWork, DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { and, eq } from "drizzle-orm";
import {
  approvals,
  issues,
  issueThreadInteractions,
  toolActionRequests,
  toolInvocations,
  toolActionDeliveries,
  toolPolicies,
  type Db,
} from "@paperclipai/db";
import { conflict, forbidden, notFound } from "../errors.js";
import { resolvableApprovalStatuses } from "../lib/approval-records.js";
import { assertHumanToolReviewResolution } from "./issue-thread-interaction-resolution.js";
import { emitConnectionInvoked } from "./connector-telemetry.js";
import { toolAccessPolicyService } from "./tool-access-policy.js";
import {
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";

/** The shared transaction for both task and Connections review decisions. */
export async function commitToolActionReview(
  db: Db,
  input: {
    companyId: string;
    actionRequestId: string;
    issueId?: string;
    interactionId?: string;
    decision: "approved" | "rejected";
    rememberAction?: boolean;
    reason?: string;
    prefetchedActionRequest?: typeof toolActionRequests.$inferSelect;
    onTrustRuleCreated?: (policy: typeof toolPolicies.$inferSelect) => void;
    actor: { agentId?: string | null; userId?: string | null };
  },
) {
  if (input.actor.agentId || !input.actor.userId)
    throw forbidden("Only a human can resolve a tool review", { code: "human_review_required" });
  const userId = input.actor.userId;
  const source =
    input.prefetchedActionRequest &&
    input.prefetchedActionRequest.id === input.actionRequestId &&
    input.prefetchedActionRequest.companyId === input.companyId
      ? input.prefetchedActionRequest
      : (
          await db
            .select()
            .from(toolActionRequests)
            .where(
              and(
                eq(toolActionRequests.id, input.actionRequestId),
                eq(toolActionRequests.companyId, input.companyId),
              ),
            )
            .limit(1)
        )[0];
  if (!source) throw notFound("Tool action request not found");
  if ((input.issueId || input.interactionId) && (!input.issueId || !input.interactionId || source.issueId !== input.issueId || source.interactionId !== input.interactionId)) {
    throw conflict("Tool action request does not belong to this interaction");
  }
  const publications: ActivityPublication[] = [];
  let createdTrustRule: typeof toolPolicies.$inferSelect | null = null;
  const result = await db.transaction(async (tx) => {
    const [issue] = source.issueId
      ? await tx
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.id, source.issueId),
              eq(issues.companyId, input.companyId),
            ),
          )
          .for("update")
      : [];
    const [interaction] = source.interactionId
      ? await tx
          .select()
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.id, source.interactionId),
              eq(issueThreadInteractions.companyId, input.companyId),
            ),
          )
          .for("update")
      : [];
    const [current] = await tx
      .select()
      .from(toolActionRequests)
      .where(
        and(
          eq(toolActionRequests.id, source.id),
          eq(toolActionRequests.companyId, input.companyId),
        ),
      )
      .for("update");
    if (!current) throw notFound("Tool action request not found");
    if (current.status !== "pending") {
      if (
        (input.decision === "approved" &&
          ["approved", "executing", "executed", "failed"].includes(
            current.status,
          )) ||
        current.status === input.decision
      )
        return current;
      throw conflict("This review has already been resolved");
    }
    if (
      source.issueId &&
      (!issue || issue.status === "done" || issue.status === "cancelled")
    )
      throw conflict("This task is closed");
    const [invocation] = await tx
      .select()
      .from(toolInvocations)
      .where(
        and(
          eq(toolInvocations.id, current.invocationId),
          eq(toolInvocations.companyId, input.companyId),
        ),
      )
      .limit(1);
    if (
      !invocation ||
      invocation.issueId !== current.issueId ||
      (current.requestedByAgentId &&
        (invocation.actorType === "agent" ? invocation.actorId : invocation.agentId) !== current.requestedByAgentId)
    )
      throw conflict("Tool invocation context does not match");
    if (current.expiresAt && current.expiresAt <= new Date())
      throw conflict("This review has expired");
    if (current.interactionId) {
      const payload = interaction?.payload as {
        toolAction?: { actionRequestId?: string; invocationId?: string };
      } | null;
      if (
        !interaction ||
        interaction.issueId !== current.issueId ||
        payload?.toolAction?.actionRequestId !== current.id ||
        payload.toolAction.invocationId !== current.invocationId
      )
        throw conflict("Tool review context does not match");
      if (!issue) throw conflict("Tool review context does not match");
      assertHumanToolReviewResolution({
        userId,
        issue,
        interaction,
      });
      if (interaction.status !== "pending")
        throw conflict("This review has already been resolved");
    }
    const now = new Date();
    if (current.approvalId) {
      const [formalApproval] = await tx
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.id, current.approvalId),
            eq(approvals.companyId, input.companyId),
          ),
        )
        .for("update");
      if (input.decision === "approved") {
        if (!formalApproval) {
          throw conflict("Tool action request requires formal approval before execution", {
            code: "formal_approval_required",
            approvalId: current.approvalId,
          });
        }
        if (formalApproval.status !== "approved") {
          if (!(resolvableApprovalStatuses as readonly string[]).includes(formalApproval.status)) {
            throw conflict("Linked formal approval is no longer approvable", {
              code: "formal_approval_unavailable",
              approvalId: current.approvalId,
            });
          }
          await notifyApprovalWork(tx, input.companyId, { approvalId: formalApproval.id });
          await tx
            .update(approvals)
            .set({
              status: "approved",
              decidedByUserId: userId,
              decisionNote: "Approved from tool action review",
              decidedAt: now,
              updatedAt: now,
            })
            .where(eq(approvals.id, formalApproval.id));
          await logActivity(
            tx as unknown as Db,
            {
              companyId: input.companyId,
              actorType: "user",
              actorId: userId,
              action: "approval.approved",
              entityType: "approval",
              entityId: formalApproval.id,
              details: {
                type: formalApproval.type,
                requestedByAgentId: formalApproval.requestedByAgentId,
                actionRequestId: current.id,
                issueId: issue?.id ?? current.issueId ?? null,
                source: "tool_action_review",
              },
            },
            publications,
          );
        }
      } else if (
        formalApproval &&
        (resolvableApprovalStatuses as readonly string[]).includes(formalApproval.status)
      ) {
        const decisionNote = input.reason?.trim() || "Declined from tool action review";
        await notifyApprovalWork(tx, input.companyId, { approvalId: formalApproval.id });
        await tx
          .update(approvals)
          .set({
            status: "rejected",
            decidedByUserId: userId,
            decisionNote,
            decidedAt: now,
            updatedAt: now,
          })
          .where(eq(approvals.id, formalApproval.id));
        await logActivity(
          tx as unknown as Db,
          {
            companyId: input.companyId,
            actorType: "user",
            actorId: userId,
            action: "approval.rejected",
            entityType: "approval",
            entityId: formalApproval.id,
            details: {
              type: formalApproval.type,
              requestedByAgentId: formalApproval.requestedByAgentId,
              actionRequestId: current.id,
              issueId: issue?.id ?? current.issueId ?? null,
              reason: input.reason ?? null,
              source: "tool_action_review",
            },
          },
          publications,
        );
      }
    }
    if (interaction && issue) await notifyChatRunMilestones(tx, interaction);
    await notifyToolReviewChange(tx, current.companyId);
    const [updated] = await tx
      .update(toolActionRequests)
      .set({
        status: input.decision,
        resolvedByUserId: userId,
        decidedByUserId: userId,
        decidedAt: now,
        resolvedAt: now,
        updatedAt: now,
      })
      .where(eq(toolActionRequests.id, current.id))
      .returning();
    if (input.rememberAction) {
      if (input.decision !== "approved")
        throw conflict("Only an approval can remember permission");
      if (current.approvalId)
        throw conflict("Destructive actions cannot be remembered for automatic approval");
      createdTrustRule = await toolAccessPolicyService(
        tx as unknown as Db,
      ).createTrustRuleFromActionRequest({
        companyId: input.companyId,
        actionRequestId: current.id,
        body: { approvalThreshold: 1, priority: 40, argumentMode: "action" },
        actor: { userId: userId },
      });
    }
    await tx
      .update(toolInvocations)
      .set({
        approvalState: input.decision,
        ...(input.decision === "rejected"
          ? {
              status: "denied" as const,
              completedAt: now,
              errorCode: "action_declined",
              errorMessage: "The human declined this action.",
            }
          : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(toolInvocations.id, current.invocationId),
          eq(toolInvocations.companyId, input.companyId),
        ),
      );
    if (interaction && issue) {
      await tx
        .update(issueThreadInteractions)
        .set({
          status: input.decision === "approved" ? "accepted" : "rejected",
          resolvedByUserId: userId,
          resolvedAt: now,
          updatedAt: now,
          result:
            input.decision === "approved"
              ? {
                  version: 1,
                  outcome: "accepted",
                  toolAction: {
                    version: 1,
                    status: "approved",
                    rememberedAction: input.rememberAction === true,
                    updatedAt: now.toISOString(),
                  },
                }
              : { version: 1, outcome: "rejected", reason: input.reason },
        })
        .where(eq(issueThreadInteractions.id, interaction.id));
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.toolAction);
      await tx
        .insert(toolActionDeliveries)
        .values({
          companyId: input.companyId,
          actionRequestId: current.id,
          issueId: issue.id,
          interactionId: interaction.id,
        })
        .onConflictDoNothing();
      await logActivity(
        tx as unknown as Db,
        {
          companyId: input.companyId,
          actorType: "user",
          actorId: userId,
          action:
            input.decision === "approved"
              ? "issue.thread_interaction_accepted"
              : "issue.thread_interaction_rejected",
          entityType: "issue",
          entityId: issue.id,
          details: {
            interactionId: interaction.id,
            actionRequestId: current.id,
            rememberAction: input.rememberAction === true,
          },
        },
        publications,
      );
    }
    return updated;
  });
  // A rejection writes the invocation's terminal `denied` status inside the
  // transaction above; emit only after that commit. Approvals stay in-flight
  // and reach their terminal status in the gateway execution paths.
  if (input.decision === "rejected")
    void emitConnectionInvoked(db, source.invocationId);
  for (const publication of publications) publishActivity(publication);
  if (createdTrustRule) input.onTrustRuleCreated?.(createdTrustRule);
  return result;
}
