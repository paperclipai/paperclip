import { describe, expect, it } from "vitest";
import type { Approval, AttentionItem, ToolActionRequestListItem } from "@paperclipai/shared";
import { buildApprovalQueue, isPendingApprovalItem } from "./approval-queue";

function attention(
  sourceKind: AttentionItem["sourceKind"],
  status: string,
  metadata: AttentionItem["subject"]["metadata"] = {},
  id = sourceKind as string,
) {
  return {
    id,
    sourceKind,
    subject: { id, status, metadata },
    createdAt: "2026-12-01T10:00:00Z",
  } as AttentionItem;
}

describe("isPendingApprovalItem", () => {
  it.each([
    attention("approval", "pending"),
    attention("join_request", "pending_approval"),
    attention("review", "in_review"),
    attention("issue_thread_interaction", "pending", { kind: "request_confirmation", isPlanTarget: true }),
    ...["deliverable", "tool_action", "connection", "secret"].map((requestKind) =>
      attention("issue_thread_interaction", "pending", { kind: "request_confirmation", requestKind })),
    attention("issue_thread_interaction", "pending", { kind: "connection_intent", requestKind: "access" }),
    attention("issue_thread_interaction", "pending", { kind: "request_item_verdicts" }),
  ])("includes $sourceKind with $subject.status", (item) => {
    expect(isPendingApprovalItem(item)).toBe(true);
  });

  it.each([
    attention("approval", "approved"),
    attention("approval", "pending", { type: "budget_override_required" }),
    attention("approval", "revision_requested"),
    attention("review", "done"),
    attention("join_request", "rejected"),
    attention("issue_thread_interaction", "accepted", { kind: "request_confirmation" }),
    attention("issue_thread_interaction", "pending", { kind: "ask_user_questions" }),
    attention("issue_thread_interaction", "pending", { kind: "suggest_routine" }),
    ...(["failed_run", "budget_alert", "blocker_attention", "agent_error_alert", "decision"] as const).map((source) =>
      attention(source, "pending")),
  ])("excludes $sourceKind with $subject.status", (item) => {
    expect(isPendingApprovalItem(item)).toBe(false);
  });
});

describe("buildApprovalQueue", () => {
  it("uses tool records with and without a feed projection and keeps independent gates", () => {
    const board = attention("approval", "pending", {}, "board");
    const coveredReview = {
      ...attention("review", "in_review", {}, "covered"),
      obligationKey: "approval:board",
      obligationLeadId: board.id,
    };
    const humanReview = attention("review", "in_review", {}, "human-review");
    const projectedTool = attention("issue_thread_interaction", "pending", {
      kind: "request_confirmation",
      requestKind: "tool_action",
    }, "projection");
    const confirmation = { ...projectedTool, id: "another", subject: { ...projectedTool.subject, id: "another" } };
    const approvals = ["board", "unprojected-board"].map((id) =>
      ({ id, status: "pending", createdAt: new Date("2026-12-01T09:00:00Z") }) as Approval);
    const tools = [
      { request: { id: "tool-with-projection", status: "pending", interactionId: "projection", approvalId: "board", createdAt: new Date("2026-12-01T11:00:00Z") } },
      { request: { id: "tool-alone", status: "pending", interactionId: null, createdAt: new Date("2026-12-01T12:00:00Z") } },
    ] as ToolActionRequestListItem[];

    expect(buildApprovalQueue([board, coveredReview, humanReview, projectedTool, confirmation], approvals, tools)
      .map(({ key }) => key)).toEqual([
      "tool:tool-alone", "tool:tool-with-projection", "board", "human-review", "another", "board:unprojected-board",
    ]);
  });
});
