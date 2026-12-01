import type {
  AcceptanceCheck,
  CompletionReceipt,
  CompletionReceiptEvidence,
  CompletionReceiptReason,
  CompletionReceiptStatus,
  SubmitCompletionReceipt,
  TaskContract,
  UpsertTaskContract,
} from "@paperclipai/shared";
import type { ObservedFacts, Principal } from "../domain/policy.js";

export type ActorRef = Principal & { runId: string | null };

export type InsertReceiptInput = {
  issueId: string;
  contractId: string;
  contractRevision: number;
  status: CompletionReceiptStatus;
  reasons: CompletionReceiptReason[];
  submission: SubmitCompletionReceipt;
  evidence: CompletionReceiptEvidence;
  submittedBy: ActorRef;
  checkedAt: Date;
};

export type ApplyReviewInput = {
  receiptId: string;
  status: CompletionReceiptStatus;
  reasons: CompletionReceiptReason[];
  evidence: CompletionReceiptEvidence;
  reviewer: Principal;
  reviewedAt: Date;
};

/**
 * Reads and writes contracts and receipts. Every method is scoped to the
 * caller's company; an adapter must add the company to every query.
 */
export interface TaskContractStore {
  findContract(companyId: string, issueId: string): Promise<TaskContract | null>;
  /** Creates the contract, or replaces it and raises `revision` by one. Keeps `retriesUsed`. */
  upsertContract(
    companyId: string,
    issueId: string,
    input: UpsertTaskContract,
    actor: ActorRef,
  ): Promise<{ contract: TaskContract; created: boolean }>;
  findLatestReceipt(companyId: string, issueId: string): Promise<CompletionReceipt | null>;
  findReceipt(companyId: string, receiptId: string): Promise<CompletionReceipt | null>;
  insertReceipt(companyId: string, input: InsertReceiptInput): Promise<CompletionReceipt>;
  /** Compare-and-set: applies only while the receipt is still `pending_review`. */
  applyReview(companyId: string, input: ApplyReviewInput): Promise<CompletionReceipt | null>;
  /** Marks the contract satisfied when it is still at `revision`. */
  markSatisfied(companyId: string, contractId: string, revision: number): Promise<void>;
}

/** Reads the facts a check needs: work products, documents, child tasks, a URL probe. */
export interface EvidenceReader {
  readFacts(input: {
    companyId: string;
    issueId: string;
    check: AcceptanceCheck;
    submission: SubmitCompletionReceipt;
  }): Promise<ObservedFacts>;
}

export interface Clock {
  now(): Date;
}
