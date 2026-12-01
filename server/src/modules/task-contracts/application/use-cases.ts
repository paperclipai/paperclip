import type {
  CompletionReceipt,
  ReviewCompletionReceipt,
  SubmitCompletionReceipt,
  TaskContractView,
  UpsertTaskContract,
} from "@paperclipai/shared";
import {
  decideCompletion,
  evaluateReceipt,
  evaluateReview,
  type CompletionGate,
} from "../domain/policy.js";
import type { ActorRef, Clock, EvidenceReader, TaskContractStore } from "./ports.js";

export type TaskContractErrorCode =
  | "contract_not_found"
  | "receipt_not_found"
  | "receipt_not_pending"
  | "deadline_in_past"
  | "not_reviewer_check"
  | "reviewer_not_independent"
  | "reviewer_not_named";

/** The route translates this into a 404, 409 or 422 response. */
export class TaskContractApplicationError extends Error {
  constructor(readonly code: TaskContractErrorCode, message: string) {
    super(message);
    this.name = "TaskContractApplicationError";
  }
}

export type ActorKind = "agent" | "board" | "system";

export function createGetContractView(deps: { store: TaskContractStore }) {
  return async (companyId: string, issueId: string): Promise<TaskContractView> => {
    const contract = await deps.store.findContract(companyId, issueId);
    const latestReceipt = contract ? await deps.store.findLatestReceipt(companyId, issueId) : null;
    const gate = decideCompletion({ contract, latestReceipt, actor: { kind: "agent" } });
    return { contract, latestReceipt, completable: gate.allowed };
  };
}

export function createUpsertContract(deps: { store: TaskContractStore; clock: Clock }) {
  return async (companyId: string, issueId: string, input: UpsertTaskContract, actor: ActorRef) => {
    const deadline = new Date(input.deadlineAt);
    if (deadline.getTime() <= deps.clock.now().getTime()) {
      throw new TaskContractApplicationError("deadline_in_past", "Set a deadline in the future");
    }
    return deps.store.upsertContract(companyId, issueId, input, actor);
  };
}

export function createSubmitReceipt(deps: { store: TaskContractStore; evidence: EvidenceReader; clock: Clock }) {
  return async (
    companyId: string,
    issueId: string,
    submission: SubmitCompletionReceipt,
    submitter: ActorRef,
  ): Promise<CompletionReceipt> => {
    const contract = await deps.store.findContract(companyId, issueId);
    if (!contract) throw new TaskContractApplicationError("contract_not_found", "This task has no contract");
    const facts = await deps.evidence.readFacts({ companyId, issueId, check: contract.acceptanceCheck, submission });
    const decision = evaluateReceipt({ check: contract.acceptanceCheck, submission, facts });
    const receipt = await deps.store.insertReceipt(companyId, {
      issueId,
      contractId: contract.id,
      contractRevision: contract.revision,
      status: decision.status,
      reasons: decision.reasons,
      submission,
      evidence: decision.evidence,
      submittedBy: submitter,
      checkedAt: deps.clock.now(),
    });
    if (decision.status === "verified") await deps.store.markSatisfied(companyId, contract.id, contract.revision);
    return receipt;
  };
}

export function createReviewReceipt(deps: { store: TaskContractStore; clock: Clock }) {
  return async (
    companyId: string,
    issueId: string,
    receiptId: string,
    review: ReviewCompletionReceipt,
    reviewer: ActorRef,
  ): Promise<CompletionReceipt> => {
    const contract = await deps.store.findContract(companyId, issueId);
    if (!contract) throw new TaskContractApplicationError("contract_not_found", "This task has no contract");
    const receipt = await deps.store.findReceipt(companyId, receiptId);
    if (!receipt || receipt.issueId !== issueId) {
      throw new TaskContractApplicationError("receipt_not_found", "Receipt not found");
    }
    if (receipt.status !== "pending_review" || receipt.contractRevision !== contract.revision) {
      throw new TaskContractApplicationError("receipt_not_pending", "This receipt is not waiting for review");
    }
    const decision = evaluateReview({
      check: contract.acceptanceCheck,
      owner: { agentId: contract.ownerAgentId, userId: contract.ownerUserId },
      submitter: { agentId: receipt.submittedByAgentId, userId: receipt.submittedByUserId },
      reviewer,
      decision: review.decision,
    });
    if ("error" in decision) {
      const messages = {
        not_reviewer_check: "This contract's check does not take a reviewer",
        reviewer_not_independent: "The reviewer must be someone other than the owner and the submitter",
        reviewer_not_named: "Only the reviewer the contract names can decide",
      } as const;
      throw new TaskContractApplicationError(decision.error, messages[decision.error]);
    }
    const updated = await deps.store.applyReview(companyId, {
      receiptId,
      status: decision.status,
      reasons: decision.reasons,
      evidence: decision.evidence,
      reviewer,
      reviewedAt: deps.clock.now(),
    });
    if (!updated) throw new TaskContractApplicationError("receipt_not_pending", "This receipt was already reviewed");
    if (updated.status === "verified") await deps.store.markSatisfied(companyId, contract.id, contract.revision);
    return updated;
  };
}

/** Reads the gate a transition to done must pass. Runs inside the caller's transaction. */
export function createCheckCompletion(deps: { store: TaskContractStore }) {
  return async (companyId: string, issueId: string, actor: { kind: ActorKind }): Promise<CompletionGate> => {
    const contract = await deps.store.findContract(companyId, issueId);
    if (!contract) return { allowed: true, override: false };
    const latestReceipt = await deps.store.findLatestReceipt(companyId, issueId);
    return decideCompletion({ contract, latestReceipt, actor });
  };
}
