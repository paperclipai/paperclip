import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { isAppQuestionCardKey } from "../services/mcp-elicitation.js";
import { enqueueOwnQuestionDismissalWake } from "../services/native-runtime/own-question-wait.js";
import { cancelIssueThreadInteractionSchema, skipIssueThreadInteractionSchema, withdrawIssueThreadInteractionSchema, submitIssueThreadInteractionVerdictsSchema, submitIssueThreadInteractionDecisionSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { attentionHandledDetails, attentionHandledFor } from "../services/attention-receipts.js";
import { issueThreadInteractionService, logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { requestNativeQuestionRunCancellation } from "../services/native-runtime/native-question-bridge.js";
import { buildRequestItemVerdictsWakeIdempotencyKey, queueResolvedInteractionContinuationWakeup, withdrawIssueThreadInteractionAndNotify } from "./issue-interaction-wakes.js";
import type { heartbeatService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  assertIssueThreadInteractionWithdrawalAllowed: (...args: any[]) => Promise<any>;
  assertPendingReviewInteractionVerdictAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  getIssueThreadInteractionResolutionAuthorization: (...args: any[]) => Promise<any>;
  heartbeat: ReturnType<typeof heartbeatService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueInteractionDecisionRoutes(ctx: Ctx) {
  const { assertIssueReadAllowed, assertIssueThreadInteractionWithdrawalAllowed, assertPendingReviewInteractionVerdictAllowed, db, getIssueThreadInteractionResolutionAuthorization, heartbeat, svc } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/interactions/:interactionId/verdicts",
    validate(submitIssueThreadInteractionVerdictsSchema),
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
      const { interactionSvc, resolutionAuthorization } = authorizedResolution;

      const actor = getActorInfo(req);
      // Who the card was for, read before the answer (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const { interaction, newlyResolvedItemIds } =
        await interactionSvc.submitItemVerdicts(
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
            : "issue.thread_interaction_item_verdicts_submitted",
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
          submittedVerdictCount: Array.isArray(req.body?.verdicts)
            ? req.body.verdicts.length
            : 0,
          newlyResolvedItemCount: newlyResolvedItemIds.length,
          newlyResolvedItemIds,
          complete:
            interaction.kind === "request_item_verdicts"
              ? (interaction.result?.complete ?? false)
              : false,
          // Only the verdict that completes the review closes the card.
          ...(interaction.status === "answered" ? attentionHandledDetails(handledFor, "answered") : {}),
        },
      });

      if (newlyResolvedItemIds.length > 0) {
        await queueResolvedInteractionContinuationWakeup({
          db,
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.verdicts",
          newlyResolvedItemIds,
          idempotencyKey: buildRequestItemVerdictsWakeIdempotencyKey({
            issueId: issue.id,
            interactionId: interaction.id,
          }),
        });
      }

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/decision",
    validate(submitIssueThreadInteractionDecisionSchema),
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
      const { interactionSvc, resolutionAuthorization } = authorizedResolution;

      const actor = getActorInfo(req);
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await interactionSvc.submitDecisionView(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          runId: actor.runId,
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
            : "issue.thread_interaction_decision_submitted",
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
          summary: interaction.result?.summary ?? null,
          ...(interaction.status === "answered"
            ? attentionHandledDetails(handledFor, "answered")
            : {}),
        },
      });

      if (interaction.status === "answered") {
        await queueResolvedInteractionContinuationWakeup({
          db,
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.decision",
          idempotencyKey: `interaction:${interaction.id}:${interaction.status}`,
        });
      }

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/withdraw",
    validate(withdrawIssueThreadInteractionSchema),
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

      const interactionSvc = issueThreadInteractionService(db);
      const current = await interactionSvc.getForIssue(issue, interactionId);
      if (
        !(await assertIssueThreadInteractionWithdrawalAllowed(
          req,
          res,
          issue,
          current,
        ))
      )
        return;
      await assertPendingReviewInteractionVerdictAllowed(req, issue, current);

      const interaction = await withdrawIssueThreadInteractionAndNotify({
        db,
        heartbeat,
        issue,
        interactionId,
        body: req.body,
        actor: getActorInfo(req),
      });
      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/dismiss",
    async (req, res) => {
      assertBoard(req);
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      const actor = getActorInfo(req);
      const interaction = await issueThreadInteractionService(db).dismissInteraction(
        issue, req.params.interactionId as string,
        { userId: actor.actorType === "user" ? actor.actorId : null },
        async (tx) => {
          await enqueueOwnQuestionDismissalWake(tx, {
            companyId: issue.companyId, issueId: issue.id, interactionId: req.params.interactionId as string,
          });
        },
      );
      await logActivity(db, {
        companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: "issue.thread_interaction_dismissed", entityType: "issue", entityId: issue.id,
        details: { interactionId: interaction.id, interactionKind: interaction.kind },
      });
      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/skip",
    validate(skipIssueThreadInteractionSchema),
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
      if (req.actor.type === "agent") {
        res.status(403).json({
          error:
            "Agent actors cannot skip issue-thread interactions through this user-only route",
        });
        return;
      }
      assertBoard(req);

      const actor = getActorInfo(req);
      // Who the card was for, read before the skip (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      const interaction = await issueThreadInteractionService(
        db,
      ).skipInteraction(issue, interactionId, req.body, {
        agentId: actor.agentId,
        runId: actor.runId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_skipped",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          reason:
            interaction.result && "reason" in interaction.result
              ? (interaction.result.reason ?? null)
              : null,
          ...attentionHandledDetails(handledFor, "skipped", {
            reason: interaction.result && "reason" in interaction.result ? interaction.result.reason : null,
          }),
        },
      });

      // Skip intentionally does not enqueue an interaction continuation. A
      // subsequent ordinary message uses the existing comment steering path.
      // An app's question is the exception: skipping is the person's "no",
      // which only reaches the app on the agent's next call, so wake it.
      if (isAppQuestionCardKey(interaction.idempotencyKey)) {
        await queueResolvedInteractionContinuationWakeup({
          db,
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.skip",
        });
      }
      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/cancel",
    validate(cancelIssueThreadInteractionSchema),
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
      if (req.actor.type === "agent") {
        res.status(403).json({
          error:
            "Agent actors cannot cancel issue-thread interactions through this user-only route",
        });
        return;
      }
      assertBoard(req);

      const actor = getActorInfo(req);
      // Who the card was for, read before the cancel (PAP-749 plan §6).
      const handledFor = await attentionHandledFor(
        db,
        issue.companyId,
        { sourceKind: "issue_thread_interaction", sourceId: interactionId },
        actor.actorType === "user" ? actor.actorId : null,
      );
      let nativeRunId: string | null = null;
      const interaction = await issueThreadInteractionService(
        db,
      ).cancelQuestions(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
        {
          afterResolveInTransaction: async (tx, resolved) => {
            if (resolved.kind !== "ask_user_questions") return;
            nativeRunId = await requestNativeQuestionRunCancellation(
              tx,
              resolved,
              {
                kind: "interaction_cancelled",
                interactionId: resolved.id,
              },
            );
          },
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_cancelled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          cancellationReason:
            interaction.kind === "ask_user_questions"
              ? (interaction.result?.cancellationReason ?? null)
              : null,
          ...attentionHandledDetails(handledFor, "withdrawn", {
            reason: interaction.kind === "ask_user_questions" ? interaction.result?.cancellationReason : null,
          }),
        },
      });

      if (nativeRunId) {
        try {
          await heartbeat.cancelRun(
            nativeRunId,
            "Cancelled while waiting for operator input",
            {
              resultJson: {
                cancelledByActorType: "user",
                cancelledByUserId: req.actor.userId ?? null,
                cancelledInteractionId: interaction.id,
              },
            },
          );
        } catch (err) {
          logger.warn(
            { err, runId: nativeRunId, interactionId: interaction.id },
            "native question board cancellation deferred to recovery sweep",
          );
        }
      }

      await queueResolvedInteractionContinuationWakeup({
        db,
        heartbeat,
        issue,
        interaction,
        actor,
        source: "issue.interaction.cancel",
      });

      res.json(interaction);
    },
  );
}
