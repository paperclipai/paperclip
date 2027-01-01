// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyArtifact, CompanyArtifactGroup, Issue, IssueDocument } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatArtifactsPanel } from "./ChatArtifactsPanel";

const mockList = vi.hoisted(() => vi.fn());
const mockListDocuments = vi.hoisted(() => vi.fn(async () => [] as IssueDocument[]));
const mockGetDocument = vi.hoisted(() => vi.fn());
const mockUpsertDocument = vi.hoisted(() => vi.fn());
const mockLockDocument = vi.hoisted(() => vi.fn());
const mockUnlockDocument = vi.hoisted(() => vi.fn());
const mockDeleteDocument = vi.hoisted(() => vi.fn());
const mockGetSession = vi.hoisted(() => vi.fn(async () => ({ user: { id: "user-1" } })));
const mockTaskDocumentPanel = vi.hoisted(() =>
  vi.fn(
    ({
      issueId,
      documentKey,
      initialDocument,
      annotationLinkPathname,
    }: {
      issueId: string;
      documentKey: string;
      initialDocument?: IssueDocument;
      annotationLinkPathname?: string;
    }) => (
      <div
        data-testid="mock-task-document-panel"
        data-initial-doc-issue-id={initialDocument?.issueId ?? ""}
        data-annotation-link-pathname={annotationLinkPathname ?? ""}
      >
        Document {issueId}:{documentKey}
      </div>
    ),
  ),
);

vi.mock("@/api/artifacts", () => ({
  artifactsApi: { list: mockList },
}));

vi.mock("@/api/auth", () => ({
  authApi: { getSession: mockGetSession },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listDocuments: mockListDocuments,
    getDocument: mockGetDocument,
    upsertDocument: mockUpsertDocument,
    lockDocument: mockLockDocument,
    unlockDocument: mockUnlockDocument,
    deleteDocument: mockDeleteDocument,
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
  mockUpsertDocument.mockReset();
  mockLockDocument.mockReset();
  mockUnlockDocument.mockReset();
  mockDeleteDocument.mockReset();
  mockGetSession.mockReset();
  mockGetSession.mockResolvedValue({ user: { id: "user-1" } });
  mockTaskDocumentPanel.mockClear();
  vi.restoreAllMocks();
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

  it("does not pass conversation initialDocument for another task's document with the same key and forwards owning annotationLinkPathname", async () => {
    const convIssue = {
      id: "conv-1",
      companyId: "company-1",
      identifier: "PAP-9000",
      title: "Agent chat",
    } as Issue;
    const convNotesDoc: IssueDocument = {
      id: "doc-conv-notes",
      companyId: "company-1",
      issueId: "conv-1",
      key: "notes",
      title: "Conversation Notes",
      format: "markdown",
      body: "Conversation-only body",
      latestRevisionId: "rev-conv",
      latestRevisionNumber: 1,
      createdByAgentId: null,
      createdByUserId: "user-1",
      updatedByAgentId: null,
      updatedByUserId: "user-1",
      lockedAt: null,
      lockedByAgentId: null,
      lockedByUserId: null,
      createdAt: new Date("2026-12-31T10:00:00.000Z"),
      updatedAt: new Date("2026-12-31T10:00:00.000Z"),
    };
    const taskNotesArtifact = makeArtifact({
      id: "document:doc-task-notes",
      title: "Task Notes",
      issue: { id: "issue-1", identifier: "PAP-16080", title: "Child task" },
      href: "/issues/PAP-16080#document-notes",
    });

    mockListDocuments.mockResolvedValue([convNotesDoc]);
    mockList.mockResolvedValue({
      artifacts: [taskNotesArtifact],
      groups: [],
      nextCursor: null,
    });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
    );

    // Switch to Documents view so flat artifacts render
    const docsTab = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === "Documents",
    )!;
    await act(async () => {
      docsTab.click();
    });

    await act(async () => {
      await vi.waitFor(() => {
        expect(host.querySelectorAll('[data-testid="artifact-v1-single-tile-open"]').length).toBe(2);
      });
    });

    // Click the child task's "Task Notes" tile (newest by updatedAt = 12:00 vs conv 10:00)
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="artifact-v1-single-tile-open"]'));
    const taskNotesBtn = buttons.find((b) => b.getAttribute("aria-label")?.includes("Task Notes"))!;
    await act(async () => {
      taskNotesBtn.click();
    });

    await act(async () => {
      await vi.waitFor(() => {
        const panel = host.querySelector('[data-testid="mock-task-document-panel"]');
        expect(panel).toBeTruthy();
        expect(panel?.textContent).toContain("issue-1:notes");
        // Must NOT pass conv-1's document as initialDocument for issue-1
        expect(panel?.getAttribute("data-initial-doc-issue-id")).toBe("");
        // Must pass the owning task's company-prefixed pathname for copy-link
        expect(panel?.getAttribute("data-annotation-link-pathname")).toBe("/PAP/issues/PAP-16080");
      });
    });
  });

  it("deduplicates agent-authored conversation documents using server document:<id> format and preserves human-authored docs in expanded list rows", async () => {
    const convIssue = {
      id: "conv-1",
      companyId: "company-1",
      identifier: "PAP-9000",
      title: "Agent chat",
    } as Issue;
    const agentDoc: IssueDocument = {
      id: "agent-doc-1",
      companyId: "company-1",
      issueId: "conv-1",
      key: "summary",
      title: "Agent Summary",
      format: "markdown",
      body: "Authored by agent",
      latestRevisionId: "rev-1",
      latestRevisionNumber: 1,
      createdByAgentId: "agent-1",
      createdByUserId: null,
      updatedByAgentId: "agent-1",
      updatedByUserId: null,
      lockedAt: null,
      lockedByAgentId: null,
      lockedByUserId: null,
      createdAt: new Date("2026-12-31T08:00:00.000Z"),
      updatedAt: new Date("2026-12-31T08:00:00.000Z"),
    };
    const humanDoc: IssueDocument = {
      id: "human-doc-1",
      companyId: "company-1",
      issueId: "conv-1",
      key: "human-notes",
      title: "Human Notes",
      format: "markdown",
      body: "Authored by human",
      latestRevisionId: "rev-2",
      latestRevisionNumber: 1,
      createdByAgentId: null,
      createdByUserId: "user-1",
      updatedByAgentId: null,
      updatedByUserId: "user-1",
      lockedAt: null,
      lockedByAgentId: null,
      lockedByUserId: null,
      createdAt: new Date("2026-12-31T13:00:00.000Z"),
      updatedAt: new Date("2026-12-31T13:00:00.000Z"),
    };

    const serverAgentDocArtifact = makeArtifact({
      id: "document:agent-doc-1",
      title: "Agent Summary",
      issue: { id: "conv-1", identifier: "PAP-9000", title: "Agent chat" },
      updatedAt: "2026-12-31T08:00:00.000Z",
      href: "/issues/PAP-9000#document-summary",
    });
    const otherServerArtifacts = [1, 2, 3].map((idx) =>
      makeArtifact({
        id: `img-${idx}`,
        source: "attachment",
        mediaKind: "image",
        title: `shot-${idx}.png`,
        issue: { id: "conv-1", identifier: "PAP-9000", title: "Agent chat" },
        updatedAt: `2026-12-31T1${idx}:00:00.000Z`,
        href: `/issues/PAP-9000#attachment-img-${idx}`,
      }),
    );

    const serverConvGroup: CompanyArtifactGroup = {
      id: "task:conv-1",
      groupBy: "task",
      title: "Agent chat",
      issue: { id: "conv-1", identifier: "PAP-9000", title: "Agent chat" },
      // 4 server artifacts (3 images in previewArtifacts + 1 older agent-authored doc outside previewArtifacts)
      count: 4,
      mediaKinds: ["image", "document"],
      updatedAt: "2026-12-31T13:00:00.000Z",
      href: "/issues/PAP-9000",
      previewArtifacts: otherServerArtifacts,
    };

    mockListDocuments.mockResolvedValue([agentDoc, humanDoc]);
    mockList.mockImplementation(async (_companyId: string, params: { groupBy?: string; groupIssueId?: string }) => {
      if (params.groupIssueId === "conv-1") {
        // Library scope only returns agent-authored artifacts, not humanDoc
        return {
          artifacts: [...otherServerArtifacts, serverAgentDocArtifact],
          groups: [],
          nextCursor: null,
        };
      }
      if (params.groupBy === "none") {
        return {
          artifacts: [...otherServerArtifacts, serverAgentDocArtifact],
          groups: [],
          nextCursor: null,
        };
      }
      return {
        artifacts: [],
        groups: [serverConvGroup],
        nextCursor: null,
      };
    });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
    );

    // Wait for stack tile: count must be 4 (server) + 1 (humanDoc) = 5, NOT 6 (agentDoc must not double-count!)
    await act(async () => {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("5 items");
      });
    });

    // Switch to List layout and expand the conversation row
    const listBtn = host.querySelector<HTMLButtonElement>('[data-testid="artifact-layout-list"]')!;
    await act(async () => {
      listBtn.click();
    });

    const toggleBtn = host.querySelector<HTMLButtonElement>('[data-testid="artifact-v1-list-task-toggle"]')!;
    await act(async () => {
      toggleBtn.click();
    });

    // Expanded row must contain all 5 unique items including Human Notes and single Agent Summary
    await act(async () => {
      await vi.waitFor(() => {
        const nestedRows = host.querySelectorAll('[data-testid="artifact-v1-list-children"] > li');
        expect(nestedRows.length).toBe(5);
        expect(host.textContent).toContain("Human Notes");
        expect(host.textContent?.match(/Agent Summary/g)?.length).toBe(1);
      });
    });
  });

  it("supports creating, locking/unlocking, and deleting conversation documents inline", async () => {
    const convIssue = {
      id: "conv-1",
      companyId: "company-1",
      identifier: "PAP-9000",
      title: "Agent chat",
    } as Issue;
    const createdDoc: IssueDocument = {
      id: "new-doc-1",
      companyId: "company-1",
      issueId: "conv-1",
      key: "release-notes",
      title: "Release Notes",
      format: "markdown",
      body: "# Release Notes\n\nShipped.",
      latestRevisionId: "rev-1",
      latestRevisionNumber: 1,
      createdByAgentId: null,
      createdByUserId: "user-1",
      updatedByAgentId: null,
      updatedByUserId: "user-1",
      lockedAt: null,
      lockedByAgentId: null,
      lockedByUserId: null,
      createdAt: new Date("2026-12-31T14:00:00.000Z"),
      updatedAt: new Date("2026-12-31T14:00:00.000Z"),
    };

    mockList.mockResolvedValue({ artifacts: [], groups: [], nextCursor: null });
    mockListDocuments.mockResolvedValue([]);
    mockUpsertDocument.mockImplementation(async () => {
      mockListDocuments.mockResolvedValue([createdDoc]);
      return createdDoc;
    });
    mockLockDocument.mockResolvedValue({ ...createdDoc, lockedAt: new Date("2026-12-31T14:01:00.000Z") });
    mockDeleteDocument.mockResolvedValue({ ok: true });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="chat-artifacts-new-doc"]')).toBeTruthy();
      });
    });

    // Click "+ New doc"
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-new-doc"]')!.click();
    });
    expect(host.querySelector('[data-testid="chat-artifacts-new-doc-form"]')).toBeTruthy();

    // Fill title (auto-slugifies key) and body, then submit
    const titleInput = host.querySelector<HTMLInputElement>('[data-testid="chat-artifacts-new-doc-title"]')!;
    const bodyInput = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-artifacts-new-doc-body"]')!;
    const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setNativeValue(titleInput, "Release Notes");
      setNativeValue(bodyInput, "# Release Notes\n\nShipped.");
    });

    const form = host.querySelector<HTMLFormElement>('[data-testid="chat-artifacts-new-doc-form"] form')!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    await act(async () => {
      await vi.waitFor(() => {
        expect(mockUpsertDocument).toHaveBeenCalledWith("conv-1", "release-notes", {
          title: "Release Notes",
          format: "markdown",
          body: "# Release Notes\n\nShipped.",
          baseRevisionId: null,
        });
        expect(host.querySelector('[data-testid="chat-artifact-inline-document"]')).toBeTruthy();
        expect(host.querySelector('[data-testid="chat-artifact-doc-actions"]')).toBeTruthy();
      });
    });
  });

  it("does not erase a newer draft when an earlier document create request resolves", async () => {
    const convIssue = {
      id: "conv-1",
      companyId: "company-1",
      identifier: "PAP-9000",
      title: "Agent chat",
    } as Issue;
    const firstCreatedDoc: IssueDocument = {
      id: "first-doc-1",
      companyId: "company-1",
      issueId: "conv-1",
      key: "first-draft",
      title: "First Draft",
      format: "markdown",
      body: "First body",
      latestRevisionId: "rev-1",
      latestRevisionNumber: 1,
      createdByAgentId: null,
      createdByUserId: "user-1",
      updatedByAgentId: null,
      updatedByUserId: "user-1",
      lockedAt: null,
      lockedByAgentId: null,
      lockedByUserId: null,
      createdAt: new Date("2026-12-31T14:00:00.000Z"),
      updatedAt: new Date("2026-12-31T14:00:00.000Z"),
    };

    let resolveFirst!: (doc: IssueDocument) => void;
    const pendingFirst = new Promise<IssueDocument>((resolve) => {
      resolveFirst = resolve;
    });

    mockList.mockResolvedValue({ artifacts: [], groups: [], nextCursor: null });
    mockListDocuments.mockResolvedValue([]);
    mockUpsertDocument.mockReturnValueOnce(pendingFirst);

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
    );

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="chat-artifacts-new-doc"]')).toBeTruthy();
    });

    const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // Start first draft and submit while request stays pending
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-new-doc"]')!.click();
    });
    await act(async () => {
      setNativeValue(host.querySelector<HTMLInputElement>('[data-testid="chat-artifacts-new-doc-title"]')!, "First Draft");
      setNativeValue(host.querySelector<HTMLTextAreaElement>('[data-testid="chat-artifacts-new-doc-body"]')!, "First body");
    });
    await act(async () => {
      host
        .querySelector<HTMLFormElement>('[data-testid="chat-artifacts-new-doc-form"] form')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    // Navigate back via Artifacts breadcrumb, open New doc again, and start typing a second draft
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-crumb-root"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-new-doc"]')!.click();
    });
    await act(async () => {
      setNativeValue(host.querySelector<HTMLInputElement>('[data-testid="chat-artifacts-new-doc-title"]')!, "Second Draft");
      setNativeValue(host.querySelector<HTMLTextAreaElement>('[data-testid="chat-artifacts-new-doc-body"]')!, "Keep my second draft");
    });

    // Now resolve the earlier save — must NOT clear the second draft or navigate away
    await act(async () => {
      resolveFirst(firstCreatedDoc);
      await pendingFirst;
    });

    expect(host.querySelector('[data-testid="chat-artifacts-new-doc-form"]')).toBeTruthy();
    expect(host.querySelector<HTMLInputElement>('[data-testid="chat-artifacts-new-doc-title"]')?.value).toBe("Second Draft");
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="chat-artifacts-new-doc-body"]')?.value).toBe("Keep my second draft");
    expect(host.querySelector('[data-testid="chat-artifact-inline-document"]')).toBeNull();
  });

  it("persists and restores unfinished new-document drafts across unmount/remount and clears on cancel", async () => {
    const convIssue = {
      id: "conv-draft-1",
      companyId: "company-1",
      identifier: "PAP-9010",
      title: "Draft chat",
    } as Issue;

    mockList.mockResolvedValue({ artifacts: [], groups: [], nextCursor: null });
    mockListDocuments.mockResolvedValue([]);

    const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // First mount: open New doc and type an unfinished draft
    const firstMount = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
    );
    await vi.waitFor(() => {
      expect(firstMount.host.querySelector('[data-testid="chat-artifacts-new-doc"]')).toBeTruthy();
    });
    await act(async () => {
      firstMount.host.querySelector<HTMLButtonElement>('[data-testid="chat-artifacts-new-doc"]')!.click();
    });
    await act(async () => {
      setNativeValue(
        firstMount.host.querySelector<HTMLInputElement>('[data-testid="chat-artifacts-new-doc-title"]')!,
        "WIP Architecture",
      );
      setNativeValue(
        firstMount.host.querySelector<HTMLTextAreaElement>('[data-testid="chat-artifacts-new-doc-body"]')!,
        "Unfinished notes to preserve.",
      );
    });

    // Unmount (simulates switching right-panel tab or reloading)
    const mounted = mountedRoots.pop()!;
    act(() => mounted.root.unmount());
    mounted.host.remove();

    // Second mount: draft should restore automatically with typed values
    const secondMount = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
    );
    await vi.waitFor(() => {
      expect(secondMount.host.querySelector('[data-testid="chat-artifacts-new-doc-form"]')).toBeTruthy();
      expect(
        secondMount.host.querySelector<HTMLInputElement>('[data-testid="chat-artifacts-new-doc-title"]')?.value,
      ).toBe("WIP Architecture");
      expect(
        secondMount.host.querySelector<HTMLTextAreaElement>('[data-testid="chat-artifacts-new-doc-body"]')?.value,
      ).toBe("Unfinished notes to preserve.");
    });

    // Clicking Cancel clears the stored draft
    const cancelBtn = Array.from(
      secondMount.host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-artifacts-new-doc-form"] button'),
    ).find((b) => b.textContent?.trim() === "Cancel")!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(secondMount.host.querySelector('[data-testid="chat-artifacts-new-doc-form"]')).toBeNull();
    expect(window.localStorage.getItem("paperclip:new-document-draft:v1:user-1:conv-draft-1:general")).toBeNull();
  });

  it("includes conversation documents authored by another agent in Tasks view and supports paging inside expanded list rows", async () => {
    const convIssue = {
      id: "conv-2",
      companyId: "company-1",
      identifier: "PAP-9002",
      title: "Multi-agent chat",
    } as Issue;
    const otherAgentDoc: IssueDocument = {
      id: "other-agent-doc-1",
      companyId: "company-1",
      issueId: "conv-2",
      key: "peer-review",
      title: "Peer Review Notes",
      format: "markdown",
      body: "Authored by another agent.",
      latestRevisionId: "rev-1",
      latestRevisionNumber: 1,
      createdByAgentId: "agent-other",
      createdByUserId: null,
      updatedByAgentId: "agent-other",
      updatedByUserId: null,
      lockedAt: null,
      lockedByAgentId: null,
      lockedByUserId: null,
      createdAt: new Date("2026-12-31T12:00:00.000Z"),
      updatedAt: new Date("2026-12-31T12:00:00.000Z"),
    };

    const page1Items = [
      makeArtifact({
        id: "img-a",
        source: "attachment",
        mediaKind: "image",
        title: "page-1-a.png",
        issue: { id: "issue-1", identifier: "PAP-16080", title: "Big task" },
        href: "/issues/PAP-16080#attachment-img-a",
      }),
      makeArtifact({
        id: "img-b",
        source: "attachment",
        mediaKind: "image",
        title: "page-1-b.png",
        issue: { id: "issue-1", identifier: "PAP-16080", title: "Big task" },
        href: "/issues/PAP-16080#attachment-img-b",
      }),
    ];
    const page2Items = [
      makeArtifact({
        id: "img-c",
        source: "attachment",
        mediaKind: "image",
        title: "page-2-c.png",
        issue: { id: "issue-1", identifier: "PAP-16080", title: "Big task" },
        href: "/issues/PAP-16080#attachment-img-c",
      }),
    ];
    const bigGroup: CompanyArtifactGroup = {
      id: "task:issue-1",
      groupBy: "task",
      title: "Big task",
      issue: { id: "issue-1", identifier: "PAP-16080", title: "Big task" },
      count: 3,
      mediaKinds: ["image"],
      updatedAt: "2026-12-31T12:00:00.000Z",
      href: "/issues/PAP-16080",
      previewArtifacts: page1Items,
    };

    mockListDocuments.mockResolvedValue([otherAgentDoc]);
    mockList.mockImplementation(async (_companyId: string, params: { groupIssueId?: string; cursor?: string }) => {
      if (params.groupIssueId === "issue-1") {
        if (params.cursor === "page-2") {
          return { artifacts: page2Items, groups: [], nextCursor: null };
        }
        return { artifacts: page1Items, groups: [], nextCursor: "page-2" };
      }
      return { artifacts: [], groups: [bigGroup], nextCursor: null };
    });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
    );

    // Other-agent conversation doc must appear in Tasks view even though serverGroups excluded it
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Peer Review Notes");
    });

    // Switch to List view, expand Big task, and click "Show more" to load page 2
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="artifact-layout-list"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="artifact-v1-list-task-toggle"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="artifact-v1-list-task-load-more"]')).toBeTruthy();
      expect(host.textContent).toContain("page-1-a.png");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="artifact-v1-list-task-load-more"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain("page-2-c.png");
      expect(host.querySelector('[data-testid="artifact-v1-list-task-load-more"]')).toBeNull();
    });
  });

  it("keeps previous results visible via placeholderData when switching filters on the same scope", async () => {
    let resolveDocs!: (value: { artifacts: CompanyArtifact[]; groups: CompanyArtifactGroup[]; nextCursor: null }) => void;
    const pendingDocs = new Promise<{ artifacts: CompanyArtifact[]; groups: CompanyArtifactGroup[]; nextCursor: null }>((resolve) => {
      resolveDocs = resolve;
    });

    mockList.mockImplementation((_companyId: string, params: { kind?: string; groupBy?: string }) => {
      if (params.groupBy === "none" && params.kind === "document") {
        return pendingDocs;
      }
      return Promise.resolve({
        artifacts: [],
        groups: [GROUP_16080],
        nextCursor: null,
      });
    });

    const { host } = renderPanel(
      <ChatArtifactsPanel companyId="company-1" agentId="agent-1" />,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="artifact-v1-stack-tile"]')).toBeTruthy();
      });
    });

    // Switch to Documents while its query is still pending
    const docsTab = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === "Documents",
    )!;
    await act(async () => {
      docsTab.click();
    });

    // Previous results stay visible — no skeleton flash and no empty state flash
    expect(host.querySelector('[data-testid="artifact-v1-stack-tile"]')).toBeTruthy();
    expect(host.textContent).not.toContain("Nothing of this type yet.");

    // Resolve Documents query -> updates in place
    await act(async () => {
      resolveDocs({ artifacts: [DOC_PLAN], groups: [], nextCursor: null });
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="artifact-v1-single-tile"]')).toBeTruthy();
      });
    });
  });

  it("sets preload='none' on inline video viewers", () => {
    const videoArtifact = makeArtifact({
      id: "vid-1",
      source: "attachment",
      mediaKind: "video",
      title: "demo.mp4",
      contentType: "video/mp4",
      contentPath: "/api/attachments/vid-1/content",
      href: "/issues/PAP-16080#attachment-vid-1",
    });

    const { host } = renderPanel(
      <ChatArtifactsPanel
        companyId="company-1"
        agentId="agent-1"
        fixture={{
          artifacts: [videoArtifact],
          initialSelectedArtifact: videoArtifact,
        }}
      />,
    );

    const video = host.querySelector<HTMLVideoElement>('[data-testid="chat-artifact-inline-video"] video');
    expect(video).toBeTruthy();
    expect(video?.getAttribute("preload")).toBe("none");
  });

  it("merges multi-page large collections with conversation documents within a deterministic work bound", async () => {
    const convIssue = {
      id: "conv-1",
      companyId: "company-1",
      identifier: "PAP-9000",
      title: "Large chat",
    } as Issue;

    const PAGE_COUNT = 4;
    const PAGE_SIZE = 50;
    const TOTAL_SERVER = PAGE_COUNT * PAGE_SIZE; // 200 server artifacts
    const OVERLAP_DOCS = 20;
    const EXTRA_HUMAN_DOCS = 20;

    // 200 server artifacts across 4 pages (first 20 are agent-authored conversation docs)
    const serverPages: CompanyArtifact[][] = Array.from({ length: PAGE_COUNT }, (_, pageIdx) =>
      Array.from({ length: PAGE_SIZE }, (_, idx) => {
        const globalIdx = pageIdx * PAGE_SIZE + idx;
        const isConvAgentDoc = globalIdx < OVERLAP_DOCS;
        const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, globalIdx)).toISOString();
        return makeArtifact({
          id: isConvAgentDoc ? `document:conv-agent-doc-${globalIdx}` : `document:server-doc-${globalIdx}`,
          source: "document",
          mediaKind: "document",
          title: isConvAgentDoc ? `Agent Doc ${globalIdx}` : `Server Doc ${globalIdx}`,
          issue: isConvAgentDoc
            ? { id: "conv-1", identifier: "PAP-9000", title: "Large chat" }
            : { id: `issue-${globalIdx % 10}`, identifier: `PAP-${16000 + (globalIdx % 10)}`, title: "Task" },
          updatedAt: ts,
          href: `/issues/PAP-9000#document-doc-${globalIdx}`,
        });
      }),
    );

    const conversationDocs: IssueDocument[] = [
      ...Array.from({ length: OVERLAP_DOCS }, (_, idx): IssueDocument => ({
        id: `conv-agent-doc-${idx}`,
        companyId: "company-1",
        issueId: "conv-1",
        key: `agent-doc-${idx}`,
        title: `Agent Doc ${idx}`,
        format: "markdown",
        body: "Overlap body",
        latestRevisionId: `rev-a-${idx}`,
        latestRevisionNumber: 1,
        createdByAgentId: "agent-1",
        createdByUserId: null,
        updatedByAgentId: "agent-1",
        updatedByUserId: null,
        lockedAt: null,
        lockedByAgentId: null,
        lockedByUserId: null,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, idx)),
        updatedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, idx)),
      })),
      ...Array.from({ length: EXTRA_HUMAN_DOCS }, (_, idx): IssueDocument => ({
        id: `conv-human-doc-${idx}`,
        companyId: "company-1",
        issueId: "conv-1",
        key: `human-doc-${idx}`,
        title: `Human Doc ${idx}`,
        format: "markdown",
        body: "Human body",
        latestRevisionId: `rev-h-${idx}`,
        latestRevisionNumber: 1,
        createdByAgentId: null,
        createdByUserId: "user-1",
        updatedByAgentId: null,
        updatedByUserId: "user-1",
        lockedAt: null,
        lockedByAgentId: null,
        lockedByUserId: null,
        createdAt: new Date(Date.UTC(2026, 11, 2, 0, 0, idx)),
        updatedAt: new Date(Date.UTC(2026, 11, 2, 0, 0, idx)),
      })),
    ];

    // Trigger IntersectionObserver immediately when loadMoreRef mounts so all 4 pages load
    const originalIO = globalThis.IntersectionObserver;
    const observers: Array<() => void> = [];
    globalThis.IntersectionObserver = class {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe() {
        observers.push(() => {
          this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        });
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      scrollMargin = "";
      thresholds = [];
    };

    // Deterministic work bound on Date.parse (O(N) per merge, never O(N log N) or O(N^2))
    const realDateParse = Date.parse;
    let parseCalls = 0;
    const MAX_PARSE_CALLS = 1_500;
    const parseSpy = vi.spyOn(Date, "parse").mockImplementation((value: string) => {
      parseCalls += 1;
      if (parseCalls > MAX_PARSE_CALLS) {
        throw new Error(`Date.parse work bound exceeded: ${parseCalls} > ${MAX_PARSE_CALLS}`);
      }
      return realDateParse(value);
    });

    try {
      mockListDocuments.mockResolvedValue(conversationDocs);
      mockList.mockImplementation(async (_companyId: string, params: { cursor?: string; groupBy?: string }) => {
        if (params.groupBy === "task") {
          return { artifacts: [], groups: [], nextCursor: null };
        }
        const pageIdx = params.cursor ? Number(params.cursor) : 0;
        return {
          artifacts: serverPages[pageIdx] ?? [],
          groups: [],
          nextCursor: pageIdx + 1 < PAGE_COUNT ? String(pageIdx + 1) : null,
        };
      });

      const { host } = renderPanel(
        <ChatArtifactsPanel companyId="company-1" agentId="agent-1" conversationIssue={convIssue} />,
      );

      // Switch to Documents view (flat paginated collection)
      const docsTab = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find(
        (btn) => btn.textContent?.trim() === "Documents",
      )!;
      await act(async () => {
        docsTab.click();
      });

      // Wait for page 0 to render (50 server + 20 human = 70 unique items)
      await vi.waitFor(() => {
        expect(host.querySelectorAll('[data-testid="artifact-v1-single-tile"]').length).toBe(
          PAGE_SIZE + EXTRA_HUMAN_DOCS,
        );
      });

      // Trigger pagination for remaining pages
      for (let page = 1; page < PAGE_COUNT; page++) {
        await vi.waitFor(() => {
          expect(observers.length).toBeGreaterThan(0);
        });
        const trigger = observers.pop()!;
        await act(async () => {
          trigger();
        });
        await vi.waitFor(() => {
          expect(host.querySelectorAll('[data-testid="artifact-v1-single-tile"]').length).toBe(
            (page + 1) * PAGE_SIZE + EXTRA_HUMAN_DOCS,
          );
        });
      }

      await vi.waitFor(() => {
        const tiles = host.querySelectorAll('[data-testid="artifact-v1-single-tile"]');
        expect(tiles.length).toBe(TOTAL_SERVER + EXTRA_HUMAN_DOCS);
      });

      expect(parseCalls).toBeGreaterThan(0);
      expect(parseCalls).toBeLessThanOrEqual(MAX_PARSE_CALLS);
    } finally {
      parseSpy.mockRestore();
      globalThis.IntersectionObserver = originalIO;
    }
  });
});
