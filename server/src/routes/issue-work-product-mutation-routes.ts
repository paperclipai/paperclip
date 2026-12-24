import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { notifyNativeStatusReassessment } from "../services/native-status-reassessment-notifications.js";
import { markIssueReadSchema } from "@paperclipai/shared";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { documents, issueComments, issues as issueRows, issueWorkProducts } from "@paperclipai/db";
import { updateIssueWorkProductSchema } from "@paperclipai/shared";
import { emitArtifactCreatedAfterCommit } from "../services/product-telemetry.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { forbidden, notFound } from "../errors.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { buildPromotedSourceTrust, isLowTrustQuarantined, stripLowTrustExecutionPolicyForPromotion } from "../services/source-trust.js";
import type { createIssueArtifactReviewDocumentHelpers } from "./issue-artifact-review-document-helpers.js";
import type { heartbeatService } from "../services/index.js";
import type { issueService } from "../services/index.js";
import type { workProductService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertDeliverableMutationAllowedByRunContext: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  canonicalizePaperclipArtifactMetadata: (...args: any[]) => Promise<any>;
  db: Db;
  ensureArtifactReviewDocumentForWorkProduct: ReturnType<typeof createIssueArtifactReviewDocumentHelpers>["ensureArtifactReviewDocumentForWorkProduct"];
  getIssueReadAccessContext: (...args: any[]) => any;
  heartbeat: ReturnType<typeof heartbeatService>;
  lookupLowTrustSourceArtifact: (...args: any[]) => Promise<any>;
  materializeArtifactReviewDocumentBestEffort: ReturnType<typeof createIssueArtifactReviewDocumentHelpers>["materializeArtifactReviewDocumentBestEffort"];
  promoteLowTrustOutputSchema: any;
  requiresPaperclipAttachmentMetadata: (...args: any[]) => any;
  resolveWorkProductCreatedByRunId: (...args: any[]) => Promise<any>;
  revalidateActiveSourceRecoveryAfterCommittedWrite: (...args: any[]) => Promise<any>;
  router: Router;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => Promise<any>;
  sourceTrustForActorWrite: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
  workProductsSvc: ReturnType<typeof workProductService>;
} & Record<string, any>;

export function registerIssueWorkProductMutationRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, assertIssueReadAllowed, canonicalizePaperclipArtifactMetadata, db, ensureArtifactReviewDocumentForWorkProduct, getIssueReadAccessContext, heartbeat, lookupLowTrustSourceArtifact, materializeArtifactReviewDocumentBestEffort, promoteLowTrustOutputSchema, requiresPaperclipAttachmentMetadata, resolveWorkProductCreatedByRunId, revalidateActiveSourceRecoveryAfterCommittedWrite, shouldRedactLowTrustForHeartbeatContext, sourceTrustForActorWrite, svc, workProductsSvc } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/work-products/:workProductId/review-document",
    async (req, res) => {
      const id = req.params.id as string;
      const workProductId = req.params.workProductId as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const workProduct = await workProductsSvc.getById(workProductId);
      if (
        !workProduct ||
        workProduct.issueId !== issue.id ||
        workProduct.companyId !== issue.companyId
      ) {
        res.status(404).json({ error: "Work product not found" });
        return;
      }
      const actor = getActorInfo(req);
      if (
        isLowTrustQuarantined(workProduct.sourceTrust) &&
        req.actor.type === "agent" &&
        (await shouldRedactLowTrustForHeartbeatContext(issue, actor))
      ) {
        res.status(403).json({
          error: "Quarantined low-trust work products cannot be materialized by standard agents",
        });
        return;
      }
      const result = await ensureArtifactReviewDocumentForWorkProduct({
        issue,
        workProduct,
        actor,
      });
      res.status(result.created ? 201 : 200).json(result.document);
    },
  );

  router.post(
    "/issues/:id/low-trust/promotions",
    validate(promoteLowTrustOutputSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const actor = getActorInfo(req);
      if (await sourceTrustForActorWrite(issue, actor)) {
        res.status(403).json({
          error: "Low-trust actors cannot promote quarantined output",
        });
        return;
      }
      const sourceTrust = await lookupLowTrustSourceArtifact({
        issueId: issue.id,
        artifactKind: req.body.sourceArtifactKind,
        artifactId: req.body.sourceArtifactId,
      });
      if (!sourceTrust) {
        res.status(404).json({ error: "Low-trust source artifact not found" });
        return;
      }
      if (!isLowTrustQuarantined(sourceTrust)) {
        res.status(422).json({
          error: "Source artifact is not quarantined low-trust output",
        });
        return;
      }

      const promotedAt = new Date();
      const promotionTrust = buildPromotedSourceTrust({
        sourceIssueId: issue.id,
        sourceArtifactKind: req.body.sourceArtifactKind,
        sourceArtifactId: req.body.sourceArtifactId,
        promotedByActorType: actor.actorType,
        promotedByActorId: actor.actorId,
        promotedAt,
      });
      const { product, promotedIssueWakeTarget } = await db.transaction(async (tx) => {
        await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
        const markPromoted = {
          sourceTrust: promotionTrust,
          updatedAt: promotedAt,
        };
        const { updatedSource, promotedIssue } = await (async (): Promise<{
          updatedSource: Array<{ id: string }>;
          promotedIssue: {
            id: string;
            assigneeAgentId: string | null;
            status: string;
            executionRunId: string | null;
          } | null;
        }> => {
          if (req.body.sourceArtifactKind === "issue") {
            const [targetIssueRow] = await tx
              .select({ executionPolicy: issueRows.executionPolicy })
              .from(issueRows)
              .where(
                and(
                  eq(issueRows.id, req.body.sourceArtifactId),
                  eq(issueRows.sourceTrust, sourceTrust),
                ),
              )
              .for("update");
            if (!targetIssueRow) {
              return { updatedSource: [], promotedIssue: null };
            }
            const nextExecutionPolicy = stripLowTrustExecutionPolicyForPromotion(
              targetIssueRow.executionPolicy,
            );
            const promotedRows = await tx
              .update(issueRows)
              .set({
                ...markPromoted,
                // Strip only low_trust_review fields (reviewPreset, trustPreset, trustBoundary)
                // while preserving unrelated executionPolicy and authorizationPolicy controls.
                executionPolicy: nextExecutionPolicy,
              })
              .where(
                and(
                  eq(issueRows.id, req.body.sourceArtifactId),
                  eq(issueRows.sourceTrust, sourceTrust),
                ),
              )
              .returning({
                id: issueRows.id,
                assigneeAgentId: issueRows.assigneeAgentId,
                status: issueRows.status,
                executionRunId: issueRows.executionRunId,
              });
            return { updatedSource: promotedRows, promotedIssue: promotedRows[0] ?? null };
          }
          if (req.body.sourceArtifactKind === "comment") {
            const rows = await tx
              .update(issueComments)
              .set(markPromoted)
              .where(
                and(
                  eq(issueComments.id, req.body.sourceArtifactId),
                  eq(issueComments.issueId, issue.id),
                  eq(issueComments.sourceTrust, sourceTrust),
                ),
              )
              .returning({ id: issueComments.id });
            return { updatedSource: rows, promotedIssue: null };
          }
          if (req.body.sourceArtifactKind === "document") {
            const rows = await tx
              .update(documents)
              .set(markPromoted)
              .where(
                and(
                  eq(documents.id, req.body.sourceArtifactId),
                  eq(documents.sourceTrust, sourceTrust),
                ),
              )
              .returning({ id: documents.id });
            return { updatedSource: rows, promotedIssue: null };
          }
          const rows = await tx
            .update(issueWorkProducts)
            .set(markPromoted)
            .where(
              and(
                eq(issueWorkProducts.id, req.body.sourceArtifactId),
                eq(issueWorkProducts.issueId, issue.id),
                eq(issueWorkProducts.sourceTrust, sourceTrust),
              ),
            )
            .returning({ id: issueWorkProducts.id });
          return { updatedSource: rows, promotedIssue: null };
        })();
        if (!updatedSource[0]) return { product: null, promotedIssueWakeTarget: null };

        const insertedProduct = await tx
          .insert(issueWorkProducts)
          .values({
            companyId: issue.companyId,
            issueId: issue.id,
            projectId: issue.projectId ?? null,
            type: "artifact",
            provider: "paperclip",
            externalId: req.body.sourceArtifactId,
            title: req.body.title,
            status: "approved",
            reviewState: "approved",
            isPrimary: false,
            healthStatus: "unknown",
            summary: req.body.summary,
            metadata: {
              promotion: {
                sourceArtifactKind: req.body.sourceArtifactKind,
                sourceArtifactId: req.body.sourceArtifactId,
              },
            },
            sourceTrust: promotionTrust,
            createdByRunId: actor.runId ?? null,
          })
          .returning()
          .then((rows) => rows[0] ?? null);
        return { product: insertedProduct, promotedIssueWakeTarget: promotedIssue };
      });
      if (!product) {
        res.status(422).json({
          error: "Source artifact is not quarantined low-trust output",
        });
        return;
      }
      emitArtifactCreatedAfterCommit({ companyId: product.companyId, type: product.type, provider: product.provider, creationFlow: "promotion",
        taskId: issue.id, task: issue, runOwnerUserId: actor.actorType === "user" ? actor.actorId : null });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.low_trust_output_promoted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          sourceArtifacts: [
            {
              artifactKind: req.body.sourceArtifactKind,
              artifactId: req.body.sourceArtifactId,
            },
          ],
          reviewerPrincipal: {
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
          },
          targetIssueId: issue.id,
          promotedWorkProductId: product.id,
          decision: "promoted",
        },
      });

      if (
        promotedIssueWakeTarget &&
        promotedIssueWakeTarget.assigneeAgentId &&
        promotedIssueWakeTarget.status === "todo" &&
        !promotedIssueWakeTarget.executionRunId
      ) {
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue: promotedIssueWakeTarget,
          reason: "issue_assigned",
          mutation: "low_trust_promotion",
          contextSource: "issue.low_trust.promote",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }

      res.status(201).json(product);
    },
  );

  router.patch(
    "/work-products/:id",
    validate(updateIssueWorkProductSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const existing = await getAccessibleResource(
        req,
        res,
        workProductsSvc.getById(id),
        "Work product not found",
      );
      if (!existing) return;
      const issue = await svc.getById(existing.issueId);
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const actor = getActorInfo(req);
      const patch = { ...req.body };
      const createdByRunId = await resolveWorkProductCreatedByRunId(
        req,
        res,
        existing.companyId,
        req.body,
        "update",
      );
      if (
        createdByRunId === undefined &&
        Object.prototype.hasOwnProperty.call(req.body, "createdByRunId")
      )
        return;
      if (createdByRunId !== undefined) patch.createdByRunId = createdByRunId;
      if (requiresPaperclipAttachmentMetadata(patch, existing)) {
        if (patch.metadata !== undefined) {
          patch.metadata = await canonicalizePaperclipArtifactMetadata({
            issue,
            metadata: patch.metadata ?? null,
          });
        } else if (!requiresPaperclipAttachmentMetadata(existing)) {
          res
            .status(422)
            .json({ error: "Attachment-backed artifact metadata is required" });
          return;
        }
      }
      const sourceTrust = await sourceTrustForActorWrite(issue, actor);
      const product = await workProductsSvc.update(id, {
        ...patch,
        ...(sourceTrust ? { sourceTrust } : {}),
      }, actor.agentId);
      if (!product) {
        res.status(404).json({ error: "Work product not found" });
        return;
      }
      await logActivity(db, {
        companyId: existing.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.work_product_updated",
        entityType: "issue",
        entityId: existing.issueId,
        details: {
          workProductId: product.id,
          changedKeys: Object.keys(req.body).sort(),
        },
      });
      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "work_product",
        actor,
        workProductChanged: true,
      });
      const reviewDocumentInputChanged = [
        "type",
        "provider",
        "metadata",
        "title",
        "createdByRunId",
      ].some((key) => Object.prototype.hasOwnProperty.call(patch, key));
      if (reviewDocumentInputChanged || sourceTrust) {
        await materializeArtifactReviewDocumentBestEffort({
          issue,
          workProduct: product,
          actor,
        });
      }
      res.json(product);
    },
  );

  router.delete("/work-products/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      workProductsSvc.getById(id),
      "Work product not found",
    );
    if (!existing) return;
    const issue = await svc.getById(existing.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue)))
      return;
    const removed = await workProductsSvc.remove(id, req.actor.type === "agent" ? req.actor.agentId : null);
    if (!removed) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.work_product_deleted",
      entityType: "issue",
      entityId: existing.issueId,
      details: { workProductId: removed.id, type: removed.type },
    });
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "work_product",
      actor,
      workProductChanged: true,
    });
    res.json(removed);
  });

  router.post("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") { res.status(403).json({ error: "User authentication required" }); return; }
    if (!req.actor.userId) { res.status(403).json({ error: "User context required" }); return; }
    const input = markIssueReadSchema.parse(req.body ?? {});
    let readAt: Date | SQL = new Date();
    if (input.throughCommentId) {
      if (!issue.conversationAgentId || issue.conversationUserId !== req.actor.userId) throw forbidden("Only the chat owner can mark a conversation message read");
      const [comment] = await db.select({ createdAt: sql<string>`${issueComments.createdAt}::text` }).from(issueComments).where(and(
        eq(issueComments.id, input.throughCommentId), eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id),
        isNull(issueComments.deletedAt),
      ));
      if (!comment) throw notFound("Chat message not found");
      readAt = sql`${comment.createdAt}::timestamptz`;
    }
    const readState = await svc.markRead(issue.companyId, issue.id, req.actor.userId, readAt);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
      runId: actor.runId, agentApiKeyId: actor.agentApiKeyId, action: "issue.read_marked",
      entityType: "issue", entityId: issue.id, details: { userId: req.actor.userId, lastReadAt: readState.lastReadAt },
    });
    res.json(readState);
  });

  router.delete("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "User authentication required" });
      return;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "User context required" });
      return;
    }
    const removed = await svc.markUnread(
      issue.companyId,
      issue.id,
      req.actor.userId,
    );
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.read_unmarked",
      entityType: "issue",
      entityId: issue.id,
      details: { userId: req.actor.userId },
    });
    res.json({ id: issue.id, removed });
  });
}
