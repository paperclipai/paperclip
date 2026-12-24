import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { and, desc, eq, inArray } from "drizzle-orm";
import { withAntigravitySwarmMarkers } from "../services/antigravity-swarm.js";
import { agentWakeupRequests } from "@paperclipai/db";
import { type IssueComment } from "@paperclipai/shared";
import { logActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { isLowTrustQuarantined, sanitizeQuarantinedCommentForHigherTrust } from "../services/source-trust.js";
import { queuedCommentIdsFromWakePayload } from "../services/issue-queued-comment-queue.js";
import { readObject } from "./issue-route-values.js";
import type { createIssueQueuedCommentHelpers } from "./issue-queued-comment-helpers.js";
import type { decisionTrainingService } from "../services/decision-training.js";
import type { documentAnnotationService } from "../services/index.js";
import type { externalObjectService } from "../services/external-objects.js";
import type { issueReferenceService } from "../services/index.js";
import type { createQueuedCommentQueue } from "../modules/wake-queue/index.js";
import type { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  buildQueuedCommentIssueContext: ReturnType<typeof createIssueQueuedCommentHelpers>["buildQueuedCommentIssueContext"];
  db: Db;
  decisionTrainingSvc: ReturnType<typeof decisionTrainingService>;
  documentAnnotationsSvc: ReturnType<typeof documentAnnotationService>;
  externalObjectsSvc: ReturnType<typeof externalObjectService>;
  getIssueReadAccessContext: (...args: any[]) => any;
  isQueuedIssueCommentForActiveRun: (...args: any[]) => any;
  issueReferencesSvc: ReturnType<typeof issueReferenceService>;
  queuedCommentDiscardDenial: (...args: any[]) => any;
  queuedCommentQueue: ReturnType<typeof createQueuedCommentQueue>;
  resolveActiveIssueRun: (...args: any[]) => Promise<any>;
  router: Router;
  runQueuedCommentMutation: ReturnType<typeof createIssueQueuedCommentHelpers>["runQueuedCommentMutation"];
  runRedactions: ReturnType<typeof createRunSecretRedactionRegistry>;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueCommentMutationRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertIssueReadAllowed, buildQueuedCommentIssueContext, db, decisionTrainingSvc, documentAnnotationsSvc, externalObjectsSvc, getIssueReadAccessContext, isQueuedIssueCommentForActiveRun, issueReferencesSvc, queuedCommentDiscardDenial, queuedCommentQueue, resolveActiveIssueRun, runQueuedCommentMutation, runRedactions, shouldRedactLowTrustForHeartbeatContext, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/comments/:commentId", async (req, res) => {
    const commentId = req.params.commentId as string;
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const comment = await svc.getComment(commentId);
    if (!comment || comment.issueId !== issue.id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }
    const redactLowTrust =
      req.actor.type === "agent" && isLowTrustQuarantined(comment.sourceTrust)
        ? await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req))
        : false;
    const visibleComment = redactLowTrust ? sanitizeQuarantinedCommentForHigherTrust(comment) : comment;
    const [marked] = await withAntigravitySwarmMarkers(db, issue.companyId, issue.id, [visibleComment]);
    res.json(await runRedactions.redactForIssue(issue.companyId, issue.id, marked));
  });

  router.delete("/issues/:id/comments/:commentId", async (req, res) => {
    const id = req.params.id as string;
    const commentId = req.params.commentId as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;

    const comment = await svc.getComment(commentId);
    if (!comment || comment.issueId !== id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }

    const actor = getActorInfo(req);
    const actorOwnsComment =
      actor.actorType === "agent"
        ? comment.authorAgentId === actor.agentId
        : comment.authorUserId === actor.actorId;
    const deleteMode = req.query.mode === "cancel" ? "cancel" : "delete";

    const authoritativeQueueWake = issue.assigneeAgentId
      ? await db
          .select()
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, issue.companyId),
              eq(agentWakeupRequests.agentId, issue.assigneeAgentId),
              inArray(agentWakeupRequests.status, [
                "deferred_issue_execution",
                "queued",
                "claimed",
                "succeeded",
                "failed",
              ]),
            ),
          )
          .orderBy(desc(agentWakeupRequests.requestedAt))
          .then(
            (rows) =>
              rows.find(
                (wake) =>
                  readObject(wake.payload).issueId === issue.id &&
                  queuedCommentIdsFromWakePayload(wake.payload).includes(
                    commentId,
                  ),
              ) ?? null,
          )
      : null;
    const activeRun = await resolveActiveIssueRun(issue);
    const pendingQueueWake =
      authoritativeQueueWake &&
      ["deferred_issue_execution", "queued"].includes(
        authoritativeQueueWake.status,
      )
        ? authoritativeQueueWake
        : null;
    const isLegacyQueuedComment = activeRun
      ? isQueuedIssueCommentForActiveRun({ comment, activeRun })
      : false;
    if (deleteMode === "cancel" || pendingQueueWake || isLegacyQueuedComment) {
      if (!actorOwnsComment) {
        if (!(await assertIssueReadAllowed(req, res, issue))) return;
        res.status(403).json({
          error: queuedCommentDiscardDenial(issue, comment),
        });
        return;
      }

      const queueWakeForCancellation = deleteMode === "cancel"
        ? authoritativeQueueWake
        : pendingQueueWake;
      let removed: IssueComment | null;
      if (queueWakeForCancellation) {
        removed = (
          await runQueuedCommentMutation(() =>
            queuedCommentQueue.discardQueuedComment({
              issue: buildQueuedCommentIssueContext(issue),
              actor,
              commentId,
              queueId: queueWakeForCancellation.id,
              now: new Date(),
            }),
          )
        ).deleted;
      } else {
        removed = activeRun && isLegacyQueuedComment ? await svc.removeComment(commentId) : null;
      }
      if (!removed) {
        res.status(409).json({
          error: activeRun
            ? "Only queued comments can be canceled"
            : "Queued comment can no longer be canceled",
        });
        return;
      }
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.comment_cancelled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId: removed.id,
          bodySnippet: removed.body.slice(0, 120),
          identifier: issue.identifier,
          issueTitle: issue.title,
          source: "queue_cancel",
          queueId: queueWakeForCancellation?.id ?? null,
          queueTargetRunId:
            activeRun?.id ?? queueWakeForCancellation?.runId ?? null,
        },
      });

      res.json(removed);
      return;
    }

    if (!actorOwnsComment) {
      res
        .status(403)
        .json({ error: "Only the comment author can delete comments" });
      return;
    }

    if (comment.deletedAt) {
      res.json(comment);
      return;
    }

    let annotationCleanup = {
      deletedCommentIds: [] as string[],
      resolvedThreadIds: [] as string[],
    };
    const deleted = await svc.tombstoneComment(
      commentId,
      {
        actorType: actor.actorType,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
      {
        afterTombstone: async (deletedComment, tx) => {
          await issueReferencesSvc.syncComment(deletedComment.id, tx);
          await externalObjectsSvc.syncCommentSafely(deletedComment.id, tx);
          annotationCleanup =
            await documentAnnotationsSvc.cleanupForIssueCommentDeletion(
              issue.id,
              deletedComment.id,
              {
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentId: actor.agentId,
                userId: actor.actorType === "user" ? actor.actorId : null,
                runId: actor.runId,
              },
              tx,
            );
          await Promise.all(
            annotationCleanup.deletedCommentIds.map((annotationCommentId) =>
              Promise.all([
                issueReferencesSvc.deleteCommentSource(annotationCommentId, tx),
                externalObjectsSvc.syncCommentSafely(annotationCommentId, tx),
              ]),
            ),
          );
          await decisionTrainingSvc.scrubDeletedComments(
            {
              companyId: issue.companyId,
              issueId: issue.id,
              commentIds: [
                deletedComment.id,
                ...annotationCleanup.deletedCommentIds,
              ],
              deletedAt: deletedComment.deletedAt ?? new Date(),
            },
            tx,
          );
        },
      },
    );
    if (!deleted) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.comment_deleted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        commentId: deleted.id,
        identifier: issue.identifier,
        issueTitle: issue.title,
        source: "author_delete",
        deletedByType: actor.actorType,
        deletedByAgentId: actor.actorType === "agent" ? actor.agentId : null,
        deletedByUserId: actor.actorType === "user" ? actor.actorId : null,
        deletedByRunId: actor.runId,
        deletedAt: deleted.deletedAt,
        deletedAnnotationCommentIds: annotationCleanup.deletedCommentIds,
        resolvedAnnotationThreadIds: annotationCleanup.resolvedThreadIds,
      },
    });

    res.json(deleted);
  });
}
