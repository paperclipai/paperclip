import type {
  AcceptanceCheck,
  CompletionReceiptEvidence,
  CompletionReceiptReason,
  CompletionReceiptStatus,
  SubmitCompletionReceipt,
} from "@paperclipai/shared";

/** Who acted. Exactly one of the two ids is set for a real principal. */
export type Principal = { agentId: string | null; userId: string | null };

export type ContractSnapshot = {
  id: string;
  ownerAgentId: string | null;
  ownerUserId: string | null;
  acceptanceCheck: AcceptanceCheck;
  deadlineAt: Date;
  retryAllowance: number;
  retriesUsed: number;
  revision: number;
  status: string;
};

/** Facts the server read for a check. Each field is filled only for its check kind. */
export type ObservedFacts = {
  workProducts?: Array<{ id: string; type: string; status: string; url: string | null }>;
  document?: { key: string; length: number } | null;
  urlProbe?: { url: string; status: number | null; bodyMatched: boolean | null; error: string | null } | null;
  children?: Array<{ id: string; status: string; hasContract: boolean; hasVerifiedReceipt: boolean }>;
};

export type ReceiptDecision = {
  status: CompletionReceiptStatus;
  reasons: CompletionReceiptReason[];
  evidence: CompletionReceiptEvidence;
};

const FAILED_WORK_PRODUCT_STATUSES = new Set(["failed", "error", "cancelled", "canceled", "closed", "abandoned"]);
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);

export function samePrincipal(left: Principal, right: Principal): boolean {
  if (left.agentId && right.agentId) return left.agentId === right.agentId;
  if (left.userId && right.userId) return left.userId === right.userId;
  return false;
}

function isPrincipal(value: Principal): boolean {
  return Boolean(value.agentId) || Boolean(value.userId);
}

/**
 * Decides a receipt from what the server observed. The submission only
 * points at evidence (which work product, which URL); it never counts as
 * evidence by itself.
 */
export function evaluateReceipt(input: {
  check: AcceptanceCheck;
  submission: SubmitCompletionReceipt;
  facts: ObservedFacts;
}): ReceiptDecision {
  const { check, submission, facts } = input;
  switch (check.kind) {
    case "work_product": {
      const candidates = (facts.workProducts ?? []).filter((product) =>
        submission.workProductId ? product.id === submission.workProductId : true,
      );
      const typed = check.workProductType
        ? candidates.filter((product) => product.type === check.workProductType)
        : candidates;
      const healthy = typed.filter((product) => !FAILED_WORK_PRODUCT_STATUSES.has(product.status.toLowerCase()));
      const withUrl = check.requireUrl ? healthy.filter((product) => Boolean(product.url)) : healthy;
      const chosen = withUrl[0] ?? healthy[0] ?? typed[0] ?? candidates[0] ?? null;
      const evidence: CompletionReceiptEvidence = {
        kind: "work_product",
        workProductId: chosen?.id ?? null,
        type: chosen?.type ?? null,
        status: chosen?.status ?? null,
        url: chosen?.url ?? null,
      };
      if (candidates.length === 0) return { status: "rejected", reasons: ["work_product_missing"], evidence };
      if (typed.length === 0) return { status: "rejected", reasons: ["work_product_type_mismatch"], evidence };
      if (healthy.length === 0) return { status: "rejected", reasons: ["work_product_failed"], evidence };
      if (withUrl.length === 0) return { status: "rejected", reasons: ["work_product_url_missing"], evidence };
      return { status: "verified", reasons: [], evidence };
    }
    case "document": {
      const length = facts.document?.length ?? null;
      const evidence: CompletionReceiptEvidence = { kind: "document", documentKey: check.documentKey, length };
      if (length === null) return { status: "rejected", reasons: ["document_missing"], evidence };
      if (length < check.minLength) return { status: "rejected", reasons: ["document_too_short"], evidence };
      return { status: "verified", reasons: [], evidence };
    }
    case "url": {
      const probe = facts.urlProbe ?? null;
      const evidence: CompletionReceiptEvidence = {
        kind: "url",
        url: probe?.url ?? submission.url ?? null,
        status: probe?.status ?? null,
        bodyMatched: probe?.bodyMatched ?? null,
        error: probe?.error ?? null,
      };
      if (!submission.url) return { status: "rejected", reasons: ["url_missing"], evidence };
      if (check.urlPrefix && !submission.url.startsWith(check.urlPrefix)) {
        return { status: "rejected", reasons: ["url_prefix_mismatch"], evidence };
      }
      if (!probe) return { status: "rejected", reasons: ["url_not_allowed"], evidence };
      if (probe.error || probe.status === null) return { status: "rejected", reasons: ["url_probe_failed"], evidence };
      if (probe.status !== check.expectStatus) return { status: "rejected", reasons: ["url_status_mismatch"], evidence };
      if (check.bodyIncludes && probe.bodyMatched !== true) {
        return { status: "rejected", reasons: ["url_body_mismatch"], evidence };
      }
      return { status: "verified", reasons: [], evidence };
    }
    case "child_tasks": {
      const children = facts.children ?? [];
      const open = children.filter((child) => !TERMINAL_ISSUE_STATUSES.has(child.status)).length;
      const missingReceipts = children.filter(
        (child) => child.status === "done" && child.hasContract && !child.hasVerifiedReceipt,
      ).length;
      const evidence: CompletionReceiptEvidence = { kind: "child_tasks", total: children.length, open, missingReceipts };
      const reasons: CompletionReceiptReason[] = [];
      if (children.length === 0) reasons.push("no_child_tasks");
      if (open > 0) reasons.push("child_tasks_open");
      if (missingReceipts > 0) reasons.push("child_receipt_missing");
      return { status: reasons.length ? "rejected" : "verified", reasons, evidence };
    }
    case "reviewer": {
      const evidence: CompletionReceiptEvidence = {
        kind: "reviewer",
        reviewerAgentId: null,
        reviewerUserId: null,
        decision: null,
      };
      return { status: "pending_review", reasons: ["awaiting_reviewer"], evidence };
    }
  }
}

export type ReviewError = "not_reviewer_check" | "reviewer_not_independent" | "reviewer_not_named";

/**
 * Applies a reviewer decision to a pending receipt. The reviewer must differ
 * from the contract owner and from whoever submitted the receipt, and must be
 * the named reviewer when the check names one.
 */
export function evaluateReview(input: {
  check: AcceptanceCheck;
  owner: Principal;
  submitter: Principal;
  reviewer: Principal;
  decision: "approve" | "reject";
}): ReceiptDecision | { error: ReviewError } {
  const { check, owner, submitter, reviewer, decision } = input;
  if (check.kind !== "reviewer") return { error: "not_reviewer_check" };
  if (!isPrincipal(reviewer) || samePrincipal(reviewer, owner) || samePrincipal(reviewer, submitter)) {
    return { error: "reviewer_not_independent" };
  }
  if (check.reviewerAgentId && reviewer.agentId !== check.reviewerAgentId) return { error: "reviewer_not_named" };
  if (check.reviewerUserId && reviewer.userId !== check.reviewerUserId) return { error: "reviewer_not_named" };
  const evidence: CompletionReceiptEvidence = {
    kind: "reviewer",
    reviewerAgentId: reviewer.agentId,
    reviewerUserId: reviewer.userId,
    decision,
  };
  return decision === "approve"
    ? { status: "verified", reasons: [], evidence }
    : { status: "rejected", reasons: ["reviewer_rejected"], evidence };
}

export type CompletionGateCode =
  | "completion_receipt_required"
  | "completion_receipt_stale"
  | "completion_receipt_unverified";

export type CompletionGate = { allowed: true; override: boolean } | { allowed: false; code: CompletionGateCode };

/**
 * Decides whether a task with a contract may move to done. An agent needs a
 * verified receipt for the current contract revision. A board user may close
 * the task without one; the caller records that as an override.
 */
export function decideCompletion(input: {
  contract: { revision: number } | null;
  latestReceipt: { status: CompletionReceiptStatus; contractRevision: number } | null;
  actor: { kind: "agent" | "board" | "system" };
}): CompletionGate {
  if (!input.contract) return { allowed: true, override: false };
  const receipt = input.latestReceipt;
  const verified = receipt?.status === "verified" && receipt.contractRevision === input.contract.revision;
  if (verified) return { allowed: true, override: false };
  if (input.actor.kind !== "agent") return { allowed: true, override: true };
  if (!receipt) return { allowed: false, code: "completion_receipt_required" };
  if (receipt.contractRevision !== input.contract.revision) return { allowed: false, code: "completion_receipt_stale" };
  return { allowed: false, code: "completion_receipt_unverified" };
}

export type DeadlineState = "met" | "on_track" | "due_soon" | "overdue";

/** `dueSoonMs` is the window before the deadline in which the owner gets a nudge. */
export function deadlineState(input: {
  contractStatus: string;
  deadlineAt: Date;
  now: Date;
  dueSoonMs: number;
}): DeadlineState {
  if (input.contractStatus === "satisfied") return "met";
  const remaining = input.deadlineAt.getTime() - input.now.getTime();
  if (remaining <= 0) return "overdue";
  if (remaining <= input.dueSoonMs) return "due_soon";
  return "on_track";
}

export function remainingRetries(contract: { retryAllowance: number; retriesUsed: number }): number {
  return Math.max(0, contract.retryAllowance - contract.retriesUsed);
}
