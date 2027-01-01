import type { Request, Response, Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
  documentAnnotationCommentReactionSchema,
  updateDocumentAnnotationThreadSchema,
  type DocumentAnnotationThread,
} from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { documentAnnotationService } from "../services/document-annotations.js";
import { resolveRecordServiceActor } from "../services/index.js";
import { recordDocumentReviewService } from "../services/records/record-document-review.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import type { registerRecordHistoryRoutes } from "./records-history.js";

export function registerRecordDocumentReviewRoutes({ router, db, logMutation }: {
  router: Router;
  db: Db;
  logMutation: Parameters<typeof registerRecordHistoryRoutes>[0]["logMutation"];
}): void {
  const review = recordDocumentReviewService(db);
  const annotations = documentAnnotationService(db);

  async function readTarget(req: Request) {
    const { companyId, recordId, threadId, commentId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId!);
    const actor = await resolveRecordServiceActor(db, req, companyId!, { allowLowTrustRecordBoundary: true });
    const { actorType, actorId } = getActorInfo(req);
    return { companyId: companyId!, recordId: recordId!, threadId: threadId!, commentId: commentId!, actor, viewer: { actorType, actorId } };
  }

  const describe = ({ id, documentId, documentKey, status, suggestionOutcome }: DocumentAnnotationThread) => ({
    documentId,
    documentKey,
    threadId: id,
    status,
    ...(suggestionOutcome ? { suggestionOutcome } : {}),
  });

  router.get("/companies/:companyId/records/:recordId/document/annotations", async (req, res) => {
    const { companyId, recordId, actor, viewer } = await readTarget(req);
    const { status } = req.query;
    res.json(await review.listThreads(companyId, recordId, actor, {
      status: status === "resolved" || status === "all" ? status : "open",
      includeComments: req.query.includeComments === "true",
      viewer,
    }));
  });

  router.get("/companies/:companyId/records/:recordId/document/annotations/:threadId", async (req, res) => {
    const { companyId, recordId, threadId, actor, viewer } = await readTarget(req);
    const thread = await review.getThread(companyId, recordId, threadId, actor, viewer);
    if (!thread) throw notFound("Annotation thread not found");
    res.json(thread);
  });

  router.post("/companies/:companyId/records/:recordId/document/annotations", validate(createDocumentAnnotationThreadSchema), async (req, res) => {
    const { companyId, recordId, actor } = await readTarget(req);
    const thread = await review.createThread(companyId, recordId, req.body, actor);
    const [comment] = thread.comments;
    await logMutation(req, companyId, "record.document_annotation_thread_created", "record", recordId, {
      ...describe(thread),
      kind: thread.kind,
      commentId: comment?.id ?? null,
      revisionNumber: thread.currentRevisionNumber,
      quote: thread.selectedText.slice(0, 240),
      ...(comment?.askedAgentId ? { askedAgentId: comment.askedAgentId } : {}),
    });
    res.status(201).json(thread);
  });

  router.post("/companies/:companyId/records/:recordId/document/annotations/:threadId/comments", validate(createDocumentAnnotationCommentSchema), async (req, res) => {
    const { companyId, recordId, threadId, actor } = await readTarget(req);
    const { thread, comment } = await review.addComment(companyId, recordId, threadId, req.body, actor);
    await logMutation(req, companyId, "record.document_annotation_comment_added", "record", recordId, {
      ...describe(thread),
      commentId: comment.id,
      bodySnippet: comment.body.slice(0, 120),
      ...(comment.askedAgentId ? { askedAgentId: comment.askedAgentId } : {}),
    });
    res.status(201).json(comment);
  });

  router.patch("/companies/:companyId/records/:recordId/document/annotations/:threadId", validate(updateDocumentAnnotationThreadSchema), async (req, res) => {
    const { companyId, recordId, threadId, actor } = await readTarget(req);
    const thread = await review.updateThread(companyId, recordId, threadId, req.body, actor);
    const change = req.body.suggestion
      ? "document_suggestion_updated"
      : thread.status === "resolved" ? "document_annotation_thread_resolved" : "document_annotation_thread_reopened";
    await logMutation(req, companyId, `record.${change}`, "record", recordId, describe(thread));
    res.json(thread);
  });

  const setReaction = (present: boolean) => async (req: Request, res: Response) => {
    const { companyId, recordId, threadId, commentId, actor, viewer } = await readTarget(req);
    const reaction = documentAnnotationCommentReactionSchema.parse(req.params.reaction);
    await review.assertMayReact(companyId, recordId, actor);
    const { changed, thread, comment } = await annotations.setCommentReaction({
      target: { kind: "record", recordId },
      threadId,
      commentId,
      reaction,
      present,
      actor: { ...viewer, agentId: actor.agentId, userId: actor.userId },
    });
    if (changed) {
      const change = present ? "reaction_added" : "reaction_removed";
      await logMutation(req, companyId, `record.document_annotation_comment_${change}`, "record", recordId, {
        ...describe(thread),
        commentId,
        reaction,
      });
    }
    res.json(comment);
  };
  router.put("/companies/:companyId/records/:recordId/document/annotations/:threadId/comments/:commentId/reactions/:reaction", setReaction(true));
  router.delete("/companies/:companyId/records/:recordId/document/annotations/:threadId/comments/:commentId/reactions/:reaction", setReaction(false));
}
