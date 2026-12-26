import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { isCloudSupportSession } from "../services/cloud-support-session.js";
import { recordDeclinedInteractionRead } from "../services/chat-interaction-outcome-report.js";
import { z } from "zod";
import { createIssueThreadInteractionSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { conversationDecisionReceiptsService } from "../services/conversation-decision-receipts.js";
import { issueThreadInteractionService, logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { badRequest, forbidden, notFound, unprocessable } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { issueThreadInteractionAttentionAgentAllowed } from "../services/issue-thread-interaction-resolution.js";
import { presentReviewQuestion } from "../services/question-interaction-answers.js";
import type { heartbeatService } from "../services/index.js";
import type { issueService } from "../services/index.js";
import type { createIssueChatInboxHelpers } from "./issue-chat-inbox-helpers.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  assertLowTrustControlPlaneDenied: (...args: any[]) => Promise<any>;
  db: Db;
  getConversationIssue: (...args: any[]) => any;
  getIssueReadAccessContext: (...args: any[]) => any;
  heartbeat: ReturnType<typeof heartbeatService>;
  requireAgentRunId: (...args: any[]) => any;
  router: Router;
  svc: ReturnType<typeof issueService>;
  withoutGoogleReviewsForSupportSession: ReturnType<typeof createIssueChatInboxHelpers>["withoutGoogleReviewsForSupportSession"];
} & Record<string, any>;

export function registerIssueConversationInteractionsRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, db, getConversationIssue, getIssueReadAccessContext, heartbeat, requireAgentRunId, svc, withoutGoogleReviewsForSupportSession } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/chat-handoffs", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(req, res, getConversationIssue(req, req.params.id as string), "Conversation not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) throw notFound("Conversation not found");
    const query = z.object({
      cursor: z.string().max(1000).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }).strict().safeParse(req.query);
    if (!query.success) throw badRequest("Invalid chat handoff filters");
    res.json(await conversationDecisionReceiptsService(db).listCreatedTasks(issue.companyId, issue.id, {
      ...query.data, actor: req.actor, userId: req.actor.userId, conversation: issue,
    }));
  });

  router.get("/issues/:id/pending-questions", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(req, res, getConversationIssue(req, req.params.id as string), "Conversation not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) {
      throw notFound("Conversation not found");
    }
    if (!z.object({}).strict().safeParse(req.query).success) throw badRequest("Invalid pending question filters");
    res.json(await conversationDecisionReceiptsService(db).listPendingQuestions(issue.companyId, issue.id, {
      actor: req.actor, userId: req.actor.userId, conversation: issue,
    }));
  });

  router.get("/issues/:id/decision-receipts", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(req, res, getConversationIssue(req, req.params.id as string), "Conversation not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) {
      throw notFound("Conversation not found");
    }
    const query = z.object({
      cursor: z.string().max(1000).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }).strict().safeParse(req.query);
    if (!query.success) throw badRequest("Invalid decision receipt filters");
    res.json(await conversationDecisionReceiptsService(db).list(issue.companyId, issue.id, {
      ...query.data, actor: req.actor, userId: req.actor.userId, conversation: issue,
    }));
  });

  router.get("/issues/:id/interactions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const interactions =
      await issueThreadInteractionService(db).listForIssue(issue.id, issue);
    if (req.actor.type === "agent" && req.actor.agentId && req.actor.runId) {
      await recordDeclinedInteractionRead(db, { companyId: issue.companyId, agentId: req.actor.agentId, runId: req.actor.runId,
        issue, interactions: interactions as Parameters<typeof recordDeclinedInteractionRead>[1]["interactions"] })
        .catch(error => logger.warn({ err: error, runId: req.actor.runId }, "could not record the declined actions a run read"));
    }
    if (isCloudSupportSession(req.actor)) {
      res.json((await withoutGoogleReviewsForSupportSession(req, issue.companyId, interactions)).map(presentReviewQuestion));
      return;
    }
    res.json(req.actor.type === "agent" ? interactions : interactions.map(presentReviewQuestion));
  });

  router.post(
    "/issues/:id/interactions",
    validate(createIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (req.actor.type === "agent") {
        if (
          !(await assertAgentIssueMutationAllowed(req, res, issue, {
            allowVisibleIssueWrite: true,
          }))
        )
          return;
        const isLowTrustAllowedHumanInteraction =
          (req.body.kind === "suggest_tasks" ||
            req.body.kind === "ask_user_questions" ||
            req.body.kind === "request_confirmation" ||
            req.body.kind === "request_checkbox_confirmation" ||
            req.body.kind === "request_item_verdicts" ||
            req.body.kind === "request_decision_view") &&
          !req.body.addresseeAgentId;
        if (
          !isLowTrustAllowedHumanInteraction &&
          (await assertLowTrustControlPlaneDenied(
            req,
            res,
            issue.companyId,
            issue,
          ))
        )
          return;
      } else {
        assertBoard(req);
      }

      const actor = getActorInfo(req);
      const agentSourceRunId =
        req.actor.type === "agent" ? requireAgentRunId(req, res) : null;
      if (req.actor.type === "agent" && !agentSourceRunId) return;
      if (
        req.body.kind === "request_confirmation" &&
        req.body.addresseeAgentId &&
        req.body.payload?.toolAction !== undefined
      ) {
        throw badRequest(
          "Tool-action confirmations cannot be addressed to agents",
        );
      }
      if (
        req.body.kind === "request_confirmation" &&
        req.body.payload?.toolAction !== undefined
      ) {
        throw unprocessable(
          "payload.toolAction is server-owned metadata and cannot be supplied when creating an interaction",
        );
      }
      if (
        req.body.kind === "request_confirmation" &&
        req.body.payload?.secretProposal !== undefined
      ) {
        throw unprocessable(
          "payload.secretProposal is server-owned metadata and cannot be supplied when creating an interaction",
        );
      }

      // Plan-document confirmation targets are validated authoritatively inside
      // issueThreadInteractionService.create, which re-reads the plan document's
      // latest revision and rejects a stale/missing target under the same insert
      // transaction (see assertRequestConfirmationTargetIsCurrent). We deliberately
      // do not pre-check the revision here: a separate route-level read would be
      // non-atomic with the insert and only duplicate the service gate.
      const interaction = await issueThreadInteractionService(db).create(
        issue,
        {
          ...req.body,
          sourceRunId:
            req.actor.type === "agent"
              ? agentSourceRunId
              : (req.body.sourceRunId ?? null),
        },
        {
          authorizationActor: req.actor,
          identityContextId: req.actor.identityContextId,
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          continuationPolicy: interaction.continuationPolicy,
          addresseeAgentId: interaction.addresseeAgentId ?? null,
          addresseeUserId: interaction.addresseeUserId ?? null,
          requestedResolverPolicy: interaction.requestedResolverPolicy,
          effectiveResolverPolicy: interaction.effectiveResolverPolicy,
          resolverPolicyProvenance: interaction.resolverPolicyProvenance,
          effectiveResolverPolicySource:
            interaction.effectiveResolverPolicySource,
        },
      });

      if (
        interaction.addresseeAgentId &&
        issueThreadInteractionAttentionAgentAllowed({
          agentId: interaction.addresseeAgentId,
          interaction,
          governedAction:
            interaction.kind === "request_confirmation" &&
            typeof interaction.payload === "object" &&
            interaction.payload !== null &&
            "toolAction" in interaction.payload &&
            interaction.payload.toolAction !== undefined,
        })
      ) {
        void heartbeat
          .wakeup(interaction.addresseeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "interaction_pending",
            payload: {
              issueId: issue.id,
              interactionId: interaction.id,
              interactionKind: interaction.kind,
              sourceCommentId: interaction.sourceCommentId ?? null,
              sourceRunId: interaction.sourceRunId ?? null,
              mutation: "interaction",
            },
            idempotencyKey: `interaction-pending:${interaction.id}`,
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: issue.id,
              taskId: issue.id,
              interactionId: interaction.id,
              interactionKind: interaction.kind,
              sourceCommentId: interaction.sourceCommentId ?? null,
              sourceRunId: interaction.sourceRunId ?? null,
              wakeReason: "interaction_pending",
              source: "issue.interaction.created",
            },
          })
          .catch((err) =>
            logger.warn(
              {
                err,
                issueId: issue.id,
                interactionId: interaction.id,
                agentId: interaction.addresseeAgentId,
              },
              "failed to wake addressee on issue interaction creation",
            ),
          );
      }

      res.status(201).json(interaction);
    },
  );
}
