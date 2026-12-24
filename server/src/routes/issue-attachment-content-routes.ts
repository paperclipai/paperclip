import type { StorageService } from "../storage/index.js";
import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { confirmMcpAttachmentCleanup, type McpAttachmentCleanup } from "../services/public-mcp/upload-cleanup.js";
import { parseAttachmentThumbnailSizeQuery, tryServeAttachmentThumbnail } from "../services/attachment-thumbnail.js";
import { isMarkdownAttachmentContent } from "@paperclipai/shared";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { isInlineAttachmentContentType } from "../attachment-types.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertDeliverableMutationAllowedByRunContext: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  parseAttachmentRangeHeader: (...args: any[]) => any;
  parseBooleanQuery: (...args: any[]) => any;
  resolveAttachmentResponseContentType: (...args: any[]) => any;
  router: Router;
  storage: StorageService;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueAttachmentContentRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, assertIssueReadAllowed, db, parseAttachmentRangeHeader, parseBooleanQuery, resolveAttachmentResponseContentType, storage, svc } = ctx;
  const router = ctx.router;
  router.get("/attachments/:attachmentId/content", async (req, res, next) => {
    const attachmentId = req.params.attachmentId as string;
    const attachment = await getAccessibleResource(
      req,
      res,
      svc.getAttachmentById(attachmentId),
      "Attachment not found",
    );
    if (!attachment) return;
    const issue = await svc.getById(attachment.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const parsedThumbnailSize = parseAttachmentThumbnailSizeQuery(req.query.size);
    if (!parsedThumbnailSize.ok) {
      res.status(400).json({ error: "Invalid size query parameter" });
      return;
    }

    const forceDownload = parseBooleanQuery(req.query.download);
    const thumbnailOutcome = await tryServeAttachmentThumbnail({
      req,
      res,
      next,
      storage,
      attachment,
      requestedSize: parsedThumbnailSize.size,
      forceDownload,
      resolveResponseContentType: (objectContentType) =>
        resolveAttachmentResponseContentType({
          storedContentType: attachment.contentType,
          objectContentType,
          originalFilename: attachment.originalFilename,
        }),
    });
    if (thumbnailOutcome === "handled") return;

    const contentLength = attachment.byteSize;
    const range = parseAttachmentRangeHeader(
      typeof req.headers.range === "string" ? req.headers.range : undefined,
      contentLength,
    );
    res.setHeader("Accept-Ranges", "bytes");
    if (range.kind === "invalid") {
      res.setHeader("Content-Range", `bytes */${contentLength}`);
      res.status(416).end();
      return;
    }

    const object = await storage.getObject(
      attachment.companyId,
      attachment.objectKey,
      range.kind === "range"
        ? { range: { start: range.start, end: range.end } }
        : undefined,
    );
    const responseContentType = resolveAttachmentResponseContentType({
      storedContentType: attachment.contentType,
      objectContentType: object.contentType,
      originalFilename: attachment.originalFilename,
    });
    // Markdown bodies are stored as UTF-8; declare the charset so inline
    // (raw) views do not mojibake. SVG/inline checks below stay on the bare type.
    const isMarkdownResponse = isMarkdownAttachmentContent({
      contentType: responseContentType,
      originalFilename: attachment.originalFilename,
    });
    // Express formats filenames with an encoded Unicode parameter when needed.
    res.attachment(attachment.originalFilename ?? "attachment");
    res.setHeader(
      "Content-Type",
      isMarkdownResponse
        ? `${responseContentType}; charset=utf-8`
        : responseContentType,
    );
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const inlineSafe = isInlineAttachmentContentType(responseContentType);
    if (!inlineSafe) {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    }
    const disposition = forceDownload || !inlineSafe ? "attachment" : "inline";
    res.setHeader(
      "Content-Disposition",
      String(res.getHeader("Content-Disposition")).replace(/^attachment;/, `${disposition};`),
    );

    object.stream.on("error", (err) => {
      next(err);
    });
    if (range.kind === "range") {
      const rangeLength = range.end - range.start + 1;
      res.status(206);
      res.setHeader("Content-Length", String(rangeLength));
      res.setHeader(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${contentLength}`,
      );
      object.stream.pipe(res);
      return;
    }

    res.setHeader(
      "Content-Length",
      String(contentLength || object.contentLength || 0),
    );
    object.stream.pipe(res);
  });

  router.delete("/attachments/:attachmentId", async (req, res) => {
    const attachmentId = req.params.attachmentId as string;
    const attachment = await getAccessibleResource(
      req,
      res,
      svc.getAttachmentById(attachmentId),
      "Attachment not found",
    );
    if (!attachment) return;
    const issue = await svc.getById(attachment.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue)))
      return;

    let mcpCleanup: McpAttachmentCleanup | null = null;
    try {
      await storage.deleteObject(attachment.companyId, attachment.objectKey);
      mcpCleanup = await confirmMcpAttachmentCleanup(db, storage, attachment);
    } catch (err) {
      logger.warn(
        { err, attachmentId },
        "storage delete failed while removing attachment",
      );
    }

    const removed = await svc.removeAttachment(attachmentId, { mcpCleanup, actorAgentId: req.actor.type === "agent" ? req.actor.agentId : null });
    if (!removed) {
      res.status(404).json({ error: "Attachment not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: removed.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.attachment_removed",
      entityType: "issue",
      entityId: removed.issueId,
      details: {
        attachmentId: removed.id,
      },
    });

    res.json({ ok: true });
  });
}
