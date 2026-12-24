import type { Db } from "@paperclipai/db";
import { recordMcpAttachmentCleanup, type McpAttachmentCleanup } from "./public-mcp/upload-cleanup.js";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { notifyIssueGraphRecovery } from "./issue-recovery-notifications.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyChatPublicationWork } from "./chat-work-notifications.js";
import { emitArtifactCreatedAfterCommit } from "./product-telemetry.js";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { chatPublications, assets, heartbeatRuns, issueAttachments, issueComments, issueWorkProducts, issues } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON } from "./heartbeat-run-summary.js";
import { projectSafeChatPublication } from "./chat-publication-projection.js";

type Ctx = {
  MAX_CHAT_PRESENTATION_ATTACHMENTS: any;
  db: Db;
  isExplicitExternalAgentComment: (...args: any[]) => any;
  listSelectedChatPresentationAttachments: (...args: any[]) => Promise<any>;
  options: any;
  resolveChatOriginPublicationBindings: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createIssueAttachmentServiceMethods(ctx: Ctx) {
  const { MAX_CHAT_PRESENTATION_ATTACHMENTS, db, isExplicitExternalAgentComment, listSelectedChatPresentationAttachments, options, resolveChatOriginPublicationBindings } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {

    createAttachment: async (input: {
      issueId: string;
      issueCommentId?: string | null;
      issueLevel?: boolean;
      provider: string;
      objectKey: string;
      contentType: string;
      byteSize: number;
      sha256: string;
      originalFilename?: string | null;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
      createdByRunId?: string | null;
    }) => {
      const issue = await db
        .select({ id: issues.id, companyId: issues.companyId, createdByUserId: issues.createdByUserId, responsibleUserId: issues.responsibleUserId })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");

      return db.transaction(async (tx) => {
        if (input.createdByAgentId && input.issueCommentId) {
          const [lockedIssue] = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.id, issue.id),
                eq(issues.companyId, issue.companyId),
              ),
            )
            .for("update");
          if (!lockedIssue) throw notFound("Issue not found");
        }
        await assertAgentInteraction(tx as unknown as Db, {
          companyId: issue.companyId, actorAgentId: input.createdByAgentId,
          operation: "edit", issueId: issue.id, lock: true,
        });
        const registeredRun =
          input.createdByRunId && isUuidLike(input.createdByRunId)
            ? await tx
                .select({
                  id: heartbeatRuns.id,
                  status: heartbeatRuns.status,
                })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.id, input.createdByRunId),
                    eq(heartbeatRuns.companyId, issue.companyId),
                    ...(input.createdByAgentId
                      ? [eq(heartbeatRuns.agentId, input.createdByAgentId)]
                      : []),
                  ),
                )
                .for("update")
                .then((rows) => rows[0] ?? null)
            : null;
        const registeredRunId = registeredRun?.id ?? null;
        const parentComment = input.issueCommentId
          ? await tx
              .select({
                id: issueComments.id,
                companyId: issueComments.companyId,
                issueId: issueComments.issueId,
                authorType: issueComments.authorType,
                authorAgentId: issueComments.authorAgentId,
                createdByRunId: issueComments.createdByRunId,
                metadata: issueComments.metadata,
              })
              .from(issueComments)
              .where(
                and(
                  eq(issueComments.id, input.issueCommentId),
                  isNull(issueComments.deletedAt),
                ),
              )
              .for("update")
              .then((rows) => rows[0] ?? null)
          : null;
        if (input.issueCommentId && !parentComment) {
          throw notFound("Issue comment not found");
        }
        if (
          parentComment &&
          (parentComment.companyId !== issue.companyId ||
            parentComment.issueId !== issue.id)
        ) {
          throw unprocessable(
            "Attachment comment must belong to same issue and company",
          );
        }
        if (input.createdByAgentId && parentComment) {
          if (
            !registeredRunId ||
            parentComment.authorType !== "agent" ||
            parentComment.authorAgentId !== input.createdByAgentId ||
            parentComment.createdByRunId !== registeredRunId
          ) {
            throw unprocessable(
              "Agent attachment comments must belong to the same agent and current run",
              { code: "issue_attachment_parent_run_mismatch" },
            );
          }
          const chatBindings = isExplicitExternalAgentComment(
            parentComment.metadata,
          )
            ? await resolveChatOriginPublicationBindings(
                tx,
                issue.companyId,
                issue.id,
                registeredRunId,
              )
            : [];
          if (chatBindings.length > 0) {
            const alreadySelected =
              await listSelectedChatPresentationAttachments(tx, {
                companyId: issue.companyId,
                issueId: issue.id,
                agentId: input.createdByAgentId,
                runId: registeredRunId,
              });
            if (alreadySelected.length >= MAX_CHAT_PRESENTATION_ATTACHMENTS) {
              throw unprocessable(
                `An agent run can select at most ${MAX_CHAT_PRESENTATION_ATTACHMENTS} attachments for one chat response`,
                {
                  code: "chat_attachment_selection_limit_exceeded",
                  limit: MAX_CHAT_PRESENTATION_ATTACHMENTS,
                  selectedCount: alreadySelected.length + 1,
                },
              );
            }
          }
        }
        await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
        const [asset] = await tx
          .insert(assets)
          .values({
            companyId: issue.companyId,
            provider: input.provider,
            objectKey: input.objectKey,
            contentType: input.contentType,
            byteSize: input.byteSize,
            sha256: input.sha256,
            originalFilename: input.originalFilename ?? null,
            createdByAgentId: input.createdByAgentId ?? null,
            createdByUserId: input.createdByUserId ?? null,
          })
          .returning();

        const [attachment] = await tx
          .insert(issueAttachments)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            assetId: asset.id,
            issueCommentId: input.issueCommentId ?? null,
            issueLevel: input.issueLevel === true && !input.issueCommentId,
            originatingRunId: registeredRunId,
          })
          .returning();
        const contentPath = `/api/attachments/${attachment.id}/content`;
        const [artifactWorkProduct] = registeredRunId
          ? await tx
              .insert(issueWorkProducts)
              .values({
                companyId: issue.companyId,
                issueId: issue.id,
                type: "artifact",
                provider: "paperclip",
                externalId: attachment.id,
                title: asset.originalFilename ?? "Attachment",
                status: "active",
                reviewState: "none",
                isPrimary: false,
                healthStatus: "unknown",
                metadata: {
                  attachmentId: attachment.id,
                  contentType: asset.contentType,
                  byteSize: asset.byteSize,
                  contentPath,
                  openPath: contentPath,
                  downloadPath: `${contentPath}?download=1`,
                  originalFilename: asset.originalFilename,
                },
                createdByRunId: registeredRunId,
              })
              .returning({ id: issueWorkProducts.id })
          : [];
        if (artifactWorkProduct) {
          emitArtifactCreatedAfterCommit({ companyId: issue.companyId, type: "artifact", provider: "paperclip", creationFlow: "run_deliverable",
            taskId: issue.id, task: issue, runOwnerUserId: input.createdByUserId });
        }

        if (
          input.createdByAgentId &&
          registeredRunId &&
          parentComment?.authorType === "agent" &&
          parentComment.authorAgentId === input.createdByAgentId &&
          parentComment.createdByRunId === registeredRunId &&
          parentComment.metadata?.authorizationReason ===
            CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON
        ) {
          const bindings = await resolveChatOriginPublicationBindings(
            tx,
            issue.companyId,
            issue.id,
            registeredRunId,
          );
          for (const binding of bindings) {
            await notifyChatPublicationWork(tx);
            await tx
              .insert(chatPublications)
              .values({
                companyId: issue.companyId,
                endpointId: binding.endpointId,
                conversationId: binding.conversationId,
                issueId: issue.id,
                commentId: parentComment.id,
                idempotencyKey: `attachment:${attachment.id}:${binding.endpointId}`,
                payload: projectSafeChatPublication({
                  classification: "external",
                  source: "agent_comment",
                  text: `Shared ${asset.originalFilename ?? "a file"}.`,
                  attachmentIds: [attachment.id],
                }),
                state: "pending",
              })
              .onConflictDoNothing();
          }
        }

        return {
          id: attachment.id,
          companyId: attachment.companyId,
          issueId: attachment.issueId,
          issueCommentId: attachment.issueCommentId,
          originatingRunId: attachment.originatingRunId,
          assetId: attachment.assetId,
          provider: asset.provider,
          objectKey: asset.objectKey,
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          sha256: asset.sha256,
          originalFilename: asset.originalFilename,
          createdByAgentId: asset.createdByAgentId,
          createdByUserId: asset.createdByUserId,
          createdAt: attachment.createdAt,
          updatedAt: attachment.updatedAt,
          artifactWorkProductId: artifactWorkProduct?.id ?? null,
        };
      });
    },

    listAttachments: async (issueId: string, companyId?: string) =>
      db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          originatingRunId: issueAttachments.originatingRunId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(companyId
          ? and(eq(issueAttachments.companyId, companyId), eq(issueAttachments.issueId, issueId))
          : eq(issueAttachments.issueId, issueId))
        .orderBy(desc(issueAttachments.createdAt)),

    listAttachmentsForIssues: async (companyId: string, issueIds: readonly string[]) => {
      const uniqueIds = [...new Set(issueIds)];
      const byIssue = new Map<string, Array<{
        id: string;
        companyId: string;
        issueId: string;
        issueCommentId: string | null;
        originatingRunId: string | null;
        assetId: string;
        provider: string;
        objectKey: string;
        contentType: string;
        byteSize: number;
        sha256: string;
        originalFilename: string | null;
        createdByAgentId: string | null;
        createdByUserId: string | null;
        createdAt: Date;
        updatedAt: Date;
      }>>(uniqueIds.map((id) => [id, []]));
      if (uniqueIds.length === 0) return byIssue;
      const rows = await db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          originatingRunId: issueAttachments.originatingRunId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(and(
          eq(issueAttachments.companyId, companyId),
          inArray(issueAttachments.issueId, uniqueIds),
        ))
        .orderBy(desc(issueAttachments.createdAt));
      for (const row of rows) {
        byIssue.get(row.issueId)?.push(row);
      }
      return byIssue;
    },

    getAttachmentById: async (id: string) =>
      db
        .select({
          id: issueAttachments.id,
          companyId: issueAttachments.companyId,
          issueId: issueAttachments.issueId,
          issueCommentId: issueAttachments.issueCommentId,
          originatingRunId: issueAttachments.originatingRunId,
          assetId: issueAttachments.assetId,
          provider: assets.provider,
          objectKey: assets.objectKey,
          contentType: assets.contentType,
          byteSize: assets.byteSize,
          sha256: assets.sha256,
          originalFilename: assets.originalFilename,
          createdByAgentId: assets.createdByAgentId,
          createdByUserId: assets.createdByUserId,
          createdAt: issueAttachments.createdAt,
          updatedAt: issueAttachments.updatedAt,
        })
        .from(issueAttachments)
        .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
        .where(eq(issueAttachments.id, id))
        .then((rows) => rows[0] ?? null),

    removeAttachment: async (id: string, options?: { mcpCleanup?: McpAttachmentCleanup | null; actorAgentId?: string | null }) =>
      db.transaction(async (tx) => {
        const existing = await tx
          .select({
            id: issueAttachments.id,
            companyId: issueAttachments.companyId,
            issueId: issueAttachments.issueId,
            issueCommentId: issueAttachments.issueCommentId,
            originatingRunId: issueAttachments.originatingRunId,
            assetId: issueAttachments.assetId,
            provider: assets.provider,
            objectKey: assets.objectKey,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
            sha256: assets.sha256,
            originalFilename: assets.originalFilename,
            createdByAgentId: assets.createdByAgentId,
            createdByUserId: assets.createdByUserId,
            createdAt: issueAttachments.createdAt,
            updatedAt: issueAttachments.updatedAt,
          })
          .from(issueAttachments)
          .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
          .where(eq(issueAttachments.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;

        await assertAgentInteraction(tx, { companyId: existing.companyId, actorAgentId: options?.actorAgentId,
          operation: "edit", issueId: existing.issueId, lock: true });
        await notifyIssueGraphRecovery(tx, { companyId: existing.companyId, issueId: existing.issueId });
        await tx.delete(issueAttachments).where(eq(issueAttachments.id, id));
        await tx.delete(assets).where(eq(assets.id, existing.assetId));
        if (options?.mcpCleanup?.id === existing.id && options.mcpCleanup.companyId === existing.companyId
          && options.mcpCleanup.issueId === existing.issueId && options.mcpCleanup.provider === existing.provider
          && options.mcpCleanup.objectKey === existing.objectKey) {
          await recordMcpAttachmentCleanup(tx, options.mcpCleanup);
        }
        return existing;
      }),
  };
}
