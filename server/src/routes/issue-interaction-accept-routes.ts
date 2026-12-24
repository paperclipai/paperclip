import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { isCloudSupportSession } from "../services/cloud-support-session.js";
import { resolveConfirmationFromComment } from "../services/confirmation-comment-resolution.js";
import { and, eq } from "drizzle-orm";
import { issueComments } from "@paperclipai/db";
import { acceptIssueThreadInteractionSchema, resolveConfirmationFromCommentSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { attentionHandledDetails, attentionHandledFor } from "../services/attention-receipts.js";
import { logActivity } from "../services/index.js";
import { assertCanResolveProposal } from "../services/secret-proposal-authorization.js";
import { logger } from "../middleware/logger.js";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { getAccessibleResource, getActorInfo, resolveBoardFormalApprovalAuthority } from "./authz.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { getDefaultCloudTrialInferenceController, isCloudTrialWorkGateExecutableStatus } from "../services/cloud-trial-inference.js";
import { readAcceptedPlanConfirmationTarget } from "../services/issues.js";
import { readNonEmptyString, readObject } from "./issue-route-values.js";
import { queueResolvedInteractionContinuationWakeup, readToolActionExecutionStatus, secretProposalExecutionErrorCode } from "./issue-interaction-wakes.js";
import type { heartbeatService } from "../services/index.js";
import type { createSecretProposalsService } from "../services/secret-proposals.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertSuggestedTaskEffectsAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  getIssueThreadInteractionResolutionAuthorization: (...args: any[]) => Promise<any>;
  heartbeat: ReturnType<typeof heartbeatService>;
  opts: any;
  router: Router;
  secretProposals: ReturnType<typeof createSecretProposalsService>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueInteractionAcceptRoutes(ctx: Ctx) {
  const { assertSuggestedTaskEffectsAllowed, db, getIssueThreadInteractionResolutionAuthorization, heartbeat, opts, secretProposals, svc } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/interactions/:interactionId/resolve-from-comment",
    validate(resolveConfirmationFromCommentSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue) return;
      if (req.actor.type !== "agent") throw forbidden("Conversational resolution requires the responding agent run");
      const [replyComment] = await db.select({ authorUserId: issueComments.authorUserId }).from(issueComments).where(and(
        eq(issueComments.id, req.body.commentId), eq(issueComments.companyId, issue.companyId),
        eq(issueComments.issueId, issue.id), eq(issueComments.authorType, "user"),
      ));
      const authorization = await getIssueThreadInteractionResolutionAuthorization(
        req, res, issue, req.params.interactionId as string, replyComment?.authorUserId ?? null,
      );
      if (!authorization) return;
      const actor = getActorInfo(req);
      const result = await resolveConfirmationFromComment(db, {
        companyId: issue.companyId, issueId: issue.id,
        interactionId: req.params.interactionId as string,
        input: req.body,
        actor: { agentId: actor.agentId!, runId: actor.runId!, source: actor.actorSource,
          resolverPolicyRestriction: authorization.resolutionAuthorization.resolverPolicyRestriction },
      });
      // The authenticated responding run already owns this turn. Do not enqueue
      // another self-wake or restart its session after it records the answer.
      res.json(result);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/accept",
    validate(acceptIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const authorizedResolution =
        await getIssueThreadInteractionResolutionAuthorization(
          req,
          res,
          issue,
          interactionId,
        );
      if (!authorizedResolution) return;
      const { interactionSvc, current, resolutionAuthorization } =
        authorizedResolution;
      if (current.kind === "connection_intent") {
        throw unprocessable(
          "Connection intents must be resolved through the connection intent endpoints",
        );
      }
      const suggestedTaskEffectsAuthorized =
        current.kind === "suggest_tasks"
          ? await assertSuggestedTaskEffectsAllowed(
              req,
              res,
              issue,
              current,
              req.body.selectedClientKeys,
            )
          : true;
      if (!suggestedTaskEffectsAuthorized) return;

      const actor = getActorInfo(req);
      if (
        current.kind === "request_confirmation" &&
        current.payload.toolAction
      ) {
        if (!opts.approveToolActionRequest)
          throw unprocessable("Tool review resolution is unavailable");
        const canApproveFormalApproval = resolveBoardFormalApprovalAuthority(
          req,
          issue.companyId,
        );
        await opts.approveToolActionRequest({
          companyId: issue.companyId,
          issueId: issue.id,
          interactionId: current.id,
          actionRequestId: current.payload.toolAction.actionRequestId,
          rememberAction: req.body.rememberAction === true,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            ...(isCloudSupportSession(req.actor) ? { supportSession: true } : {}),
            ...(canApproveFormalApproval !== undefined
              ? { canApproveFormalApproval }
              : {}),
          },
        });
        res.json(await interactionSvc.getById(current.id));
        return;
      }
      if (req.body.rememberAction)
        throw unprocessable(
          "Remembered permission is only supported for tool reviews",
        );
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const { interaction, createdIssues, continuationIssue } =
        await interactionSvc.acceptInteraction(issue, interactionId, req.body, {
          authorizationActor: req.actor,
          agentId: actor.agentId,
          runId: actor.runId,
          source: actor.actorSource,
          userId: actor.actorType === "user" ? actor.actorId : null,
          resolverPolicyRestriction:
            resolutionAuthorization.resolverPolicyRestriction,
          suggestedTaskEffectsAuthorized,
        });
      const toolAction =
        interaction.payload && typeof interaction.payload === "object"
          ? (
              interaction.payload as {
                toolAction?: { actionRequestId?: unknown };
              }
            ).toolAction
          : null;
      const secretProposal =
        interaction.payload && typeof interaction.payload === "object"
          ? (
              interaction.payload as {
                secretProposal?: { proposalId?: unknown; configPath?: unknown };
              }
            ).secretProposal
          : null;
      let continuationInteraction = interaction;
      if (
        interaction.kind === "request_confirmation" &&
        interaction.status === "accepted" &&
        typeof toolAction?.actionRequestId === "string" &&
        opts.approveToolActionRequest
      ) {
        const canApproveFormalApproval = resolveBoardFormalApprovalAuthority(
          req,
          issue.companyId,
        );
        const approvalResult = await opts.approveToolActionRequest({
          companyId: issue.companyId,
          issueId: issue.id,
          interactionId: interaction.id,
          actionRequestId: toolAction.actionRequestId,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            ...(isCloudSupportSession(req.actor) ? { supportSession: true } : {}),
            ...(canApproveFormalApproval !== undefined
              ? { canApproveFormalApproval }
              : {}),
          },
        });
        const approval = readObject(approvalResult);
        const executionStatus = readToolActionExecutionStatus(approval.status);
        if (executionStatus) {
          const currentResult = readObject(interaction.result);
          continuationInteraction = {
            ...interaction,
            result: {
              ...currentResult,
              toolAction: {
                version: 1,
                status: executionStatus,
                errorMessage: readNonEmptyString(approval.error),
                resultSummary: readNonEmptyString(approval.resultSummary),
                updatedAt: new Date().toISOString(),
              },
            } as typeof interaction.result,
          };
        }
      }
      if (
        interaction.kind === "request_confirmation" &&
        interaction.status === "accepted" &&
        typeof secretProposal?.proposalId === "string"
      ) {
        const resolvedByUserId =
          actor.actorType === "user" ? actor.actorId : "board";
        try {
          if (opts.approveSecretProposal) {
            await opts.approveSecretProposal({
              companyId: issue.companyId,
              issueId: issue.id,
              interactionId: interaction.id,
              proposalId: secretProposal.proposalId,
              actor: {
                agentId: actor.agentId,
                userId: actor.actorType === "user" ? actor.actorId : null,
              },
            });
          } else {
            const proposal = await secretProposals.getById(
              issue.companyId,
              secretProposal.proposalId,
            );
            if (
              !proposal ||
              proposal.kind !== "binding" ||
              proposal.originIssueId !== issue.id ||
              proposal.interactionId !== interaction.id
            ) {
              throw notFound("Secret proposal not found");
            }
            await secretProposals.approve(issue.companyId, proposal.id, {
              resolvedByUserId,
              assertCanResolve: (lockedProposal, txDb) =>
                assertCanResolveProposal({
                  db: txDb,
                  actor: req.actor,
                  companyId: issue.companyId,
                  proposal: lockedProposal,
                }),
            });
          }
          continuationInteraction =
            await interactionSvc.recordSecretProposalExecutionResult(
              issue,
              interaction.id,
              secretProposal.proposalId,
              { status: "executed" },
            );
        } catch (error) {
          const errorCode = secretProposalExecutionErrorCode(error);
          continuationInteraction =
            await interactionSvc.recordSecretProposalExecutionResult(
              issue,
              interaction.id,
              secretProposal.proposalId,
              { status: "failed", errorCode },
            );
          const recordedResult = readObject(continuationInteraction.result);
          const recordedSecretProposal = readObject(
            recordedResult.secretProposal,
          );
          if (recordedSecretProposal.status !== "executed") {
            const configPath =
              typeof secretProposal.configPath === "string"
                ? secretProposal.configPath
                : "unknown";
            try {
              await svc.addComment(
                issue.id,
                `Secret binding execution failed\n\n- Config path: \`${configPath}\`\n- Error code: \`${errorCode}\`\n- Binding created: **no**`,
                { userId: resolvedByUserId },
              );
            } catch (commentError) {
              logger.warn(
                {
                  err: commentError,
                  issueId: issue.id,
                  interactionId: interaction.id,
                  errorCode,
                },
                "failed to post secret proposal execution failure comment",
              );
            }
          }
        }
      }
      const continuationWakeIssue = continuationIssue ?? issue;

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action:
          interaction.status === "expired"
            ? "issue.thread_interaction_expired"
            : "issue.thread_interaction_accepted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          resolutionActorKind: actor.actorType,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
          resolverAuthorizationReason: resolutionAuthorization.decision.reason,
          createdTaskCount:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.createdTasks?.length ?? 0)
              : 0,
          skippedTaskCount:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.skippedClientKeys?.length ?? 0)
              : 0,
          // The receipt uses the history verb: an accepted card reads
          // "Approved by @x", an answered one "Answered by @x" (PAP-767).
          ...(interaction.status === "expired" ? {} : attentionHandledDetails(handledFor, interaction.status === "answered" ? "answered" : "approved")),
        },
      });

      if (continuationIssue) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            status: continuationIssue.status,
            ...(continuationIssue.workMode
              ? { workMode: continuationIssue.workMode }
              : {}),
            assigneeAgentId: continuationIssue.assigneeAgentId ?? null,
            assigneeUserId: continuationIssue.assigneeUserId ?? null,
            source: "request_confirmation_accept",
            interactionId: interaction.id,
            _previous: {
              status: issue.status,
              workMode: issue.workMode,
              assigneeAgentId: issue.assigneeAgentId ?? null,
              assigneeUserId: issue.assigneeUserId ?? null,
            },
          },
        });
      }

      for (const createdIssue of createdIssues) {
        const heldByTrialGate = isCloudTrialWorkGateExecutableStatus(createdIssue.status)
          ? (
              await getDefaultCloudTrialInferenceController().holdIssueForWorkGate(
                db,
                issue.companyId,
                {
                  id: createdIssue.id,
                  identifier: null,
                  title: "Suggested task",
                  assigneeAgentId: createdIssue.assigneeAgentId ?? null,
                },
              )
            ).held
          : false;
        if (heldByTrialGate) continue;
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue: createdIssue,
          reason: "issue_assigned",
          mutation: "interaction_accept",
          contextSource: "issue.interaction.accept",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }

      const acceptedPlanTarget =
        interaction.kind === "request_confirmation"
          ? readAcceptedPlanConfirmationTarget(interaction.payload, issue.id)
          : null;
      const acceptedPlanConfirmation =
        interaction.kind === "request_confirmation" &&
        interaction.status === "accepted" &&
        acceptedPlanTarget?.issueId === issue.id &&
        acceptedPlanTarget?.key === "plan";
      await queueResolvedInteractionContinuationWakeup({
        db,
        heartbeat,
        issue: { ...continuationWakeIssue, companyId: issue.companyId },
        interaction: continuationInteraction,
        actor,
        source: "issue.interaction.accept",
        forceFreshSession: acceptedPlanConfirmation,
        workspaceRefreshReason: acceptedPlanConfirmation
          ? "accepted_plan_confirmation"
          : null,
      });

      res.json(continuationInteraction);
    },
  );
}
