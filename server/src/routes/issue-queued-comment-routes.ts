import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { notifyDeferredExecutionWork } from "../services/deferred-execution-notifications.js";
import { deferredWakeJoinsFirstTurn, firstTurnTakesAllQueuedComments, runAcceptsFirstTurnQueuedInput } from "../services/native-runtime/first-turn-queued-input.js";
import { heldConversationComments } from "../services/agent-conversations.js";
import { eq } from "drizzle-orm";
import { agentWakeupRequests } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { type ActivityPublication, logActivity, publishActivity } from "../services/index.js";
import { emitAgentTaskRunById } from "../services/agent-task-run-telemetry.js";
import { requireQueuedCommentMutationTarget } from "../modules/wake-queue/index.js";
import { conflict, forbidden } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { buildQueuedCommentQueueSnapshot, queuedCommentIdsFromWakePayload } from "../services/issue-queued-comment-queue.js";
import { readObject } from "./issue-route-values.js";
import type { createIssueQueuedCommentHelpers } from "./issue-queued-comment-helpers.js";
import type { heartbeatService } from "../services/index.js";
import type { createQueuedCommentQueue } from "../modules/wake-queue/index.js";
import type { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  buildQueuedCommentIssueContext: ReturnType<typeof createIssueQueuedCommentHelpers>["buildQueuedCommentIssueContext"];
  db: Db;
  decideIssueAccess: (...args: any[]) => Promise<any>;
  editQueuedCommentSchema: any;
  getQueuedCommentsIssueContext: (...args: any[]) => any;
  heartbeat: ReturnType<typeof heartbeatService>;
  operatorInterruptCancelOptions: (...args: any[]) => any;
  queuedCommentDiscardDenial: (...args: any[]) => any;
  queuedCommentInterruptTargetSchema: any;
  queuedCommentMutationTargetSchema: any;
  queuedCommentQueue: ReturnType<typeof createQueuedCommentQueue>;
  queuedCommentSteeringTargetSchema: any;
  reorderQueuedCommentsSchema: any;
  resolveActiveIssueRun: (...args: any[]) => Promise<any>;
  router: Router;
  runQueuedCommentMutation: ReturnType<typeof createIssueQueuedCommentHelpers>["runQueuedCommentMutation"];
  runRedactions: ReturnType<typeof createRunSecretRedactionRegistry>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueQueuedCommentRoutes(ctx: Ctx) {
  const { assertIssueReadAllowed, buildQueuedCommentIssueContext, db, decideIssueAccess, editQueuedCommentSchema, getQueuedCommentsIssueContext, heartbeat, operatorInterruptCancelOptions, queuedCommentDiscardDenial, queuedCommentInterruptTargetSchema, queuedCommentMutationTargetSchema, queuedCommentQueue, queuedCommentSteeringTargetSchema, reorderQueuedCommentsSchema, resolveActiveIssueRun, runQueuedCommentMutation, runRedactions, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/queued-comments", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getQueuedCommentsIssueContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const actor = getActorInfo(req);
    let [queue, held] = await Promise.all([
      queuedCommentQueue.readBoardQueue({
        executor: db,
        issue,
        resolveActiveRun: () => resolveActiveIssueRun(issue, { queueStateOnly: true }),
        actor,
      }),
      // A chat message held by the agent's daily limit has no wake receipt yet:
      // show it as saved and waiting, with the reason, instead of as sent.
      issue.conversationAgentId ? heldConversationComments(db, issue) : Promise.resolve(null),
    ]);
    if (held && (queue.state !== null || queue.entries.length > 0)) {
      // Earlier queued work keeps its controls; held messages join it read-only.
      const queuedIds = new Set(queue.entries.map(entry => entry.comment.id));
      const extra = held.comments.filter(comment => !queuedIds.has(comment.id));
      const snapshot = buildQueuedCommentQueueSnapshot({
        issueId: issue.id, queueId: null, state: "deferred", activeRunId: null,
        protocol: queue.protocol, steeringDisposition: "unsupported", comments: extra,
        actorType: actor.actorType, actorId: actor.actorId,
      });
      queue = { ...queue, executionWait: queue.executionWait ?? { reason: held.hold.reason, message: held.hold.message },
        entries: [...queue.entries, ...snapshot.entries.map((entry, index) => ({
          ...entry, position: queue.entries.length + index, canEdit: false, canDiscard: false }))] };
    } else if (held) {
      const snapshot = buildQueuedCommentQueueSnapshot({
        issueId: issue.id, queueId: null, state: "deferred", activeRunId: null,
        protocol: queue.protocol, steeringDisposition: "unsupported", comments: held.comments,
        executionWait: { reason: held.hold.reason, message: held.hold.message },
        actorType: actor.actorType, actorId: actor.actorId,
      });
      // The outbox owns delivery; there is no queue to edit, send or discard.
      queue = { ...snapshot, entries: snapshot.entries.map(entry => ({ ...entry, canEdit: false, canDiscard: false })) };
    }
    res.json(
      queue.entries.length === 0 && !queue.executionWait
        ? queue
        : await runRedactions.redactForIssue(issue.companyId, issue.id, queue),
    );
  });

  router.patch(
    "/issues/:id/queued-comments/:commentId",
    validate(editQueuedCommentSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const commentId = req.params.commentId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const actor = getActorInfo(req);
      const { queue, activityPublication } = await runQueuedCommentMutation(() =>
        queuedCommentQueue.editQueuedComment({
          issue: buildQueuedCommentIssueContext(issue),
          actor,
          commentId,
          queueId: req.body.queueId,
          revision: req.body.revision,
          body: req.body.body,
          now: new Date(),
        }),
      );
      publishActivity(activityPublication as ActivityPublication);
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, queue));
    },
  );

  router.put(
    "/issues/:id/queued-comments/order",
    validate(reorderQueuedCommentsSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const actor = getActorInfo(req);
      const { queue, activityPublication } = await runQueuedCommentMutation(() =>
        queuedCommentQueue.reorderQueuedComments({
          issue: buildQueuedCommentIssueContext(issue),
          actor,
          queueId: req.body.queueId,
          revision: req.body.revision,
          orderedCommentIds: req.body.orderedCommentIds as string[],
          now: new Date(),
        }),
      );
      publishActivity(activityPublication as ActivityPublication);
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, queue));
    },
  );

  router.post(
    "/issues/:id/queued-comments/interrupt",
    validate(queuedCommentInterruptTargetSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue) return;
      const decision = await decideIssueAccess(req, issue, "issue:comment");
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      if (issue.conversationAgentId) {
        if (req.actor.userId !== issue.conversationUserId) {
          throw forbidden("Only the conversation owner can interrupt a chat to send queued messages");
        }
      }
      const actor = getActorInfo(req);
      const interruptPlan = await runQueuedCommentMutation(() => db.transaction(async (tx): Promise<{ firstTurnRunId: string } | { runToInterrupt: string | null }> => {
        const locked = await queuedCommentQueue.lockBoardQueue({
          tx, issue, actor, queueId: req.body.queueId, targetRunId: req.body.targetRunId ?? undefined,
          allowStoppedTarget: true,
        });
        requireQueuedCommentMutationTarget(locked.queue, req.body.queueId, req.body.revision);
        // Explicit Interrupt is also the fallback when a native turn cannot
        // accept steering. Cancellation and ordinary admission still own Stop
        // confirmation, cleanup, and delivery; this click only records intent.
        if (locked.state !== "deferred" ||
            !locked.queue.entries.length ||
            (locked.activeRun && locked.activeRun.agentId !== locked.wake.agentId)) {
          throw conflict("This queue does not support interruption");
        }
        if (locked.activeRun?.status === "running" && locked.activeRun.id !== req.body.targetRunId) {
          throw conflict("The queued message targets a stale run", { code: "queued_comment_stale_target" });
        }
        // A run that has not started its first provider turn takes these
        // messages into that turn. Stopping it would only discard its setup.
        if (locked.activeRun && !issue.conversationAgentId && issue.executionRunId === locked.activeRun.id &&
            deferredWakeJoinsFirstTurn(locked.wake, locked.activeRun) &&
            await firstTurnTakesAllQueuedComments(tx, { companyId: issue.companyId, issueId: issue.id,
              responsibleUserId: locked.activeRun.responsibleUserId,
              commentIds: queuedCommentIdsFromWakePayload(locked.wake.payload) }) &&
            await runAcceptsFirstTurnQueuedInput(tx, locked.activeRun)) {
          return { firstTurnRunId: locked.activeRun.id };
        }
        // The click is durable fresh user intent, including when the message
        // predates a failed run's stop. Keep its content and original attribution.
        await notifyDeferredExecutionWork(tx, { companyId: issue.companyId, requestId: locked.wake.id });
        await tx.update(agentWakeupRequests).set({
          payload: { ...readObject(locked.wake.payload), queuedCommentInterrupt: {
            actorId: actor.actorId, requestedAt: new Date().toISOString(),
            ...(locked.queue.protocol === "paperclip_runner_v1" && locked.activeRun?.status === "running"
              ? { targetRunId: locked.activeRun.id } : {}),
          } },
          updatedAt: new Date(),
        }).where(eq(agentWakeupRequests.id, locked.wake.id));
        return { runToInterrupt: locked.activeRun?.status === "running" ? locked.activeRun.id : null };
      }));
      const firstTurnRunId = "firstTurnRunId" in interruptPlan ? interruptPlan.firstTurnRunId : null;
      const runToInterrupt = "runToInterrupt" in interruptPlan ? interruptPlan.runToInterrupt : null;
      // Never hold the issue lock while joining the adapter. Queue edits and
      // discards stay authoritative until the dispatcher claims the successor.
      const options = operatorInterruptCancelOptions({ issueId: issue.id, actor });
      if (runToInterrupt) await heartbeat.cancelRun(runToInterrupt, "Interrupted to send queued messages", {
        ...options,
        suppressImmediateRecovery: true,
        resultJson: { ...options.resultJson, queuedCommentInterruptQueueId: req.body.queueId },
      });
      if (!firstTurnRunId) await heartbeat.resumeQueuedCommentInterrupt(issue.companyId, req.body.queueId, { retryCleanup: true });
      await logActivity(db, {
        companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        agentId: actor.agentId, runId: actor.runId, agentApiKeyId: actor.agentApiKeyId,
        action: "issue.queued_comments_interrupted", entityType: "issue", entityId: issue.id,
        details: { queueId: req.body.queueId, targetRunId: req.body.targetRunId,
          ...(firstTurnRunId ? { deliveredWithFirstTurnOfRunId: firstTurnRunId } : {}) },
      });
      const currentIssue = await svc.getById(issue.id);
      const queue = await queuedCommentQueue.readBoardQueue({
        executor: db, issue: currentIssue ?? issue,
        activeRun: await resolveActiveIssueRun(currentIssue ?? issue), actor,
      });
      if (firstTurnRunId && queue.state === "deferred" && queue.entries.length > 0) {
        queue.executionWait = { reason: "first_turn_pending",
          message: "The agent is still starting. These messages will be included in its first turn." };
      }
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, queue));
    },
  );

  router.post(
    "/issues/:id/queued-comments/:commentId/steer",
    validate(queuedCommentSteeringTargetSchema),
    async (req, res) => {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const commentId = req.params.commentId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (issue.conversationAgentId) throw conflict("Conversation messages are processed in order at turn boundaries");
      const decision = await decideIssueAccess(req, issue, "issue:comment");
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      const actor = getActorInfo(req);
      const { queue, turnId, duplicate } = await runQueuedCommentMutation(() =>
        queuedCommentQueue.steerQueuedComment({
          issue, actor, commentId, queueId: req.body.queueId, revision: req.body.revision, targetRunId: req.body.targetRunId,
        }),
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.queued_comment_steered",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId,
          targetRunId: req.body.targetRunId,
          turnId,
          duplicate,
        },
      });
      res.json(
        await runRedactions.redactForIssue(issue.companyId, issue.id, queue),
      );
    },
  );

  router.delete(
    "/issues/:id/queued-comments/:commentId",
    validate(queuedCommentMutationTargetSchema),
    async (req, res) => {
      if (req.actor.type === "agent") {
        // Agents never use this board route. Check visibility first so a denial
        // never confirms a task the agent cannot read.
        const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
        if (!issue) return;
        if (!(await assertIssueReadAllowed(req, res, issue))) return;
        const comment = await svc.getComment(req.params.commentId as string);
        if (!comment || comment.issueId !== issue.id) {
          res.status(404).json({ error: "Comment not found" });
          return;
        }
        if (comment.authorAgentId && comment.authorAgentId === req.actor.agentId) {
          throw forbidden(
            "Agents discard their own queued comments with "
              + `DELETE /api/issues/${issue.id}/comments/${comment.id}?mode=cancel, not this user route.`,
          );
        }
        throw forbidden(queuedCommentDiscardDenial(issue, comment));
      }
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("User context required");
      const id = req.params.id as string;
      const commentId = req.params.commentId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      const actor = getActorInfo(req);
      const result = await runQueuedCommentMutation(() =>
        queuedCommentQueue.discardQueuedComment({
          issue: buildQueuedCommentIssueContext(issue),
          actor,
          commentId,
          queueId: req.body.queueId,
          revision: req.body.revision,
          now: new Date(),
          logActivity: true,
        }),
      );
      publishActivity(result.activityPublication as ActivityPublication);
      // Telemetry is best-effort background work; it must not delay the
      // response with a slow lookup, so fire it and do not await it.
      if (result.cancelledRun) {
        void emitAgentTaskRunById(db, { runId: result.cancelledRun.id, companyId: issue.companyId });
      }
      res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, result.queue));
    },
  );
}
