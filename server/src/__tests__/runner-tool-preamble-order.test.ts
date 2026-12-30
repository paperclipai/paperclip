import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const checks = vi.hoisted(() => ({
  budget: vi.fn<() => Promise<unknown>>(),
  privacy: vi.fn<() => Promise<unknown>>(),
  review: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("../services/budgets.js", () => ({
  budgetServiceInTransaction: () => ({ getInvocationBlock: checks.budget }),
}));

vi.mock("../services/authorization.js", async (original) => ({
  ...(await original<typeof import("../services/authorization.js")>()),
  authorizationService: () => ({ decide: checks.privacy }),
  authorizationServiceWithRetainedRows: () => ({ decide: checks.privacy }),
}));

vi.mock("../services/native-runtime/native-review-participant.js", async (original) => ({
  ...(await original<typeof import("../services/native-runtime/native-review-participant.js")>()),
  readNativeReviewAssignmentContext: (snapshot: { nativeReview?: unknown } | null) => snapshot?.nativeReview ?? null,
  getNativeReviewAssignment: checks.review,
}));

import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";

const review = { nativeReviewInteractionId: "interaction-1", nativeReviewDecisionId: "decision-1" };

function authority(options: { nativeReview?: boolean } = {}) {
  const row = {
    issue: { id: "issue-1", companyId: "company-1", workMode: "standard", executionRunId: "run-1" },
    actor: { id: "agent-1", companyId: "company-1", status: "active", adapterType: "paperclip_runner", adapterConfig: {} },
    run: { id: "run-1", runtimeMode: "native", status: "running", responsibleUserId: null,
      contextSnapshot: options.nativeReview ? { nativeReview: review } : {}, resultJson: null },
    company: { status: "active", issuePrefix: "TST" },
  };
  const limit = vi.fn().mockResolvedValue([row]);
  const chain = { innerJoin: () => chain, leftJoin: () => chain, where: () => ({ limit }) };
  const db = { select: () => ({ from: () => chain }) } as unknown as Db;
  return new PaperclipRunnerToolAuthority(db, {
    companyId: "company-1", issueId: "issue-1", agentId: "agent-1", runId: "run-1",
    ...(options.nativeReview ? { nativeReview: review as never } : {}),
  });
}

/** Resolves or rejects after a delay, so checks can finish in any order. */
function later<T>(ms: number, value: T, reject = false): Promise<T> {
  return new Promise((resolve, fail) => setTimeout(() => (reject ? fail(value) : resolve(value)), ms));
}

const call = { tool: "list_documents", callId: "call-1", arguments: {} };
const denied = { allowed: false, reason: "deny_policy_restricted", explanation: "Restricted by policy" };
const allowed = { allowed: true };

describe("runner tool preamble refusal order", () => {
  afterEach(() => vi.clearAllMocks());

  it("starts budget, review, and privacy checks together", async () => {
    let started = 0;
    // Budget admission settles only after the other two checks start. Run in
    // sequence, it would time out and report a block instead.
    checks.budget.mockImplementation(() => {
      started += 1;
      return new Promise(resolve => {
        const poll = setInterval(() => { if (started === 3) { clearInterval(poll); clearTimeout(timeout); resolve(null); } }, 1);
        const timeout = setTimeout(() => { clearInterval(poll); resolve({ reason: "checks ran in sequence" }); }, 500);
      });
    });
    checks.review.mockImplementation(() => { started += 1; return later(0, { interaction: { status: "pending" } }); });
    checks.privacy.mockImplementation(() => { started += 1; return later(0, denied); });
    await expect(authority({ nativeReview: true }).execute(call)).rejects.toThrow("paperclip_runner_policy_restricted");
    expect(started).toBe(3);
  });

  it("reports a budget block before an earlier privacy denial", async () => {
    checks.budget.mockImplementation(() => later(30, { reason: "hard stop" }));
    checks.privacy.mockImplementation(() => later(0, denied));
    await expect(authority().execute(call)).rejects.toThrow("Company or budget authority unavailable");
  });

  it("reports a late budget failure before an earlier privacy failure", async () => {
    checks.budget.mockImplementation(() => later(30, new Error("budget_read_failed"), true));
    checks.privacy.mockImplementation(() => later(0, new Error("privacy_read_failed"), true));
    await expect(authority().execute(call)).rejects.toThrow("budget_read_failed");
  });

  it("reports a late review refusal before an earlier privacy denial", async () => {
    checks.budget.mockImplementation(() => later(0, null));
    checks.review.mockImplementation(() => later(30, null));
    checks.privacy.mockImplementation(() => later(0, denied));
    await expect(authority({ nativeReview: true }).execute(call)).rejects.toThrow("The assigned review is no longer available to this run.");
  });

  it("holds later failures after the call already failed", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      checks.budget.mockImplementation(() => later(0, { reason: "hard stop" }));
      checks.review.mockImplementation(() => later(20, new Error("review_read_failed"), true));
      checks.privacy.mockImplementation(() => later(20, new Error("privacy_read_failed"), true));
      await expect(authority({ nativeReview: true }).execute(call)).rejects.toThrow("Company or budget authority unavailable");
      await later(40, null);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
