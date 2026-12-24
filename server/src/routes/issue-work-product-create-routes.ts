import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { and, eq } from "drizzle-orm";
import { issueWorkProducts } from "@paperclipai/db";
import { createIssueWorkProductSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { enrichWorkProductMetadataWithDiff, logActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import type { createIssueArtifactReviewDocumentHelpers } from "./issue-artifact-review-document-helpers.js";
import type { issueService } from "../services/index.js";
import type { workProductService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertDeliverableMutationAllowedByRunContext: (...args: any[]) => Promise<any>;
  canonicalizePaperclipArtifactMetadata: (...args: any[]) => Promise<any>;
  db: Db;
  materializeArtifactReviewDocumentBestEffort: ReturnType<typeof createIssueArtifactReviewDocumentHelpers>["materializeArtifactReviewDocumentBestEffort"];
  requiresPaperclipAttachmentMetadata: (...args: any[]) => any;
  resolveWorkProductCreatedByRunId: (...args: any[]) => Promise<any>;
  revalidateActiveSourceRecoveryAfterCommittedWrite: (...args: any[]) => Promise<any>;
  router: Router;
  sourceTrustForActorWrite: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
  workProductsSvc: ReturnType<typeof workProductService>;
} & Record<string, any>;

export function registerIssueWorkProductCreateRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertDeliverableMutationAllowedByRunContext, canonicalizePaperclipArtifactMetadata, db, materializeArtifactReviewDocumentBestEffort, requiresPaperclipAttachmentMetadata, resolveWorkProductCreatedByRunId, revalidateActiveSourceRecoveryAfterCommittedWrite, sourceTrustForActorWrite, svc, workProductsSvc } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/work-products",
    validate(createIssueWorkProductSchema),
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
      if (
        !(await assertDeliverableMutationAllowedByRunContext(req, res, issue))
      )
        return;
      const actor = getActorInfo(req);
      const createInput = {
        ...req.body,
        projectId: req.body.projectId ?? issue.projectId ?? null,
        sourceTrust: await sourceTrustForActorWrite(issue, actor),
      };
      const createdByRunId = await resolveWorkProductCreatedByRunId(
        req,
        res,
        issue.companyId,
        req.body,
        "create",
      );
      if (createdByRunId === undefined) return;
      createInput.createdByRunId = createdByRunId;
      if (
        createdByRunId &&
        (createInput.type === "pull_request" || createInput.type === "commit")
      ) {
        const runDiffSummary =
          await workProductsSvc.latestRunDiffSummary(createdByRunId);
        createInput.metadata = enrichWorkProductMetadataWithDiff(
          createInput.metadata,
          runDiffSummary ??
            (createInput.type === "commit"
              ? await workProductsSvc.resolveCommitDiffSummary(
                  issue.companyId,
                  createInput,
                )
              : null),
        );
      }
      if (requiresPaperclipAttachmentMetadata(createInput)) {
        createInput.metadata = await canonicalizePaperclipArtifactMetadata({
          issue,
          metadata: req.body.metadata ?? null,
        });
      }
      const attachmentId =
        createInput.type === "artifact" && createInput.provider === "paperclip"
          ? (createInput.metadata as Record<string, unknown> | null)
              ?.attachmentId
          : null;
      const existingRunAttachmentProduct =
        typeof attachmentId === "string" && createdByRunId
          ? await db
              .select({ id: issueWorkProducts.id })
              .from(issueWorkProducts)
              .where(
                and(
                  eq(issueWorkProducts.companyId, issue.companyId),
                  eq(issueWorkProducts.issueId, issue.id),
                  eq(issueWorkProducts.type, "artifact"),
                  eq(issueWorkProducts.provider, "paperclip"),
                  eq(issueWorkProducts.externalId, attachmentId),
                  eq(issueWorkProducts.createdByRunId, createdByRunId),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : null;
      const product = existingRunAttachmentProduct
        ? await workProductsSvc.update(
            existingRunAttachmentProduct.id,
            createInput,
            actor.agentId,
          )
        : await workProductsSvc.createForIssue(
            issue.id,
            issue.companyId,
            createInput,
            actor.agentId,
          );
      if (!product) {
        res.status(422).json({ error: "Invalid work product payload" });
        return;
      }
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.work_product_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          workProductId: product.id,
          type: product.type,
          provider: product.provider,
        },
      });
      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "work_product",
        actor,
        workProductChanged: true,
      });
      await materializeArtifactReviewDocumentBestEffort({
        issue,
        workProduct: product,
        actor,
      });

      res.status(201).json(product);
    },
  );
}
