import { describe, expect, it } from "vitest";
import { acceptanceCheckSchema, upsertTaskContractSchema } from "@paperclipai/shared";
import { deadlineState, decideCompletion, evaluateReceipt, evaluateReview, remainingRetries } from "./policy.js";

const owner = { agentId: "agent-owner", userId: null };

describe("evaluateReceipt", () => {
  it("verifies a healthy work product with a URL and records what it saw", () => {
    const decision = evaluateReceipt({
      check: { kind: "work_product", workProductType: "pull_request", requireUrl: true },
      submission: {},
      facts: { workProducts: [{ id: "wp1", type: "pull_request", status: "open", url: "https://github.com/a/b/pull/1" }] },
    });
    expect(decision.status).toBe("verified");
    expect(decision.evidence).toEqual({
      kind: "work_product",
      workProductId: "wp1",
      type: "pull_request",
      status: "open",
      url: "https://github.com/a/b/pull/1",
    });
  });

  it("rejects a claim that points at a work product the task does not have", () => {
    const decision = evaluateReceipt({
      check: { kind: "work_product", requireUrl: true },
      submission: { workProductId: "not-mine" },
      facts: { workProducts: [{ id: "wp1", type: "doc", status: "ready", url: "https://x.test" }] },
    });
    expect(decision).toMatchObject({ status: "rejected", reasons: ["work_product_missing"] });
  });

  it("rejects failed work products, wrong types and missing URLs", () => {
    const check = { kind: "work_product" as const, workProductType: "pull_request", requireUrl: true };
    expect(
      evaluateReceipt({ check, submission: {}, facts: { workProducts: [{ id: "a", type: "doc", status: "ready", url: "u" }] } }).reasons,
    ).toEqual(["work_product_type_mismatch"]);
    expect(
      evaluateReceipt({ check, submission: {}, facts: { workProducts: [{ id: "a", type: "pull_request", status: "Failed", url: "u" }] } }).reasons,
    ).toEqual(["work_product_failed"]);
    expect(
      evaluateReceipt({ check, submission: {}, facts: { workProducts: [{ id: "a", type: "pull_request", status: "open", url: null }] } }).reasons,
    ).toEqual(["work_product_url_missing"]);
  });

  it("checks document length, not the agent's word", () => {
    const check = { kind: "document" as const, documentKey: "report", minLength: 200 };
    expect(evaluateReceipt({ check, submission: {}, facts: { document: null } }).reasons).toEqual(["document_missing"]);
    expect(evaluateReceipt({ check, submission: {}, facts: { document: { key: "report", length: 12 } } }).reasons).toEqual([
      "document_too_short",
    ]);
    expect(evaluateReceipt({ check, submission: {}, facts: { document: { key: "report", length: 900 } } }).status).toBe("verified");
  });

  it("verifies a URL only from the server's probe", () => {
    const check = { kind: "url" as const, urlPrefix: "https://veto.example/", expectStatus: 200, bodyIncludes: "Live" };
    expect(evaluateReceipt({ check, submission: {}, facts: {} }).reasons).toEqual(["url_missing"]);
    expect(evaluateReceipt({ check, submission: { url: "https://evil.example/x" }, facts: {} }).reasons).toEqual([
      "url_prefix_mismatch",
    ]);
    const probe = (status: number | null, bodyMatched: boolean | null, error: string | null = null) => ({
      urlProbe: { url: "https://veto.example/p", status, bodyMatched, error },
    });
    const submission = { url: "https://veto.example/p" };
    expect(evaluateReceipt({ check, submission, facts: probe(null, null, "ETIMEDOUT") }).reasons).toEqual(["url_probe_failed"]);
    expect(evaluateReceipt({ check, submission, facts: probe(404, null) }).reasons).toEqual(["url_status_mismatch"]);
    expect(evaluateReceipt({ check, submission, facts: probe(200, false) }).reasons).toEqual(["url_body_mismatch"]);
    expect(evaluateReceipt({ check, submission, facts: probe(200, true) }).status).toBe("verified");
  });

  it("needs every child closed and every contracted child verified", () => {
    const check = { kind: "child_tasks" as const };
    expect(evaluateReceipt({ check, submission: {}, facts: { children: [] } }).reasons).toEqual(["no_child_tasks"]);
    const decision = evaluateReceipt({
      check,
      submission: {},
      facts: {
        children: [
          { id: "c1", status: "in_progress", hasContract: false, hasVerifiedReceipt: false },
          { id: "c2", status: "done", hasContract: true, hasVerifiedReceipt: false },
          { id: "c3", status: "cancelled", hasContract: false, hasVerifiedReceipt: false },
        ],
      },
    });
    expect(decision.reasons).toEqual(["child_tasks_open", "child_receipt_missing"]);
    expect(decision.evidence).toEqual({ kind: "child_tasks", total: 3, open: 1, missingReceipts: 1 });
    expect(
      evaluateReceipt({
        check,
        submission: {},
        facts: { children: [{ id: "c2", status: "done", hasContract: true, hasVerifiedReceipt: true }] },
      }).status,
    ).toBe("verified");
  });

  it("leaves a reviewer check pending until someone reviews it", () => {
    expect(evaluateReceipt({ check: { kind: "reviewer" }, submission: {}, facts: {} })).toMatchObject({
      status: "pending_review",
      reasons: ["awaiting_reviewer"],
    });
  });
});

describe("evaluateReview", () => {
  const check = { kind: "reviewer" as const };
  const submitter = { agentId: "agent-submitter", userId: null };

  it("refuses the owner or the submitter as reviewer", () => {
    expect(evaluateReview({ check, owner, submitter, reviewer: owner, decision: "approve" })).toEqual({
      error: "reviewer_not_independent",
    });
    expect(evaluateReview({ check, owner, submitter, reviewer: submitter, decision: "approve" })).toEqual({
      error: "reviewer_not_independent",
    });
    expect(evaluateReview({ check, owner, submitter, reviewer: { agentId: null, userId: null }, decision: "approve" })).toEqual({
      error: "reviewer_not_independent",
    });
  });

  it("only lets the named reviewer decide", () => {
    const named = { kind: "reviewer" as const, reviewerUserId: "user-michael" };
    expect(
      evaluateReview({ check: named, owner, submitter, reviewer: { agentId: "agent-x", userId: null }, decision: "approve" }),
    ).toEqual({ error: "reviewer_not_named" });
    expect(
      evaluateReview({ check: named, owner, submitter, reviewer: { agentId: null, userId: "user-michael" }, decision: "approve" }),
    ).toMatchObject({ status: "verified" });
  });

  it("records a rejection with its reason", () => {
    expect(
      evaluateReview({ check, owner, submitter, reviewer: { agentId: "agent-qa", userId: null }, decision: "reject" }),
    ).toMatchObject({ status: "rejected", reasons: ["reviewer_rejected"] });
  });

  it("refuses review on a non-reviewer check", () => {
    expect(
      evaluateReview({ check: { kind: "child_tasks" }, owner, submitter, reviewer: { agentId: "a", userId: null }, decision: "approve" }),
    ).toEqual({ error: "not_reviewer_check" });
  });
});

describe("decideCompletion", () => {
  const contract = { revision: 3 };

  it("leaves tasks without a contract alone", () => {
    expect(decideCompletion({ contract: null, latestReceipt: null, actor: { kind: "agent" } })).toEqual({
      allowed: true,
      override: false,
    });
  });

  it("needs a verified receipt for the current revision from an agent", () => {
    expect(decideCompletion({ contract, latestReceipt: null, actor: { kind: "agent" } })).toEqual({
      allowed: false,
      code: "completion_receipt_required",
    });
    expect(
      decideCompletion({ contract, latestReceipt: { status: "verified", contractRevision: 2 }, actor: { kind: "agent" } }),
    ).toEqual({ allowed: false, code: "completion_receipt_stale" });
    expect(
      decideCompletion({ contract, latestReceipt: { status: "rejected", contractRevision: 3 }, actor: { kind: "agent" } }),
    ).toEqual({ allowed: false, code: "completion_receipt_unverified" });
    expect(
      decideCompletion({ contract, latestReceipt: { status: "pending_review", contractRevision: 3 }, actor: { kind: "agent" } }),
    ).toEqual({ allowed: false, code: "completion_receipt_unverified" });
    expect(
      decideCompletion({ contract, latestReceipt: { status: "verified", contractRevision: 3 }, actor: { kind: "agent" } }),
    ).toEqual({ allowed: true, override: false });
  });

  it("lets a person close without a receipt and flags it as an override", () => {
    expect(decideCompletion({ contract, latestReceipt: null, actor: { kind: "board" } })).toEqual({
      allowed: true,
      override: true,
    });
  });
});

describe("deadlines and retries", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  it("classifies deadlines", () => {
    const base = { contractStatus: "open", now, dueSoonMs: 60 * 60_000 };
    expect(deadlineState({ ...base, deadlineAt: new Date("2026-12-01T11:59:00Z") })).toBe("overdue");
    expect(deadlineState({ ...base, deadlineAt: new Date("2026-12-01T12:30:00Z") })).toBe("due_soon");
    expect(deadlineState({ ...base, deadlineAt: new Date("2026-12-02T12:00:00Z") })).toBe("on_track");
    expect(deadlineState({ ...base, contractStatus: "satisfied", deadlineAt: new Date("2026-11-01T00:00:00Z") })).toBe("met");
  });
  it("never reports negative retries", () => {
    expect(remainingRetries({ retryAllowance: 2, retriesUsed: 5 })).toBe(0);
    expect(remainingRetries({ retryAllowance: 3, retriesUsed: 1 })).toBe(2);
  });
});

describe("contract input validation", () => {
  const valid = {
    ownerAgentId: "11111111-1111-4111-8111-111111111111",
    definitionOfDone: "The pricing page is live",
    acceptanceCheck: { kind: "url", urlPrefix: "https://veto.example/" },
    deadlineAt: "2026-12-05T17:00:00Z",
  };

  it("accepts one owner and fills defaults", () => {
    const parsed = upsertTaskContractSchema.parse(valid);
    expect(parsed.retryAllowance).toBe(2);
    expect(parsed.acceptanceCheck).toMatchObject({ kind: "url", expectStatus: 200 });
  });

  it("refuses zero or two owners, plain http and unknown checks", () => {
    expect(upsertTaskContractSchema.safeParse({ ...valid, ownerAgentId: undefined }).success).toBe(false);
    expect(upsertTaskContractSchema.safeParse({ ...valid, ownerUserId: "user-1" }).success).toBe(false);
    expect(
      upsertTaskContractSchema.safeParse({ ...valid, acceptanceCheck: { kind: "url", urlPrefix: "http://veto.example/" } }).success,
    ).toBe(false);
    expect(acceptanceCheckSchema.safeParse({ kind: "vibes" }).success).toBe(false);
    expect(upsertTaskContractSchema.safeParse({ ...valid, retryAllowance: 11 }).success).toBe(false);
  });
});
