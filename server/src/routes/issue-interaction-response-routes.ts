import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { supportSessionGoogleDataRestricted } from "../services/cloud-support-session.js";
import { rejectIssueThreadInteractionSchema, respondIssueThreadInteractionSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { attentionHandledDetails, attentionHandledFor } from "../services/attention-receipts.js";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { unprocessable } from "../errors.js";
import { getAccessibleResource, getActorInfo, resolveBoardFormalApprovalAuthority } from "./authz.js";
import { validateNativeQuestionResponseInput } from "../services/native-runtime/native-question-bridge.js";
import { queueResolvedInteractionContinuationWakeup } from "./issue-interaction-wakes.js";
import type { heartbeatService } from "../services/index.js";
import type { questionResponseDeliveryService } from "../services/question-response-delivery.js";
import type { issueService } from "../services/index.js";
import type { createIssueChatInboxHelpers } from "./issue-chat-inbox-helpers.js";

type Ctx = {
  db: Db;
  getIssueThreadInteractionResolutionAuthorization: (...args: any[]) => Promise<any>;
  heartbeat: ReturnType<typeof heartbeatService>;
  opts: any;
  questionResponseDeliveries: ReturnType<typeof questionResponseDeliveryService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
  withoutGoogleReviewsForSupportSession: ReturnType<typeof createIssueChatInboxHelpers>["withoutGoogleReviewsForSupportSession"];
} & Record<string, any>;

export function registerIssueInteractionResponseRoutes(ctx: Ctx) {
  const { db, getIssueThreadInteractionResolutionAuthorization, heartbeat, opts, questionResponseDeliveries, svc, withoutGoogleReviewsForSupportSession } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/interactions/:interactionId/reject",
    validate(rejectIssueThreadInteractionSchema),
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

      const actor = getActorInfo(req);
      if (
        current.kind === "request_confirmation" &&
        current.payload.toolAction
      ) {
        if (!opts.declineToolActionRequest)
          throw unprocessable("Tool review resolution is unavailable");
        if ((await withoutGoogleReviewsForSupportSession(req, issue.companyId, [current])).length === 0) {
          throw supportSessionGoogleDataRestricted();
        }
        const canApproveFormalApproval = resolveBoardFormalApprovalAuthority(
          req,
          issue.companyId,
        );
        await opts.declineToolActionRequest({
          companyId: issue.companyId,
          issueId: issue.id,
          interactionId: current.id,
          actionRequestId: current.payload.toolAction.actionRequestId,
          reason: req.body.reason,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            ...(canApproveFormalApproval !== undefined
              ? { canApproveFormalApproval }
              : {}),
          },
        });
        res.json(await interactionSvc.getById(current.id));
        return;
      }
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await interactionSvc.rejectInteraction(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          runId: actor.runId,
          source: actor.actorSource,
          userId: actor.actorType === "user" ? actor.actorId : null,
          resolverPolicyRestriction:
            resolutionAuthorization.resolverPolicyRestriction,
        },
      );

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
            : "issue.thread_interaction_rejected",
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
          rejectionReason:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.rejectionReason ?? null)
              : interaction.kind === "request_confirmation" ||
                  interaction.kind === "request_checkbox_confirmation"
                ? (interaction.result?.reason ?? null)
                : null,
          // Reject and Revise… both record "Changes requested" (PAP-767).
          ...(interaction.status === "expired" ? {} : attentionHandledDetails(handledFor, "changes_requested")),
        },
      });

      await queueResolvedInteractionContinuationWakeup({
        db,
        heartbeat,
        issue,
        interaction,
        actor,
        source: "issue.interaction.reject",
      });

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/respond",
    validate(respondIssueThreadInteractionSchema),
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

      const actor = getActorInfo(req);
      if (current.kind === "ask_user_questions") {
        await validateNativeQuestionResponseInput(current, req.body);
      }
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await interactionSvc.answerQuestions(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          runId: actor.runId,
          source: actor.actorSource,
          userId: actor.actorType === "user" ? actor.actorId : null,
          resolverPolicyRestriction:
            resolutionAuthorization.resolverPolicyRestriction,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_answered",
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
          answeredQuestionCount:
            interaction.kind === "ask_user_questions"
              ? (interaction.result?.answers?.length ?? 0)
              : 0,
          ...(interaction.status === "answered" ? attentionHandledDetails(handledFor, "answered") : {}),
        },
      });

      await questionResponseDeliveries.deliver(interaction.id).catch((err) => {
        logger.warn(
          {
            err,
            companyId: issue.companyId,
            issueId: issue.id,
            interactionId: interaction.id,
          },
          "synchronous question response delivery failed; durable outbox will retry",
        );
      });

      res.json(interaction);
    },
  );
}
