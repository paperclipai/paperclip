// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Approval } from "@paperclipai/shared";
import type { InboxWorkItem } from "@/lib/inbox";

const mockCompany = {
  selectedCompanyId: "company-1",
  selectedCompany: { id: "company-1", issuePrefix: "PAP" },
  companies: [],
};
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => mockCompany,
  useOptionalCompany: () => mockCompany,
}));

import {
  groupInboxItemsWithToolActionBatches,
  ToolActionApprovalBatchCard,
  ToolActionApprovalInboxRow,
} from "./ToolActionApprovalInbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function renderWithRouter(ui: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient();
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
  mountedRoot = root;
  mountedContainer = container;
  return { container, root };
}

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
});

function makeToolApproval(
  id: string,
  payloadOverrides: Record<string, unknown>,
  status: Approval["status"] = "pending",
): Approval {
  const now = new Date("2027-01-01T19:00:00.000Z");
  return {
    id,
    companyId: "company-1",
    type: "request_board_approval",
    requestedByAgentId: "agent-1",
    requestedByUserId: null,
    status,
    payload: {
      source: "tool_gateway",
      appDisplayName: "Plain",
      appKey: "plain",
      actionDisplayName: "Mark thread as done",
      riskTier: "reversible",
      issueId: "issue-1",
      issueIdentifier: "PAP-16211",
      tool: "mcp.app-gallery-plain-1234:markthreadasdone",
      ...payloadOverrides,
    },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe("ToolActionApprovalInbox (Direction C)", () => {
  it("groups >=2 pending tool_gateway approvals sharing (task, app, action) into a batch card", () => {
    const a1 = makeToolApproval("a1", { targetLabel: "Thread 1" });
    const a2 = makeToolApproval("a2", { targetLabel: "Thread 2" });
    const single = makeToolApproval("a3", {
      appDisplayName: "Buffer",
      appKey: "buffer",
      actionDisplayName: "Publish post",
      riskTier: "external_public",
      tool: "buffer:publish_post",
      targetLabel: "@paperclipai",
    });

    const items: InboxWorkItem[] = [
      { kind: "approval", timestamp: 300, approval: a1 },
      { kind: "approval", timestamp: 200, approval: single },
      { kind: "approval", timestamp: 100, approval: a2 },
    ];

    const grouped = groupInboxItemsWithToolActionBatches(items);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.kind).toBe("tool_action_batch");
    if (grouped[0]?.kind === "tool_action_batch") {
      expect(grouped[0].approvals.map((a) => a.id)).toEqual(["a1", "a2"]);
    }
    expect(grouped[1]?.kind).toBe("single");
  });

  it("keeps inline Approve/Reject for reversible rows and gates external/destructive behind Review", () => {
    const reversible = makeToolApproval("r1", {
      targetLabel: "Cannot connect Slack OAuth workspace",
      rationale: "Confirmed fixed with customer",
      riskTier: "reversible",
    });
    const external = makeToolApproval("e1", {
      appDisplayName: "Buffer",
      appKey: "buffer",
      actionDisplayName: "Publish post",
      targetLabel: "@paperclipai launch thread",
      riskTier: "external_public",
      tool: "buffer:publish_post",
    });

    const { container, root } = renderWithRouter(
      <ToolActionApprovalInboxRow
        approval={reversible}
        requesterName="Plain Support"
        onApprove={vi.fn()}
        onReject={vi.fn()}
        isPending={false}
      />,
    );

    const approveButtons = Array.from(container.querySelectorAll("button")).filter(
      (btn) => btn.textContent?.trim() === "Approve",
    );
    expect(approveButtons.length).toBeGreaterThan(0);

    act(() => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <ToolActionApprovalInboxRow
              approval={external}
              requesterName="Social Agent"
              onApprove={vi.fn()}
              onReject={vi.fn()}
              isPending={false}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const externalApproveButtons = Array.from(container.querySelectorAll("button")).filter(
      (btn) => btn.textContent?.trim() === "Approve",
    );
    expect(externalApproveButtons).toHaveLength(0);
    const reviewLinks = Array.from(container.querySelectorAll("a")).filter((a) =>
      a.textContent?.includes("Review"),
    );
    expect(reviewLinks.length).toBeGreaterThan(0);
  });

  it("supports selective and bulk approval for reversible batches with per-item status feedback", async () => {
    const a1 = makeToolApproval("a1", { targetLabel: "OAuth issue", rationale: "Fixed" });
    const a2 = makeToolApproval("a2", { targetLabel: "Billing question", rationale: "Answered" });
    const grouped = groupInboxItemsWithToolActionBatches([
      { kind: "approval", timestamp: 200, approval: a1 },
      { kind: "approval", timestamp: 100, approval: a2 },
    ]);
    const batch = grouped[0]!;
    if (batch.kind !== "tool_action_batch") throw new Error("Expected batch");

    const approvedIds: string[] = [];
    const { container } = renderWithRouter(
      <ToolActionApprovalBatchCard
        batch={batch}
        requesterName="Plain Support"
        onApproveApproval={async (id) => {
          approvedIds.push(id);
        }}
        onRejectApproval={async () => {}}
      />,
    );

    // Uncheck second item -> selective approve
    const billingCheckbox = container.querySelector(
      'input[aria-label="Select Billing question"]',
    ) as HTMLInputElement | null;
    expect(billingCheckbox).toBeTruthy();
    act(() => {
      billingCheckbox!.click();
    });

    const approveBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Approve 1 selected",
    );
    expect(approveBtn).toBeTruthy();

    await act(async () => {
      approveBtn!.click();
      await Promise.resolve();
    });

    expect(approvedIds).toEqual(["a1"]);
    expect(container.textContent).toContain("Approved");
  });

  it("blocks blind bulk approval on destructive batches", () => {
    const d1 = makeToolApproval("d1", {
      appDisplayName: "Cloudflare",
      appKey: "cloudflare",
      actionDisplayName: "Delete DNS record",
      targetLabel: "old.paperclip.app",
      riskTier: "destructive",
      tool: "cloudflare:delete_dns_record",
    });
    const d2 = makeToolApproval("d2", {
      appDisplayName: "Cloudflare",
      appKey: "cloudflare",
      actionDisplayName: "Delete DNS record",
      targetLabel: "staging-old.paperclip.app",
      riskTier: "destructive",
      tool: "cloudflare:delete_dns_record",
    });
    const grouped = groupInboxItemsWithToolActionBatches([
      { kind: "approval", timestamp: 200, approval: d1 },
      { kind: "approval", timestamp: 100, approval: d2 },
    ]);
    const batch = grouped[0]!;
    if (batch.kind !== "tool_action_batch") throw new Error("Expected batch");

    const { container } = renderWithRouter(
      <ToolActionApprovalBatchCard
        batch={batch}
        requesterName="Infra Bot"
        onApproveApproval={vi.fn()}
        onRejectApproval={vi.fn()}
      />,
    );

    const approveButtons = Array.from(container.querySelectorAll("button")).filter((btn) =>
      btn.textContent?.includes("Approve"),
    );
    expect(approveButtons).toHaveLength(0);
    const reviewLinks = Array.from(container.querySelectorAll("a")).filter(
      (a) => a.textContent?.trim() === "Review",
    );
    expect(reviewLinks).toHaveLength(2);
    expect(container.textContent).toContain("External or destructive actions cannot be bulk-approved");
  });
});
