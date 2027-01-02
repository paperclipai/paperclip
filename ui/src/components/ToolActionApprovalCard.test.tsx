// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Approval } from "@paperclipai/shared";

const mockCompany = {
  selectedCompanyId: "company-1",
  selectedCompany: { id: "company-1", issuePrefix: "PAP" },
  companies: [],
};
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => mockCompany,
  useOptionalCompany: () => mockCompany,
}));
vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));

import { ToolActionApprovalCard } from "./ToolActionApprovalCard";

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
  return container;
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

function makeApproval(payload: Record<string, unknown>, overrides: Partial<Approval> = {}): Approval {
  const now = new Date("2027-01-01T19:00:00.000Z");
  return {
    id: "2488e767-1969-4f03-864d-358d5605c419",
    companyId: "company-1",
    type: "request_board_approval",
    requestedByAgentId: "agent-1",
    requestedByUserId: null,
    status: "pending",
    payload,
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("ToolActionApprovalCard", () => {
  it("renders Direction A compact card with humanized fields, visible parameters, and hidden raw JSON", () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const approval = makeApproval({
      source: "tool_gateway",
      appDisplayName: "Plain",
      appKey: "plain",
      actionDisplayName: "Mark thread as done",
      targetLabel: "Cannot connect Slack OAuth workspace",
      targetSecondary: "maya@acme.io",
      riskTier: "reversible",
      rationale: "Customer confirmed Slack bot is live after redirect fix.",
      parameters: [
        { label: "Subject", value: "Cannot connect Slack OAuth workspace", rawKey: "subject" },
        { label: "Customer Email", value: "maya@acme.io", rawKey: "customerEmail" },
      ],
      issueIdentifier: "PAP-16211",
      issueTitle: "Triage Plain support queue",
      tool: "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
      invocationId: "inv-1",
      argumentsHash: "sha256-abc",
    });

    const container = renderWithRouter(
      <ToolActionApprovalCard
        approval={approval}
        requesterAgent={{ id: "agent-1", name: "Plain Support" }}
        onApprove={onApprove}
        onReject={onReject}
      />,
    );

    expect(container.querySelector('[data-layout="tool-action-compact"]')).not.toBeNull();
    expect(container.textContent).toContain("Mark thread as done");
    expect(container.textContent).toContain("Cannot connect Slack OAuth workspace");
    expect(container.textContent).toContain("Reversible");
    expect(container.textContent).toContain("Customer confirmed Slack bot is live after redirect fix.");
    expect(container.textContent).toContain("PAP-16211");

    // Raw internal slug and UUID are NOT visible until disclosure is opened
    expect(container.textContent).not.toContain("mcp.app-gallery-plain");
    expect(container.textContent).not.toContain("2488e767-1969-4f03-864d-358d5605c419");

    const toggleButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Inspect raw request"),
    );
    expect(toggleButton).toBeTruthy();
    act(() => {
      toggleButton!.click();
    });
    expect(container.textContent).toContain("2488e767-1969-4f03-864d-358d5605c419");
    expect(container.textContent).toContain("mcp.app-gallery-plain");

    const approveButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Approve",
    );
    expect(approveButton).toBeTruthy();
    act(() => {
      approveButton!.click();
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it("upgrades to Direction B split inspector with Preview/Parameters/Raw JSON tabs for rich payloads", () => {
    const approval = makeApproval({
      source: "tool_gateway",
      appDisplayName: "Buffer",
      appKey: "buffer",
      actionDisplayName: "Publish post",
      targetLabel: "@paperclipai",
      riskTier: "external_public",
      rationale: "Scheduled product launch post approved in editorial calendar.",
      contentPreview: {
        label: "Post",
        value: "Tool-action approvals now show exact previews and batch triage.",
      },
      parameters: [
        { label: "Channel", value: "@paperclipai", rawKey: "channel" },
        { label: "Schedule", value: "Publish immediately", rawKey: "schedule" },
      ],
      tool: "mcp.app-gallery-buffer-1234:publish_post",
    });

    const container = renderWithRouter(
      <ToolActionApprovalCard
        approval={approval}
        requesterAgent={{ id: "agent-2", name: "Social Agent" }}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        allowSplitInspector
      />,
    );

    expect(container.querySelector('[data-layout="tool-action-split"]')).not.toBeNull();
    expect(container.textContent).toContain("External · Public");
    expect(container.textContent).toContain(
      "Tool-action approvals now show exact previews and batch triage.",
    );

    const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    const paramsTab = tabs.find((t) => t.textContent?.trim() === "Parameters");
    const rawTab = tabs.find((t) => t.textContent?.trim() === "Raw JSON");
    expect(paramsTab).toBeTruthy();
    expect(rawTab).toBeTruthy();

    act(() => {
      paramsTab!.click();
    });
    expect(container.textContent).toContain("Publish immediately");

    act(() => {
      rawTab!.click();
    });
    expect(container.textContent).toContain("mcp.app-gallery-buffer-1234:publish_post");
  });

  it("handles legacy unhydrated destructive payloads cleanly without leaking raw slugs", () => {
    const legacyDestructive = makeApproval({
      title:
        "Approve high-risk tool action: mcp.app-gallery-cloudflare-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:delete_dns_record",
      summary:
        "mcp.app-gallery-cloudflare-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:delete_dns_record is classified as destructive and requires formal approval before execution.",
      source: "tool_gateway",
      tool: "mcp.app-gallery-cloudflare-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:delete_dns_record",
      risk: "destructive",
      actionRequestId: "act-99",
    });

    const container = renderWithRouter(
      <ToolActionApprovalCard
        approval={legacyDestructive}
        requesterAgent={{ id: "agent-3", name: "Infra Bot" }}
      />,
    );

    expect(container.textContent).toContain("Cloudflare");
    expect(container.textContent).toContain("Delete DNS record");
    expect(container.textContent).toContain("Destructive · Permanent");
    expect(container.textContent).not.toContain("mcp.app-gallery-cloudflare");
  });
});
