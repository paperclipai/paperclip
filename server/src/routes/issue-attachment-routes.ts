import type { StorageService } from "../storage/index.js";
import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { type Request } from "express";
import multer from "multer";
import { createIssueAttachmentMetadataSchema } from "@paperclipai/shared";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { forbidden, HttpError } from "../errors.js";
import { assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";
import { formatAttachmentSize, isAllowedContentType, MAX_ATTACHMENT_BYTES, normalizeUploadAttachmentContentType, SVG_CONTENT_TYPE } from "../attachment-types.js";
import { sanitizeSvgBuffer } from "./assets.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertDeliverableMutationAllowedByRunContext: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  getIssueReadAccessContext: (...args: any[]) => any;
  router: Router;
  runSingleFileUpload: (...args: any[]) => Promise<any>;
  storage: StorageService;
  svc: ReturnType<typeof issueService>;
  withContentPath: (...args: any[]) => any;
} & Record<string, any>;

export function registerIssueAttachmentRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, assertIssueReadAllowed, db, getIssueReadAccessContext, runSingleFileUpload, storage, svc, withContentPath } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/attachments", async (req, res) => {
    const issueId = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, issueId),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const attachments = await svc.listAttachments(issueId, issue.companyId);
    res.json(attachments.map(withContentPath));
  });

  router.post(
    "/companies/:companyId/issues/:issueId/attachments",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const issueId = req.params.issueId as string;
      assertCompanyAccess(req, companyId);
      const issue = await svc.getById(issueId);
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      if (issue.companyId !== companyId) {
        res.status(422).json({ error: "Issue does not belong to company" });
        return;
      }
      if (issue.conversationAgentId && req.actor.type === "board" && req.actor.userId !== issue.conversationUserId) {
        throw forbidden("Only the conversation owner can upload attachments");
      }
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;

      try {
        await runSingleFileUpload(req, res, MAX_ATTACHMENT_BYTES);
      } catch (err) {
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            res.status(422).json({
              error: `Attachment is larger than the ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} limit`,
            });
            return;
          }
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }

      const file = (
        req as Request & {
          file?: { mimetype: string; buffer: Buffer; originalname: string };
        }
      ).file;
      if (!file) {
        res.status(400).json({ error: "Missing file field 'file'" });
        return;
      }
      const contentType = normalizeUploadAttachmentContentType({
        contentType: file.mimetype,
        originalFilename: file.originalname,
        inferCommonExtensions: true,
        isAllowedContentType: (candidate) =>
          candidate === SVG_CONTENT_TYPE || isAllowedContentType(candidate),
      });
      if (contentType !== SVG_CONTENT_TYPE && !isAllowedContentType(contentType)) {
        res.status(422).json({
          error: `Unsupported file type: ${contentType || "unknown"}`,
        });
        return;
      }
      if (file.buffer.length <= 0) {
        res.status(422).json({ error: "Attachment is empty" });
        return;
      }
      let fileBody = file.buffer;
      if (contentType === SVG_CONTENT_TYPE) {
        const sanitized = sanitizeSvgBuffer(file.buffer);
        if (!sanitized || sanitized.length <= 0) {
          res.status(422).json({ error: "SVG could not be sanitized" });
          return;
        }
        fileBody = sanitized;
      }

      const parsedMeta = createIssueAttachmentMetadataSchema.safeParse(
        req.body ?? {},
      );
      if (!parsedMeta.success) {
        res.status(400).json({
          error: "Invalid attachment metadata",
          details: parsedMeta.error.issues,
        });
        return;
      }

      const actor = getActorInfo(req);
      const stored = await storage.putFile({
        companyId,
        namespace: `issues/${issueId}`,
        originalFilename: file.originalname || null,
        contentType,
        body: fileBody,
      });

      let attachment: Awaited<ReturnType<typeof svc.createAttachment>>;
      try {
        attachment = await svc.createAttachment({
          issueId,
          issueCommentId: parsedMeta.data.issueCommentId ?? null,
          issueLevel: parsedMeta.data.issueLevel === true,
          provider: stored.provider,
          objectKey: stored.objectKey,
          contentType: stored.contentType,
          byteSize: stored.byteSize,
          sha256: stored.sha256,
          originalFilename: stored.originalFilename,
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          createdByRunId: actor.runId,
        });
      } catch (err) {
        // A known 4xx means the registration transaction definitely rejected
        // the request, so the just-written object is orphaned and safe to
        // remove. An unexpected/database error is ambiguous: COMMIT may have
        // succeeded even if the response was lost, and deleting the object in
        // that case would corrupt a durable attachment row.
        if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
          try {
            await storage.deleteObject(companyId, stored.objectKey);
          } catch (cleanupErr) {
            logger.warn(
              { cleanupErr, companyId, issueId },
              "failed to remove stored object after attachment registration was rejected",
            );
          }
        }
        throw err;
      }

      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.attachment_added",
        entityType: "issue",
        entityId: issueId,
        details: {
          attachmentId: attachment.id,
          originalFilename: attachment.originalFilename,
          contentType: attachment.contentType,
          byteSize: attachment.byteSize,
        },
      });

      if (attachment.artifactWorkProductId) {
        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.work_product_created",
          entityType: "issue",
          entityId: issueId,
          details: {
            workProductId: attachment.artifactWorkProductId,
            type: "artifact",
            provider: "paperclip",
            source: "run_attachment_upload",
          },
        });
      }

      const {
        artifactWorkProductId: _artifactWorkProductId,
        ...attachmentResponse
      } = attachment;
      res.status(201).json(withContentPath(attachmentResponse));
    },
  );
}
