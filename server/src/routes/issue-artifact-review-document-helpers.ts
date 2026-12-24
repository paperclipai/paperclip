import type { Db } from "@paperclipai/db";
import { isMarkdownArtifactWorkProduct } from "@paperclipai/shared";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { getActorInfo } from "./authz.js";
import type { artifactReviewDocumentService } from "../services/artifact-review-documents.js";
import type { externalObjectService } from "../services/external-objects.js";
import type { issueReferenceService } from "../services/index.js";
import type { issueService } from "../services/index.js";
import type { workProductService } from "../services/index.js";

type Ctx = {
  artifactReviewDocumentsSvc: ReturnType<typeof artifactReviewDocumentService>;
  db: Db;
  externalObjectsSvc: ReturnType<typeof externalObjectService>;
  issueReferencesSvc: ReturnType<typeof issueReferenceService>;
  revalidateActiveSourceRecoveryAfterCommittedWrite: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
  workProductsSvc: ReturnType<typeof workProductService>;
} & Record<string, any>;

export function createIssueArtifactReviewDocumentHelpers(ctx: Ctx) {
  const { artifactReviewDocumentsSvc, db, externalObjectsSvc, issueReferencesSvc, revalidateActiveSourceRecoveryAfterCommittedWrite, svc, workProductsSvc } = ctx;
  async function ensureArtifactReviewDocumentForWorkProduct(input: {
    issue: NonNullable<Awaited<ReturnType<typeof svc.getById>>>;
    workProduct: NonNullable<
      Awaited<ReturnType<typeof workProductsSvc.getById>>
    >;
    actor: ReturnType<typeof getActorInfo>;
  }) {
    const { issue, workProduct, actor } = input;
    const result = await artifactReviewDocumentsSvc.ensureForWorkProduct({
      issue: { id: issue.id, companyId: issue.companyId },
      workProduct,
    });
    if (!result.revisionChanged) return result;
    const doc = result.document;
    await issueReferencesSvc.syncDocument(doc.id);
    await externalObjectsSvc.syncDocumentSafely(doc.id);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: result.created
        ? "issue.document_created"
        : "issue.document_updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        key: doc.key,
        documentId: doc.id,
        title: doc.title,
        format: doc.format,
        revisionId: doc.latestRevisionId,
        revisionNumber: doc.latestRevisionNumber,
        workProductId: workProduct.id,
        artifactReviewDocument: true,
      },
    });
    for (const remap of result.remappedAnnotations) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_remapped",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: doc.key,
          documentId: doc.id,
          threadId: remap.thread.id,
          revisionNumber: doc.latestRevisionNumber,
          anchorState: remap.thread.anchorState,
          anchorConfidence: remap.thread.anchorConfidence,
          snapshotId: remap.snapshot.id,
        },
      });
    }
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "document",
      actor,
      documentChanged: true,
    });
    return result;
  }

  async function materializeArtifactReviewDocumentBestEffort(input: {
    issue: NonNullable<Awaited<ReturnType<typeof svc.getById>>>;
    workProduct: NonNullable<
      Awaited<ReturnType<typeof workProductsSvc.getById>>
    >;
    actor: ReturnType<typeof getActorInfo>;
  }) {
    if (!isMarkdownArtifactWorkProduct(input.workProduct)) return;
    try {
      await ensureArtifactReviewDocumentForWorkProduct(input);
    } catch (error) {
      // Work-product writes stay fail-open: raw open and download remain
      // available, and the explicit review-document endpoint is the retry path.
      logger.warn(
        {
          err: error,
          issueId: input.issue.id,
          workProductId: input.workProduct.id,
        },
        "markdown work product review-document materialization failed",
      );
    }
  }
  return { ensureArtifactReviewDocumentForWorkProduct, materializeArtifactReviewDocumentBestEffort };
}
