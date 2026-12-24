import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { createDocumentAnnotationCommentSchema, createDocumentAnnotationThreadSchema, issueDocumentKeySchema, updateDocumentAnnotationThreadSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { isLowTrustQuarantined, sanitizeQuarantinedDocumentForHigherTrust } from "../services/source-trust.js";
import { summarizeIssueReferenceActivityDetails, summarizeIssueRelationForActivity } from "./issue-interaction-wakes.js";
import type { documentAnnotationService } from "../services/index.js";
import type { documentService } from "../services/index.js";
import type { issueReferenceService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  annotationActorInput: (...args: any[]) => any;
  annotationReactionViewer: (...args: any[]) => any;
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  documentAnnotationsSvc: ReturnType<typeof documentAnnotationService>;
  documentsSvc: ReturnType<typeof documentService>;
  getIssueById: (...args: any[]) => any;
  getIssueReadAccessContext: (...args: any[]) => any;
  issueReferencesSvc: ReturnType<typeof issueReferenceService>;
  parseBooleanQuery: (...args: any[]) => any;
  recordAgentChildTaskRead: (...args: any[]) => Promise<any>;
  router: Router;
  shouldIncludeDocumentAnnotationComments: (...args: any[]) => any;
  shouldIncludeDocumentAnnotations: (...args: any[]) => any;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueDocumentReadRoutes(ctx: Ctx) {
  const { annotationActorInput, annotationReactionViewer, assertAgentIssueMutationAllowed, assertIssueReadAllowed, db, documentAnnotationsSvc, documentsSvc, getIssueById, getIssueReadAccessContext, issueReferencesSvc, parseBooleanQuery, recordAgentChildTaskRead, shouldIncludeDocumentAnnotationComments, shouldIncludeDocumentAnnotations, shouldRedactLowTrustForHeartbeatContext, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/documents", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const docs = await documentsSvc.listIssueDocuments(issue.id, {
      companyId: issue.companyId,
      includeSystem: req.query.includeSystem === "true",
    });
    const redactLowTrust =
      req.actor.type === "agent" && docs.some((doc) => isLowTrustQuarantined(doc.sourceTrust))
        ? await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req))
        : false;
    await recordAgentChildTaskRead(db, req, issue);
    res.json(redactLowTrust ? docs.map(sanitizeQuarantinedDocumentForHigherTrust) : docs);
  });

  router.get("/issues/:id/documents/:key", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const rawDoc = await documentsSvc.getIssueDocumentByKey(issue.id, keyParsed.data);
    if (!rawDoc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    const redactLowTrust =
      req.actor.type === "agent" && isLowTrustQuarantined(rawDoc.sourceTrust)
        ? await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req))
        : false;
    const doc = redactLowTrust ? sanitizeQuarantinedDocumentForHigherTrust(rawDoc) : rawDoc;
    if (!shouldIncludeDocumentAnnotations(req)) {
      await recordAgentChildTaskRead(db, req, issue);
      res.json(doc);
      return;
    }
    const annotations = await documentAnnotationsSvc.listThreadsForIssueDocument(issue.id, keyParsed.data, {
      status: "open",
      includeComments: shouldIncludeDocumentAnnotationComments(req),
      viewer: annotationReactionViewer(req),
    });
    await recordAgentChildTaskRead(db, req, issue);
    res.json({ ...doc, annotations });
  });

  router.get("/issues/:id/documents/:key/annotations", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const status = req.query.status === "resolved" || req.query.status === "all" ? req.query.status : "open";
    const threads = await documentAnnotationsSvc.listThreadsForIssueDocument(issue.id, keyParsed.data, {
      status,
      includeComments: parseBooleanQuery(req.query.includeComments),
      viewer: annotationReactionViewer(req),
    });
    res.json(threads);
  });

  router.post(
    "/issues/:id/documents/:key/annotations",
    validate(createDocumentAnnotationThreadSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (
        !(await assertAgentIssueMutationAllowed(req, res, issue, {
          allowVisibleIssueWrite: true,
        }))
      )
        return;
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

      const { actor, annotationActor } = annotationActorInput(req);
      const referenceSummaryBefore =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const thread = await documentAnnotationsSvc.createThread(
        issue.id,
        keyParsed.data,
        req.body,
        annotationActor,
      );
      const firstComment = thread.comments[0];
      if (firstComment)
        await issueReferencesSvc.syncAnnotationComment(firstComment.id);
      const referenceSummaryAfter =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        referenceSummaryBefore,
        referenceSummaryAfter,
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_thread_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          commentId: firstComment?.id ?? null,
          revisionNumber: thread.currentRevisionNumber,
          quote: thread.selectedText.slice(0, 240),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
          }),
        },
      });

      res.status(201).json(thread);
    },
  );

  router.get(
    "/issues/:id/documents/:key/annotations/:threadId",
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        getIssueById(req, id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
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
      const thread = await documentAnnotationsSvc.getThreadForIssueDocument(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        annotationReactionViewer(req),
      );
      if (!thread) {
        res.status(404).json({ error: "Annotation thread not found" });
        return;
      }
      res.json(thread);
    },
  );

  router.post(
    "/issues/:id/documents/:key/annotations/:threadId/comments",
    validate(createDocumentAnnotationCommentSchema),
    async (req, res) => {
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

      const { actor, annotationActor } = annotationActorInput(req);
      const referenceSummaryBefore =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const comment = await documentAnnotationsSvc.addComment(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await issueReferencesSvc.syncAnnotationComment(comment.id);
      const referenceSummaryAfter =
        await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        referenceSummaryBefore,
        referenceSummaryAfter,
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_comment_added",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: keyParsed.data,
          documentKey: keyParsed.data,
          threadId: comment.threadId,
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
              summarizeIssueRelationForActivity,
            ),
          }),
        },
      });

      res.status(201).json(comment);
    },
  );

  router.patch(
    "/issues/:id/documents/:key/annotations/:threadId",
    validate(updateDocumentAnnotationThreadSchema),
    async (req, res) => {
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
      const { actor, annotationActor } = annotationActorInput(req);
      const thread = await documentAnnotationsSvc.updateThread(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action:
          thread.status === "resolved"
            ? "issue.document_annotation_thread_resolved"
            : "issue.document_annotation_thread_reopened",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          status: thread.status,
        },
      });
      res.json(thread);
    },
  );
}
