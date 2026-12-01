import { z } from "zod";

/**
 * Task contracts: what "done" means for one task, checked by the system.
 *
 * A contract names one accountable owner, a definition of done, one
 * acceptance check, a deadline and a retry allowance. An agent can mark a
 * task with a contract done only after a completion receipt for the current
 * contract revision verifies. The server, not the agent, decides whether a
 * receipt verifies: it reads the work product, document, URL, child tasks or
 * reviewer decision that the check names and records what it saw.
 */

export const ACCEPTANCE_CHECK_KINDS = ["work_product", "document", "url", "child_tasks", "reviewer"] as const;
export type AcceptanceCheckKind = (typeof ACCEPTANCE_CHECK_KINDS)[number];

export const TASK_CONTRACT_STATUSES = ["open", "satisfied", "overdue", "exhausted"] as const;
export type TaskContractStatus = (typeof TASK_CONTRACT_STATUSES)[number];

export const COMPLETION_RECEIPT_STATUSES = ["verified", "rejected", "pending_review"] as const;
export type CompletionReceiptStatus = (typeof COMPLETION_RECEIPT_STATUSES)[number];

export const TASK_CONTRACT_MAX_RETRY_ALLOWANCE = 10;
export const TASK_CONTRACT_DEFAULT_RETRY_ALLOWANCE = 2;

/** Reason codes a receipt check can return. Stable: agents and the UI key off them. */
export const COMPLETION_RECEIPT_REASONS = [
  "work_product_missing",
  "work_product_failed",
  "work_product_url_missing",
  "work_product_type_mismatch",
  "document_missing",
  "document_too_short",
  "url_missing",
  "url_not_allowed",
  "url_prefix_mismatch",
  "url_probe_failed",
  "url_status_mismatch",
  "url_body_mismatch",
  "no_child_tasks",
  "child_tasks_open",
  "child_receipt_missing",
  "awaiting_reviewer",
  "reviewer_not_independent",
  "reviewer_not_named",
  "reviewer_rejected",
] as const;
export type CompletionReceiptReason = (typeof COMPLETION_RECEIPT_REASONS)[number];

const httpsUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((value) => value.startsWith("https://"), { message: "Use an https:// address" });

export const workProductAcceptanceCheckSchema = z
  .object({
    kind: z.literal("work_product"),
    /** Work product type to require, such as `pull_request`. Any type when omitted. */
    workProductType: z.string().trim().min(1).max(64).optional(),
    requireUrl: z.boolean().default(true),
  })
  .strict();

export const documentAcceptanceCheckSchema = z
  .object({
    kind: z.literal("document"),
    documentKey: z.string().trim().min(1).max(128),
    minLength: z.number().int().min(1).max(200_000).default(1),
  })
  .strict();

export const urlAcceptanceCheckSchema = z
  .object({
    kind: z.literal("url"),
    /** The receipt URL must start with this prefix, such as a repository or a site. */
    urlPrefix: httpsUrlSchema.optional(),
    expectStatus: z.number().int().min(100).max(599).default(200),
    bodyIncludes: z.string().min(1).max(200).optional(),
  })
  .strict();

export const childTasksAcceptanceCheckSchema = z.object({ kind: z.literal("child_tasks") }).strict();

export const reviewerAcceptanceCheckSchema = z
  .object({
    kind: z.literal("reviewer"),
    /** When named, only this agent or person can approve. Otherwise anyone but the owner and submitter. */
    reviewerAgentId: z.string().uuid().optional(),
    reviewerUserId: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => !(value.reviewerAgentId && value.reviewerUserId), {
    message: "Name one reviewer: an agent or a person",
  });

export const acceptanceCheckSchema = z.union([
  workProductAcceptanceCheckSchema,
  documentAcceptanceCheckSchema,
  urlAcceptanceCheckSchema,
  childTasksAcceptanceCheckSchema,
  reviewerAcceptanceCheckSchema,
]);
export type AcceptanceCheck = z.infer<typeof acceptanceCheckSchema>;

export const upsertTaskContractSchema = z
  .object({
    ownerAgentId: z.string().uuid().nullable().optional(),
    ownerUserId: z.string().trim().min(1).max(200).nullable().optional(),
    definitionOfDone: z.string().trim().min(1).max(2_000),
    acceptanceCheck: acceptanceCheckSchema,
    deadlineAt: z.string().datetime({ offset: true }),
    retryAllowance: z
      .number()
      .int()
      .min(0)
      .max(TASK_CONTRACT_MAX_RETRY_ALLOWANCE)
      .default(TASK_CONTRACT_DEFAULT_RETRY_ALLOWANCE),
  })
  .strict()
  .refine((value) => Boolean(value.ownerAgentId) !== Boolean(value.ownerUserId), {
    message: "A contract has exactly one owner: an agent or a person",
    path: ["ownerAgentId"],
  });
export type UpsertTaskContract = z.infer<typeof upsertTaskContractSchema>;

export const submitCompletionReceiptSchema = z
  .object({
    workProductId: z.string().uuid().optional(),
    documentKey: z.string().trim().min(1).max(128).optional(),
    url: httpsUrlSchema.optional(),
    note: z.string().trim().max(2_000).optional(),
  })
  .strict();
export type SubmitCompletionReceipt = z.infer<typeof submitCompletionReceiptSchema>;

export const reviewCompletionReceiptSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    note: z.string().trim().max(2_000).optional(),
  })
  .strict();
export type ReviewCompletionReceipt = z.infer<typeof reviewCompletionReceiptSchema>;

export interface TaskContract {
  id: string;
  companyId: string;
  issueId: string;
  ownerAgentId: string | null;
  ownerUserId: string | null;
  definitionOfDone: string;
  acceptanceCheck: AcceptanceCheck;
  deadlineAt: string;
  retryAllowance: number;
  retriesUsed: number;
  revision: number;
  status: TaskContractStatus;
  createdAt: string;
  updatedAt: string;
}

/** What the server observed when it checked a receipt. Never the agent's claim. */
export type CompletionReceiptEvidence =
  | { kind: "work_product"; workProductId: string | null; type: string | null; status: string | null; url: string | null }
  | { kind: "document"; documentKey: string; length: number | null }
  | { kind: "url"; url: string | null; status: number | null; bodyMatched: boolean | null; error: string | null }
  | { kind: "child_tasks"; total: number; open: number; missingReceipts: number }
  | { kind: "reviewer"; reviewerAgentId: string | null; reviewerUserId: string | null; decision: "approve" | "reject" | null };

export interface CompletionReceipt {
  id: string;
  companyId: string;
  issueId: string;
  contractId: string;
  contractRevision: number;
  status: CompletionReceiptStatus;
  reasons: CompletionReceiptReason[];
  submission: SubmitCompletionReceipt;
  evidence: CompletionReceiptEvidence;
  submittedByAgentId: string | null;
  submittedByUserId: string | null;
  submittedByRunId: string | null;
  reviewedByAgentId: string | null;
  reviewedByUserId: string | null;
  reviewedAt: string | null;
  checkedAt: string;
  createdAt: string;
}

export interface TaskContractView {
  contract: TaskContract | null;
  latestReceipt: CompletionReceipt | null;
  /** True when an agent may mark the task done now. */
  completable: boolean;
}
