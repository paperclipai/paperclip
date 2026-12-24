import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { type Request, type Response } from "express";
import { documentAnnotationCommentReactionSchema, issueDocumentKeySchema } from "@paperclipai/shared";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { getAccessibleResource } from "./authz.js";
import { isClosedIssueStatus } from "./issue-interaction-wakes.js";
import type { documentAnnotationService } from "../services/index.js";
import type { heartbeatService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  annotationActorInput: (...args: any[]) => any;
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  documentAnnotationsSvc: ReturnType<typeof documentAnnotationService>;
  heartbeat: ReturnType<typeof heartbeatService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueAnnotationReactionRoutes(ctx: Ctx) {
  const { annotationActorInput, assertAgentIssueMutationAllowed, db, documentAnnotationsSvc, heartbeat, svc } = ctx;
  const router = ctx.router;
  async function setIssueAnnotationCommentReaction(
    req: Request,
    res: Response,
    present: boolean,
  ) {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(
      String(req.params.key ?? "")
        .trim()
        .toLowerCase(),
    );
    if (!keyParsed.success) {
      res.status(400).json({
        error: "Invalid document key",
        details: keyParsed.error.issues,
      });
      return;
    }
    const reactionParsed = documentAnnotationCommentReactionSchema.safeParse(
      req.params.reaction,
    );
    if (!reactionParsed.success) {
      res.status(400).json({
        error: "Invalid reaction",
        details: reactionParsed.error.issues,
      });
      return;
    }

    const { actor, annotationActor } = annotationActorInput(req);
    const result = await documentAnnotationsSvc.setCommentReaction({
      target: { kind: "issue", issueId: issue.id, key: keyParsed.data },
      threadId: req.params.threadId as string,
      commentId: req.params.commentId as string,
      reaction: reactionParsed.data,
      present,
      actor: annotationActor,
    });
    if (result.changed) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: present
          ? "issue.document_annotation_comment_reaction_added"
          : "issue.document_annotation_comment_reaction_removed",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: keyParsed.data,
          documentKey: keyParsed.data,
          documentId: result.thread.documentId,
          threadId: result.thread.id,
          commentId: result.comment.id,
          reaction: reactionParsed.data,
        },
      });
    }

    const questionWakeAgentId = result.questionWakeAgentId ?? issue.assigneeAgentId;
    const chatOwnerAllowed =
      !issue.conversationAgentId || issue.conversationUserId === actor.actorId;
    if (
      present &&
      result.firstAdd &&
      !result.questionWakeSuppressed &&
      reactionParsed.data === "question" &&
      actor.actorType === "user" &&
      questionWakeAgentId &&
      chatOwnerAllowed &&
      !isClosedIssueStatus(issue.status)
    ) {
      await heartbeat.wakeup(questionWakeAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: {
          issueId: issue.id,
          annotationCommentId: result.comment.id,
          annotationThreadId: result.thread.id,
          annotationReaction: "question",
          mutation: "annotation_reaction",
        },
        allowRunCoalescing: false,
        ...(result.questionWakeRequestId ? { executionWaitRequestId: result.questionWakeRequestId } : {}),
        requestedByActorType: actor.actorType,
        requestedByActorId: actor.actorId,
        contextSnapshot: {
          issueId: issue.id,
          taskId: issue.id,
          annotationCommentId: result.comment.id,
          annotationThreadId: result.thread.id,
          annotationReaction: "question",
          annotationReactionUserId: actor.actorId,
          source: "issue.document_annotation_reaction",
          wakeReason: "issue_commented",
        },
      }).catch((err: unknown) => {
        logger.warn(
          { err, issueId: issue.id, annotationCommentId: result.comment.id },
          "failed to wake assignee for an annotation question reaction",
        );
      });
    }

    res.json(result.comment);
  }

  router.put(
    "/issues/:id/documents/:key/annotations/:threadId/comments/:commentId/reactions/:reaction",
    async (req, res) => setIssueAnnotationCommentReaction(req, res, true),
  );

  router.delete(
    "/issues/:id/documents/:key/annotations/:threadId/comments/:commentId/reactions/:reaction",
    async (req, res) => setIssueAnnotationCommentReaction(req, res, false),
  );
}
