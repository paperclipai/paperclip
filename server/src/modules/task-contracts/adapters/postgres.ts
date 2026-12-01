import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  documents,
  issueCompletionReceipts,
  issueDocuments,
  issues,
  issueTaskContracts,
  issueWorkProducts,
  type Db,
} from "@paperclipai/db";
import type { CompletionReceipt, TaskContract } from "@paperclipai/shared";
import type { ObservedFacts } from "../domain/policy.js";
import type { EvidenceReader, TaskContractStore } from "../application/ports.js";
import { probeUrl } from "./url-probe.js";

type ContractRow = typeof issueTaskContracts.$inferSelect;
type ReceiptRow = typeof issueCompletionReceipts.$inferSelect;

function toContract(row: ContractRow): TaskContract {
  return {
    id: row.id,
    companyId: row.companyId,
    issueId: row.issueId,
    ownerAgentId: row.ownerAgentId,
    ownerUserId: row.ownerUserId,
    definitionOfDone: row.definitionOfDone,
    acceptanceCheck: row.acceptanceCheck,
    deadlineAt: row.deadlineAt.toISOString(),
    retryAllowance: row.retryAllowance,
    retriesUsed: row.retriesUsed,
    revision: row.revision,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toReceipt(row: ReceiptRow): CompletionReceipt {
  return {
    id: row.id,
    companyId: row.companyId,
    issueId: row.issueId,
    contractId: row.contractId,
    contractRevision: row.contractRevision,
    status: row.status,
    reasons: row.reasons ?? [],
    submission: row.submission,
    evidence: row.evidence,
    submittedByAgentId: row.submittedByAgentId,
    submittedByUserId: row.submittedByUserId,
    submittedByRunId: row.submittedByRunId,
    reviewedByAgentId: row.reviewedByAgentId,
    reviewedByUserId: row.reviewedByUserId,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    checkedAt: row.checkedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/** `db` may be a transaction handle; the done gate reads inside the issue update transaction. */
export function createPostgresTaskContractStore(db: Db): TaskContractStore {
  return {
    async findContract(companyId, issueId) {
      const [row] = await db
        .select()
        .from(issueTaskContracts)
        .where(and(eq(issueTaskContracts.companyId, companyId), eq(issueTaskContracts.issueId, issueId)))
        .limit(1);
      return row ? toContract(row) : null;
    },

    async upsertContract(companyId, issueId, input, actor) {
      const values = {
        ownerAgentId: input.ownerAgentId ?? null,
        ownerUserId: input.ownerUserId ?? null,
        definitionOfDone: input.definitionOfDone,
        acceptanceCheck: input.acceptanceCheck,
        deadlineAt: new Date(input.deadlineAt),
        retryAllowance: input.retryAllowance,
      };
      const [row] = await db
        .insert(issueTaskContracts)
        .values({
          companyId,
          issueId,
          ...values,
          createdByAgentId: actor.agentId,
          createdByUserId: actor.userId,
        })
        .onConflictDoUpdate({
          target: [issueTaskContracts.companyId, issueTaskContracts.issueId],
          set: {
            ...values,
            revision: sql`${issueTaskContracts.revision} + 1`,
            status: "open",
            lastDeadlineActionAt: null,
            updatedAt: new Date(),
          },
        })
        .returning();
      return { contract: toContract(row), created: row.revision === 1 };
    },

    async findLatestReceipt(companyId, issueId) {
      const [row] = await db
        .select()
        .from(issueCompletionReceipts)
        .where(and(eq(issueCompletionReceipts.companyId, companyId), eq(issueCompletionReceipts.issueId, issueId)))
        .orderBy(desc(issueCompletionReceipts.createdAt), desc(issueCompletionReceipts.id))
        .limit(1);
      return row ? toReceipt(row) : null;
    },

    async findReceipt(companyId, receiptId) {
      const [row] = await db
        .select()
        .from(issueCompletionReceipts)
        .where(and(eq(issueCompletionReceipts.companyId, companyId), eq(issueCompletionReceipts.id, receiptId)))
        .limit(1);
      return row ? toReceipt(row) : null;
    },

    async insertReceipt(companyId, input) {
      const [row] = await db
        .insert(issueCompletionReceipts)
        .values({
          companyId,
          issueId: input.issueId,
          contractId: input.contractId,
          contractRevision: input.contractRevision,
          status: input.status,
          reasons: input.reasons,
          submission: input.submission,
          evidence: input.evidence,
          submittedByAgentId: input.submittedBy.agentId,
          submittedByUserId: input.submittedBy.userId,
          submittedByRunId: input.submittedBy.runId,
          checkedAt: input.checkedAt,
        })
        .returning();
      return toReceipt(row);
    },

    async applyReview(companyId, input) {
      const [row] = await db
        .update(issueCompletionReceipts)
        .set({
          status: input.status,
          reasons: input.reasons,
          evidence: input.evidence,
          reviewedByAgentId: input.reviewer.agentId,
          reviewedByUserId: input.reviewer.userId,
          reviewedAt: input.reviewedAt,
          checkedAt: input.reviewedAt,
        })
        .where(
          and(
            eq(issueCompletionReceipts.companyId, companyId),
            eq(issueCompletionReceipts.id, input.receiptId),
            eq(issueCompletionReceipts.status, "pending_review"),
          ),
        )
        .returning();
      return row ? toReceipt(row) : null;
    },

    async markSatisfied(companyId, contractId, revision) {
      await db
        .update(issueTaskContracts)
        .set({ status: "satisfied", updatedAt: new Date() })
        .where(
          and(
            eq(issueTaskContracts.companyId, companyId),
            eq(issueTaskContracts.id, contractId),
            eq(issueTaskContracts.revision, revision),
          ),
        );
    },
  };
}

export function createPostgresEvidenceReader(
  db: Db,
  probe: typeof probeUrl = probeUrl,
): EvidenceReader {
  return {
    async readFacts({ companyId, issueId, check, submission }): Promise<ObservedFacts> {
      switch (check.kind) {
        case "work_product": {
          const rows = await db
            .select({
              id: issueWorkProducts.id,
              type: issueWorkProducts.type,
              status: issueWorkProducts.status,
              url: issueWorkProducts.url,
            })
            .from(issueWorkProducts)
            .where(and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.issueId, issueId)))
            .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt))
            .limit(50);
          return { workProducts: rows };
        }
        case "document": {
          const [row] = await db
            .select({ key: issueDocuments.key, length: sql<number>`char_length(${documents.latestBody})` })
            .from(issueDocuments)
            .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
            .where(
              and(
                eq(issueDocuments.companyId, companyId),
                eq(issueDocuments.issueId, issueId),
                eq(issueDocuments.key, check.documentKey),
              ),
            )
            .limit(1);
          return { document: row ? { key: row.key, length: Number(row.length) } : null };
        }
        case "url": {
          if (!submission.url) return { urlProbe: null };
          if (check.urlPrefix && !submission.url.startsWith(check.urlPrefix)) return { urlProbe: null };
          return { urlProbe: await probe(submission.url, { bodyIncludes: check.bodyIncludes }) };
        }
        case "child_tasks": {
          const children = await db
            .select({ id: issues.id, status: issues.status })
            .from(issues)
            .where(and(eq(issues.companyId, companyId), eq(issues.parentId, issueId)))
            .limit(200);
          if (children.length === 0) return { children: [] };
          const childIds = children.map((child) => child.id);
          const contracts = await db
            .select({ issueId: issueTaskContracts.issueId, id: issueTaskContracts.id, revision: issueTaskContracts.revision })
            .from(issueTaskContracts)
            .where(and(eq(issueTaskContracts.companyId, companyId), inArray(issueTaskContracts.issueId, childIds)));
          const verified = contracts.length
            ? await db
                .select({
                  contractId: issueCompletionReceipts.contractId,
                  revision: issueCompletionReceipts.contractRevision,
                })
                .from(issueCompletionReceipts)
                .where(
                  and(
                    eq(issueCompletionReceipts.companyId, companyId),
                    inArray(issueCompletionReceipts.contractId, contracts.map((contract) => contract.id)),
                    eq(issueCompletionReceipts.status, "verified"),
                  ),
                )
            : [];
          const verifiedKeys = new Set(verified.map((row) => `${row.contractId}:${row.revision}`));
          const contractByIssue = new Map(contracts.map((contract) => [contract.issueId, contract]));
          return {
            children: children.map((child) => {
              const contract = contractByIssue.get(child.id);
              return {
                id: child.id,
                status: child.status,
                hasContract: Boolean(contract),
                hasVerifiedReceipt: contract ? verifiedKeys.has(`${contract.id}:${contract.revision}`) : false,
              };
            }),
          };
        }
        case "reviewer":
          return {};
      }
    },
  };
}
