import { describe, expect, it, vi } from "vitest";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { projectToolActionFormalApprovals } from "./tool-action-formal-approval-projection.js";

function toolActionInteraction(overrides: Partial<IssueThreadInteraction> = {}): IssueThreadInteraction {
  return {
    id: "interaction-1",
    companyId: "company-1",
    issueId: "issue-1",
    sourceCommentId: null,
    sourceRunId: null,
    kind: "request_confirmation",
    status: "pending",
    title: "Approve tool action",
    summary: null,
    idempotencyKey: null,
    addresseeAgentId: null,
    addresseeUserId: null,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    resolverPolicy: "human_only",
    effectiveResolverPolicy: "human_only",
    resolverPolicyProvenance: "inherited",
    continuationPolicy: "wake_assignee",
    payload: {
      version: 1,
      prompt: "Approve?",
      toolAction: {
        version: 1,
        actionRequestId: "action-1",
        invocationId: "inv-1",
        toolName: "mcp.github:create_issue",
        toolDisplayName: "Create issue",
        connectionId: "conn-1",
        applicationId: "app-1",
        appDisplayName: "GitHub",
        risk: "destructive",
        previewMarkdown: "Create issue",
        argumentsSummaryJson: "{}",
        argumentsHash: "abc123",
        expiresAt: null,
      },
    },
    result: null,
    resolvedAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  } as IssueThreadInteraction;
}

function mockDb(rows: Array<{ companyId: string; actionRequestId: string; approvalId: string | null; approvalStatus: string | null }>) {
  const where = vi.fn().mockResolvedValue(rows);
  const leftJoin = vi.fn(() => ({ where }));
  const from = vi.fn(() => ({ leftJoin }));
  const select = vi.fn(() => ({ from }));
  return { select };
}

describe("projectToolActionFormalApprovals", () => {
  it("hydrates live approvalId and formalApprovalStatus onto pending tool-action interactions", async () => {
    const db = mockDb([
      {
        companyId: "company-1",
        actionRequestId: "action-1",
        approvalId: "approval-1",
        approvalStatus: "pending",
      },
    ]);

    const result = await projectToolActionFormalApprovals(db as never, [toolActionInteraction()]);

    expect(db.select).toHaveBeenCalledTimes(1);
    const toolAction = (result[0] as any).payload.toolAction;
    expect(toolAction.approvalId).toBe("approval-1");
    expect(toolAction.formalApprovalStatus).toBe("pending");
  });

  it("reflects approved status for an already-created pending card and skips resolved interactions", async () => {
    const db = mockDb([
      {
        companyId: "company-1",
        actionRequestId: "action-1",
        approvalId: "approval-1",
        approvalStatus: "approved",
      },
    ]);

    const pending = toolActionInteraction({ id: "interaction-1" });
    const accepted = toolActionInteraction({ id: "interaction-2", status: "accepted" });

    const result = await projectToolActionFormalApprovals(db as never, [pending, accepted]);

    expect((result[0] as any).payload.toolAction).toMatchObject({
      approvalId: "approval-1",
      formalApprovalStatus: "approved",
    });
    expect((result[1] as any).payload.toolAction.approvalId).toBeUndefined();
  });
});
