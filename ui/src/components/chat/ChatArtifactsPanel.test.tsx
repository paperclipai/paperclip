// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyArtifact, CompanyArtifactGroup, IssueDocument } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatArtifactsPanel } from "./ChatArtifactsPanel";

const mockList = vi.hoisted(() => vi.fn());
const mockListDocuments = vi.hoisted(() => vi.fn(async () => []));
const mockGetDocument = vi.hoisted(() => vi.fn());
const mockTaskDocumentPanel = vi.hoisted(() =>
  vi.fn(({ issueId, documentKey }: { issueId: string; documentKey: string }) => (
    <div data-testid="mock-task-document-panel">
      Document {issueId}:{documentKey}
    </div>
  )),
);

vi.mock("@/api/artifacts", () => ({
  artifactsApi: { list: mockList },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listDocuments: mockListDocuments,
    getDocument: mockGetDocument,
  },
}));

vi.mock("@/components/task-side-panel/TaskDocumentPanel", () => ({
  TaskDocumentPanel: mockTaskDocumentPanel,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
    companies: [{ id: "company-1", issuePrefix: "PAP", name: "Paperclip" }],
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
    companies: [{ id: "company-1", issuePrefix: "PAP", name: "Paperclip" }],
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeArtifact(overrides: Partial<CompanyArtifact>): CompanyArtifact {
  return {
    id: "art-1",
    source: "document",
    mediaKind: "document",
    title: "Rollout Plan",
    previewText: "Step-by-step rollout plan for the new right panel.",
    contentType: "text/markdown",
    contentPath: null,
    openPath: null,
    downloadPath: null,
    issue: { id: "issue-1", identifier: "PAP-16080", title: "Redesign Artifacts tab" },
    project: { id: "proj-1", name: "Paperclip" },
    createdByAgent: { id: "agent-1", name: "Codex" },
    updatedAt: "2026-12-31T12:00:00.000Z",
    href: "/issues/PAP-16080#document-plan",
    ...overrides,
  };
}

const DOC_PLAN = makeArtifact({
  id: "doc-plan",
  source: "document",
  mediaKind: "document",
  title: "Rollout Plan",
  href: "/issues/PAP-16080#document-plan",
});

const IMG_MOCK = makeArtifact({
  id: "img-1",
  source: "attachment",
  mediaKind: "image",
  title: "panel-layout.png",
  contentType: "image/png",
  contentPath: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='80'/>",
  openPath: "/api/attachments/img-1/content",
  downloadPath: "/api/attachments/img-1/content?download=1",
  href: "/issues/PAP-16080#attachment-img-1",
});

const PR_ARTIFACT = makeArtifact({
  id: "pr-42",
  source: "work_product",
  mediaKind: "pull_request",
  title: "PR #42: Redesign chat Artifacts tab",
  status: "open",
  url: "https://github.com/paperclipai/paperclip/pull/42",
  previewText: "Reuses /artifacts V1 tiles and adds inline breadcrumbs.",
  issue: { id: "issue-2", identifier: "PAP-16154", title: "Chat Artifacts tab" },
  href: "/issues/PAP-16154#work-product-pr-42",
});

const GROUP_16080: CompanyArtifactGroup = {
  id: "task:issue-1",
  groupBy: "task",
  title: "Redesign Artifacts tab",
  issue: DOC_PLAN.issue,
  count: 2,
  mediaKinds: ["document", "image"],
  updatedAt: DOC_PLAN.updatedAt,
  href: "/issues/PAP-16080",
  previewArtifacts: [DOC_PLAN, IMG_MOCK],
};

const GROUP_16154: CompanyArtifactGroup = {
  id: "task:issue-2",
  groupBy: "task",
  title: "Chat Artifacts tab",
  issue: PR_ARTIFACT.issue,
  count: 1,
  mediaKinds: ["pull_request"],
  updatedAt: PR_ARTIFACT.updatedAt,
  href: "/issues/PAP-16154",
  previewArtifacts: [PR_ARTIFACT],
};

const mountedRoots: Array<{ root: Root; host: HTMLDivElement }> = [];

function renderPanel(ui: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  act(() => {
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>{ui}</TooltipProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  mountedRoots.push({ root, host });
  return { host };
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!;
    act(() => entry.root.unmount());
    entry.host.remove();
  }
  window.localStorage.clear();
  mockList.mockReset();
  mockListDocuments.mockReset();
  mockListDocuments.mockResolvedValue([]);
  mockGetDocument.mockReset();
  mockTaskDocumentPanel.mockClear();
});

describe("ChatArtifactsPanel", () => {
  it("scopes queries to agentId (or projectId) with library scope and task grouping by default", async () => {
    mockList.mockResolvedValue({
      artifacts: [],
      groups: [GROUP_16080, GROUP_16154],
      nextCursor: null,
    });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" />,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="artifact-v1-stack-tile"]')).toBeTruthy();
      });
    });

    expect(mockList).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        scope: "library",
        agentId: "agent-1",
        kind: "all",
        groupBy: "task",
      }),
      expect.any(Object),
    );
    expect(host.querySelector('[data-testid="artifact-v1-grid"]')?.getAttribute("data-artifact-surface")).toBe("panel");
  });

  it("drills into a task stack with breadcrumbs, opens a document inline without a modal gallery, and navigates back", async () => {
    mockList.mockImplementation(async (_companyId: string, params: { groupIssueId?: string }) => {
      if (params.groupIssueId === "issue-1") {
        return {
          artifacts: [DOC_PLAN, IMG_MOCK],
          groups: [],
          selectedGroup: GROUP_16080,
          nextCursor: null,
        };
      }
      return {
        artifacts: [],
        groups: [GROUP_16080, GROUP_16154],
        nextCursor: null,
      };
    });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" />,
    );

    // Wait for stack tile to appear
    await act(async () => {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="artifact-v1-stack-tile-open"]')).toBeTruthy();
      });
    });

    // Click stack tile to drill into PAP-16080
    const stackBtn = host.querySelector<HTMLButtonElement>('[data-testid="artifact-v1-stack-tile-open"]')!;
    await act(async () => {
      stackBtn.click();
    });

    await act(async () => {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="chat-artifacts-breadcrumb"]')?.textContent).toContain("PAP-16080");
        expect(host.querySelectorAll('[data-testid="artifact-v1-single-tile"]').length).toBe(2);
      });
    });

    // Click the document tile — opens inline TaskDocumentPanel, NOT ImageGalleryModal
    const firstTileBtn = host.querySelector<HTMLButtonElement>('[data-testid="artifact-v1-single-tile-open"]')!;
    await act(async () => {
      firstTileBtn.click();
    });

    await act(async () => {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="chat-artifact-inline-document"]')).toBeTruthy();
        expect(host.querySelector('[data-testid="mock-task-document-panel"]')?.textContent).toContain("issue-1:plan");
      });
    });

    // Breadcrumb shows Artifacts > PAP-16080 > Rollout Plan
    const breadcrumb = host.querySelector('[data-testid="chat-artifacts-breadcrumb"]')!;
    expect(breadcrumb.textContent).toContain("Artifacts");
    expect(breadcrumb.textContent).toContain("PAP-16080");
    expect(breadcrumb.textContent).toContain("Rollout Plan");
    // No modal/dialog gallery opened
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Click PAP-16080 crumb -> returns to task stack view
    const groupCrumb = host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-crumb-group"]')!;
    await act(async () => {
      groupCrumb.click();
    });
    expect(host.querySelector('[data-testid="chat-artifact-inline-document"]')).toBeNull();
    expect(host.querySelector('[data-testid="chat-artifacts-crumb-current"]')?.textContent).toContain("PAP-16080");

    // Click Artifacts crumb -> returns to root stack list
    const rootCrumb = host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-crumb-root"]')!;
    await act(async () => {
      rootCrumb.click();
    });
    expect(host.querySelector('[data-testid="chat-artifacts-breadcrumb-bar"]')).toBeNull();
    expect(host.querySelector('[data-testid="artifact-v1-stack-tile"]')).toBeTruthy();
  });

  it("supports filtering by kind, switching to list layout, and viewing non-document artifacts inline", async () => {
    const sampleDoc: IssueDocument = {
      id: "doc-plan",
      companyId: "company-1",
      issueId: "issue-1",
      key: "plan",
      title: "Rollout Plan",
      format: "markdown",
      body: "# Rollout Plan\n\nShip the redesigned tab.",
      latestRevisionId: "rev-1",
      latestRevisionNumber: 1,
      createdByAgentId: "agent-1",
      createdByUserId: null,
      updatedByAgentId: "agent-1",
      updatedByUserId: null,
      lockedAt: null,
      lockedByAgentId: null,
      lockedByUserId: null,
      createdAt: new Date("2026-12-31T12:00:00.000Z"),
      updatedAt: new Date("2026-12-31T12:00:00.000Z"),
    };

    const { host } = renderPanel(
      <ChatArtifactsPanel
        companyId="company-1"
        agentId="agent-1"
        fixture={{
          artifacts: [DOC_PLAN, IMG_MOCK, PR_ARTIFACT],
          documentsByKey: { plan: sampleDoc },
        }}
      />,
    );

    // Switch to List layout
    const listBtn = host.querySelector<HTMLButtonElement>('[data-testid="artifact-layout-list"]')!;
    await act(async () => {
      listBtn.click();
    });
    expect(host.querySelector('[data-testid="artifact-v1-list"]')).toBeTruthy();

    // Switch filter to Pull requests
    const prTab = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === "Pull requests",
    )!;
    await act(async () => {
      prTab.click();
    });
    expect(host.querySelectorAll('[data-testid="artifact-v1-list-row"]').length).toBe(1);

    // Open PR artifact inline
    const prRowBtn = host.querySelector<HTMLButtonElement>('[data-testid="artifact-v1-list-row"] button')!;
    await act(async () => {
      prRowBtn.click();
    });
    expect(host.querySelector('[data-testid="chat-artifact-inline-link"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="chat-artifacts-breadcrumb"]')?.textContent).toContain("PR #42");

    // Go back and open Image inline
    const rootCrumb = host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-crumb-root"]')!;
    await act(async () => {
      rootCrumb.click();
    });
    const imgTab = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === "Images",
    )!;
    await act(async () => {
      imgTab.click();
    });
    const imgRowBtn = host.querySelector<HTMLButtonElement>('[data-testid="artifact-v1-list-row"] button')!;
    await act(async () => {
      imgRowBtn.click();
    });
    expect(host.querySelector('[data-testid="chat-artifact-inline-image"]')).toBeTruthy();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("renders the empty state when there are no artifacts", async () => {
    mockList.mockResolvedValue({ artifacts: [], groups: [], nextCursor: null });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" projectId="proj-1" />,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("This project doesn't have any artifacts yet.");
      });
    });
  });
});
