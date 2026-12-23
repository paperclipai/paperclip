// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { DocumentRevision, ExactDocumentRevision, IssueDocument } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { TaskDocumentPanel } from "./TaskDocumentPanel";

const mockIssuesApi = vi.hoisted(() => ({
  getDocument: vi.fn(),
  getDocumentRevision: vi.fn(),
  listDocumentRevisions: vi.fn(),
  restoreDocumentRevision: vi.fn(),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: mockIssuesApi,
}));

vi.mock("@/components/IssueDocumentAnnotations", () => ({
  DocumentAnnotationsCountChip: () => <span data-testid="annotations-chip" />,
  IssueDocumentAnnotations: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/DocumentMarkdownBody", () => ({
  DocumentMarkdownBody: ({ children }: { children: string }) => <div data-testid="doc-body">{children}</div>,
}));

vi.mock("@/components/DocumentDiffModal", () => ({
  DocumentDiffModal: ({ open }: { open: boolean }) => (open ? <div data-testid="doc-diff-modal">Diff Modal</div> : null),
}));

const rev1: DocumentRevision = {
  id: "rev-1",
  companyId: "company-1",
  documentId: "doc-1",
  issueId: "issue-1",
  key: "teams-design-v1",
  revisionNumber: 1,
  title: "Teams Feature — Design Spec (v1)",
  format: "markdown",
  body: "Original v1 content",
  changeSummary: "Initial design draft",
  createdByAgentId: "agent-1",
  createdByUserId: null,
  createdAt: new Date("2026-12-23T16:09:03.000Z"),
};

const rev2: DocumentRevision = {
  id: "rev-2",
  companyId: "company-1",
  documentId: "doc-1",
  issueId: "issue-1",
  key: "teams-design-v1",
  revisionNumber: 2,
  title: "Teams Feature — Design Spec (v2)",
  format: "markdown",
  body: "Overwritten v2 content",
  changeSummary: "Aligned architecture",
  createdByAgentId: "agent-1",
  createdByUserId: null,
  createdAt: new Date("2026-12-23T16:43:52.000Z"),
};

const currentDoc: IssueDocument = {
  id: "doc-1",
  companyId: "company-1",
  issueId: "issue-1",
  key: "teams-design-v1",
  title: rev2.title,
  format: "markdown",
  body: rev2.body,
  latestRevisionId: rev2.id,
  latestRevisionNumber: 2,
  createdByAgentId: "agent-1",
  createdByUserId: null,
  updatedByAgentId: "agent-1",
  updatedByUserId: null,
  lockedAt: null,
  lockedByAgentId: null,
  lockedByUserId: null,
  sourceTrust: null,
  createdAt: rev1.createdAt,
  updatedAt: rev2.createdAt,
};

async function flushTicks() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("TaskDocumentPanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockIssuesApi.getDocument.mockResolvedValue(currentDoc);
    mockIssuesApi.listDocumentRevisions.mockResolvedValue([rev2, rev1]);
    mockIssuesApi.getDocumentRevision.mockResolvedValue({
      ...rev1,
      documentId: "doc-1",
      latestRevisionId: rev2.id,
      latestRevisionNumber: 2,
      isLatest: false,
    } satisfies ExactDocumentRevision);
    mockIssuesApi.restoreDocumentRevision.mockResolvedValue({
      ...currentDoc,
      title: rev1.title,
      body: rev1.body,
      latestRevisionId: "rev-3",
      latestRevisionNumber: 3,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  function renderPanel(props: Partial<React.ComponentProps<typeof TaskDocumentPanel>> = {}) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TaskDocumentPanel
              companyId="company-1"
              issueId="issue-1"
              documentKey="teams-design-v1"
              {...props}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("renders a clickable revision trigger in the header and lets users inspect, return to latest, or restore an older revision", async () => {
    renderPanel();
    await flushTicks();

    const trigger = container.querySelector('[data-testid="document-revision-trigger"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toContain("Revision 2");
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Overwritten v2 content");

    // Open the dropdown menu
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger.click();
    });
    await flushTicks();

    expect(mockIssuesApi.listDocumentRevisions).toHaveBeenCalledWith("issue-1", "teams-design-v1");

    // Select Revision 1 from the Radix dropdown portal
    const items = Array.from(document.body.querySelectorAll('[role="menuitemradio"]'));
    const rev1Item = items.find((el) => el.textContent?.includes("Revision 1"));
    expect(rev1Item).toBeTruthy();

    await act(async () => {
      rev1Item!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    // Historical preview banner and Revision 1 body are shown
    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')?.textContent).toContain(
      "Viewing revision 1",
    );
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Original v1 content");
    expect(container.querySelector('[data-testid="document-revision-trigger"]')?.textContent).toContain("Revision 1");

    // Click "Return to latest"
    const returnBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Return to latest"),
    );
    expect(returnBtn).toBeTruthy();
    await act(async () => {
      returnBtn!.click();
    });
    await flushTicks();

    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Overwritten v2 content");
  });

  it("opens directly to an earlier revision when given revisionNumber (legacy chat thread card)", async () => {
    renderPanel({ revisionNumber: 1 });
    await flushTicks();

    expect(mockIssuesApi.listDocumentRevisions).toHaveBeenCalledWith("issue-1", "teams-design-v1");
    expect(container.querySelector('[data-testid="document-historical-preview-banner"]')?.textContent).toContain(
      "Viewing revision 1",
    );
    expect(container.querySelector('[data-testid="doc-body"]')?.textContent).toBe("Original v1 content");

    // Restore this revision
    const restoreBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Restore this revision"),
    );
    expect(restoreBtn).toBeTruthy();
    await act(async () => {
      restoreBtn!.click();
    });
    await flushTicks();

    expect(mockIssuesApi.restoreDocumentRevision).toHaveBeenCalledWith("issue-1", "teams-design-v1", "rev-1");
  });

  it("stays fail-closed when a pinned revisionId returns 404", async () => {
    mockIssuesApi.getDocumentRevision.mockRejectedValue(new ApiError("Not found", 404, null));
    renderPanel({ revisionId: "missing-rev" });
    await flushTicks();

    expect(container.textContent).toContain("Reviewed revision unavailable");
    expect(container.querySelector('[data-testid="doc-body"]')).toBeNull();
  });

  it("shows an inline error and retry button in the revision menu when loading revision history fails", async () => {
    mockIssuesApi.listDocumentRevisions.mockRejectedValueOnce(new Error("Network error"));
    renderPanel();
    await flushTicks();

    const trigger = container.querySelector('[data-testid="document-revision-trigger"]') as HTMLButtonElement;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger.click();
    });
    await flushTicks();

    expect(document.body.textContent).toContain("Retry");
    mockIssuesApi.listDocumentRevisions.mockResolvedValueOnce([rev2, rev1]);
    const retryBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    await flushTicks();

    expect(document.body.textContent).toContain("Revision 1");
  });
});
