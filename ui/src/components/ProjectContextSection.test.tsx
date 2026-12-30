// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, ProjectContextItem } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { artifactsApi } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
import { projectsApi } from "@/api/projects";
import * as searchableSelect from "@/lib/searchable-select";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectArtifactsPickerDialog, ProjectChatsPickerDialog } from "./ProjectContextPickers";
import { ProjectContextSection } from "./ProjectContextSection";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: vi.fn(),
    listContext: vi.fn(),
    listContextPage: vi.fn(),
    uploadProjectContextFile: vi.fn(),
    addContextLinks: vi.fn(),
    removeContextItem: vi.fn(),
    removeContextFolder: vi.fn(),
    repositoryOptions: vi.fn(),
    gitAuthorization: vi.fn(),
    gitAuthorizationOptions: vi.fn(),
    setRepositories: vi.fn(),
  },
}));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({
  ConnectionSetupFlow: () => null,
}));
vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    listPicker: vi.fn(),
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listCompact: vi.fn(),
  },
}));
vi.mock("@/api/artifacts", () => ({
  artifactsApi: {
    list: vi.fn(),
    listPicker: vi.fn(),
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const projectFixture = {
  id: "proj-1",
  companyId: "company-1",
  name: "API Performance",
} as Project;

function makeFileContextItem(id: string, title: string, relativePath: string, assetId: string): ProjectContextItem {
  return {
    id,
    companyId: "company-1",
    projectId: "proj-1",
    kind: "file",
    title,
    assetId,
    relativePath,
    contentType: "text/markdown",
    byteSize: 120,
    contentPath: `/api/assets/${assetId}/content`,
    issueId: null,
    issueIdentifier: null,
    issueScope: null,
    artifactSource: null,
    artifactSourceId: null,
    mediaKind: null,
    href: null,
    metadata: null,
    createdByUserId: "user-1",
    createdByAgentId: null,
    createdAt: new Date("2026-12-26T10:00:00Z"),
    updatedAt: new Date("2026-12-26T10:00:00Z"),
  };
}

beforeEach(() => {
  vi.mocked(projectsApi.list).mockResolvedValue([]);
  vi.mocked(projectsApi.listContext).mockResolvedValue([]);
  vi.mocked(projectsApi.listContextPage).mockResolvedValue({ items: [], hasMore: false, nextOffset: null });
  vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
    repositories: [],
    connectionCount: 0,
    failedConnectionCount: 0,
  });
  vi.mocked(projectsApi.setRepositories).mockResolvedValue(projectFixture);
  vi.mocked(projectsApi.addContextLinks).mockResolvedValue([]);
  vi.mocked(projectsApi.removeContextItem).mockResolvedValue({ id: "removed", removed: true });
  vi.mocked(projectsApi.removeContextFolder).mockResolvedValue({
    folder: "design-docs",
    removed: true,
    deletedCount: 2,
  });
  vi.mocked(agentChatsApi.listPicker).mockResolvedValue({ items: [], hasMore: false });
  vi.mocked(issuesApi.listCompact).mockResolvedValue([]);
  vi.mocked(artifactsApi.list).mockResolvedValue({ artifacts: [], nextCursor: null });
  vi.mocked(artifactsApi.listPicker).mockResolvedValue({ items: [], nextCursor: null });
});

afterEach(() => vi.clearAllMocks());

function mountElement(element: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    client,
    container,
    async mount() {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <QueryClientProvider client={client}>
              <TooltipProvider>{element}</TooltipProvider>
            </QueryClientProvider>
          </MemoryRouter>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
      client.clear();
    },
  };
}

describe("ProjectContextSection & ProjectContextPickers", () => {
  it("expands uploaded folders to browse and open individual files and loads additional pages on demand", async () => {
    vi.mocked(projectsApi.listContextPage)
      .mockResolvedValueOnce({
        items: [
          makeFileContextItem("ctx-file-1", "wireframe.md", "design-docs/wireframe.md", "asset-1"),
          makeFileContextItem("ctx-file-2", "tokens.json", "design-docs/sub/tokens.json", "asset-2"),
        ],
        hasMore: true,
        nextOffset: 50,
      })
      .mockResolvedValueOnce({
        items: [makeFileContextItem("ctx-file-3", "notes.md", "notes.md", "asset-3")],
        hasMore: false,
        nextOffset: null,
      });

    const harness = mountElement(<ProjectContextSection project={projectFixture} />);
    try {
      await harness.mount();

      const toggleBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Expand design-docs/"]')!;
      expect(toggleBtn).not.toBeNull();
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector('a[href="/api/assets/asset-1/content"]')).toBeNull();

      await act(async () => toggleBtn.click());
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

      const firstLink = document.querySelector<HTMLAnchorElement>('a[href="/api/assets/asset-1/content"]');
      const secondLink = document.querySelector<HTMLAnchorElement>('a[href="/api/assets/asset-2/content"]');
      expect(firstLink?.textContent).toBe("wireframe.md");
      expect(secondLink?.textContent).toBe("sub/tokens.json");

      // Load page 2 on demand
      const showMoreBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Show more")!;
      expect(showMoreBtn).toBeTruthy();
      await act(async () => {
        showMoreBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(projectsApi.listContextPage).toHaveBeenCalledWith(
        "proj-1",
        { limit: 50, offset: 50 },
        "company-1",
        expect.anything(),
      );
      expect(document.body.textContent).toContain("notes.md");
    } finally {
      await harness.unmount();
    }
  });

  it("removes an already-attached chat when unchecked in the chats picker and refreshes context", async () => {
    vi.mocked(projectsApi.listContextPage).mockResolvedValue({
      items: [
        {
          id: "ctx-chat-1",
          companyId: "company-1",
          projectId: "proj-1",
          kind: "chat",
          title: "Existing linked chat",
          assetId: null,
          relativePath: null,
          contentType: null,
          byteSize: null,
          contentPath: null,
          issueId: "issue-chat-1",
          issueIdentifier: "PAP-10",
          issueScope: "chat",
          artifactSource: null,
          artifactSourceId: null,
          mediaKind: null,
          href: null,
          metadata: null,
          createdByUserId: "user-1",
          createdByAgentId: null,
          createdAt: new Date("2026-12-26T10:00:00Z"),
          updatedAt: new Date("2026-12-26T10:00:00Z"),
        },
      ],
      hasMore: false,
      nextOffset: null,
    });
    vi.mocked(agentChatsApi.listPicker).mockResolvedValue({
      items: [
        {
          id: "issue-chat-1",
          title: "Existing linked chat",
          scope: "chat",
          identifier: "PAP-10",
          updatedAt: "2026-12-26T10:00:00Z",
        },
        {
          id: "issue-chat-2",
          title: "Newly selected chat",
          scope: "chat",
          identifier: "PAP-11",
          updatedAt: "2026-12-26T11:00:00Z",
        },
      ],
      hasMore: false,
    });

    const harness = mountElement(<ProjectContextSection project={projectFixture} />);
    try {
      await harness.mount();
      const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add project context"]')!;
      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        addBtn.click();
      });
      const addChatsItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
        el.textContent?.includes("Add chats"),
      ) as HTMLElement | undefined;
      expect(addChatsItem).toBeTruthy();
      await act(async () => {
        addChatsItem!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const existingCheckbox = await vi.waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(
          'button[role="checkbox"][aria-label="Existing linked chat"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });
      const newCheckbox = document.querySelector<HTMLButtonElement>(
        'button[role="checkbox"][aria-label="Newly selected chat"]',
      )!;
      expect(existingCheckbox.getAttribute("data-state")).toBe("checked");
      await act(async () => {
        existingCheckbox.click();
        newCheckbox.click();
      });
      const confirmBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.startsWith("Add ("),
      )!;
      await act(async () => {
        confirmBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(projectsApi.addContextLinks).toHaveBeenCalledWith(
        "proj-1",
        { chatIssueIds: ["issue-chat-2"] },
        "company-1",
      );
      expect(projectsApi.removeContextItem).toHaveBeenCalledWith("proj-1", "ctx-chat-1", "company-1");
    } finally {
      await harness.unmount();
    }
  });

  it("batches >100 chat additions within API limits and keeps picker search work bounded linearly", async () => {
    const chatCount = 120;
    const largeChats = Array.from({ length: chatCount }, (_, index) => ({
      id: `chat-${index + 1}`,
      title: `Conversation thread ${index + 1}`,
      scope: "chat",
      identifier: `PAP-${index + 1}`,
      updatedAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString(),
    }));
    vi.mocked(agentChatsApi.listPicker).mockResolvedValue({
      items: largeChats,
      hasMore: false,
    });

    const MAX_MATCH_WORK = chatCount * 3;
    let matchWorkCount = 0;
    const originalScoreFields = searchableSelect.scoreFuzzyTextFields;
    const matchSpy = vi
      .spyOn(searchableSelect, "scoreFuzzyTextFields")
      .mockImplementation((fields, query) => {
        matchWorkCount += 1;
        if (matchWorkCount > MAX_MATCH_WORK) {
          throw new Error(`Runaway chat picker match work: ${matchWorkCount} > ${MAX_MATCH_WORK}`);
        }
        return originalScoreFields(fields, query);
      });

    const harness = mountElement(<ProjectContextSection project={projectFixture} />);
    try {
      await harness.mount();
      const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add project context"]')!;
      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        addBtn.click();
      });
      const addChatsItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
        el.textContent?.includes("Add chats"),
      ) as HTMLElement;
      await act(async () => {
        addChatsItem.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // Check all 120 chats and confirm -> must batch into 100 + 20
      let checkboxes: HTMLButtonElement[] = [];
      for (let attempt = 0; attempt < 50 && checkboxes.length === 0; attempt += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
        checkboxes = [...document.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')];
      }
      expect(checkboxes).toHaveLength(120);
      await act(async () => {
        for (const box of checkboxes) box.click();
      });
      const confirmBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent === "Add (120)",
      )!;
      await act(async () => {
        confirmBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(projectsApi.addContextLinks).toHaveBeenCalledTimes(2);
      const firstBatch = vi.mocked(projectsApi.addContextLinks).mock.calls[0]?.[1] as { chatIssueIds?: string[] };
      const secondBatch = vi.mocked(projectsApi.addContextLinks).mock.calls[1]?.[1] as { chatIssueIds?: string[] };
      expect(firstBatch.chatIssueIds).toHaveLength(100);
      expect(secondBatch.chatIssueIds).toHaveLength(20);
      expect(matchWorkCount).toBe(0);
    } finally {
      matchSpy.mockRestore();
      await harness.unmount();
    }
  });

  it("sends search text to the API and loads next pages on demand in chats and artifacts pickers", async () => {
    vi.mocked(agentChatsApi.listPicker).mockResolvedValueOnce({
      items: [
        {
          id: "chat-1",
          title: "Recent chat",
          scope: "chat",
          identifier: "PAP-1",
          updatedAt: "2026-12-26T12:00:00Z",
        },
      ],
      hasMore: true,
    });
    vi.mocked(agentChatsApi.listPicker).mockResolvedValueOnce({
      items: [
        {
          id: "chat-2",
          title: "Older archived chat",
          scope: "chat",
          identifier: "PAP-2",
          updatedAt: "2026-12-20T12:00:00Z",
        },
      ],
      hasMore: false,
    });
    vi.mocked(agentChatsApi.listPicker).mockResolvedValue({
      items: [
        {
          id: "chat-old-search",
          title: "Found older server match",
          scope: "chat",
          identifier: "PAP-9",
          updatedAt: "2026-11-01T12:00:00Z",
        },
      ],
      hasMore: false,
    });

    const onConfirm = vi.fn();
    const chatsHarness = mountElement(
      <ProjectChatsPickerDialog
        open
        onOpenChange={() => {}}
        companyId="company-1"
        initialSelected={[]}
        onConfirm={onConfirm}
      />,
    );
    try {
      await chatsHarness.mount();
      expect(document.body.textContent).toContain("Recent chat");
      const showMoreBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Show more"),
      )!;
      expect(showMoreBtn).toBeTruthy();

      await act(async () => showMoreBtn.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(agentChatsApi.listPicker).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({ offset: 50, limit: 50 }),
        expect.anything(),
      );
      expect(document.body.textContent).toContain("Older archived chat");

      const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "Found older");
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(agentChatsApi.listPicker).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({ q: "Found older" }),
        expect.anything(),
      );
      expect(issuesApi.listCompact).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({ q: "Found older" }),
        expect.anything(),
      );
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Found older server match");
      });
    } finally {
      await chatsHarness.unmount();
    }

    vi.mocked(artifactsApi.listPicker).mockResolvedValueOnce({
      items: [
        {
          id: "document:doc-1",
          source: "document",
          title: "Page 1 Spec",
          mediaKind: "document",
          href: "/issues/PAP-1",
          updatedAt: "2026-12-26T12:00:00Z",
          issue: { id: "issue-1", identifier: "PAP-1", title: "Task 1" },
        },
      ],
      nextCursor: "cursor-page-2",
    });
    vi.mocked(artifactsApi.listPicker).mockResolvedValueOnce({
      items: [
        {
          id: "document:doc-2",
          source: "document",
          title: "Page 2 Spec",
          mediaKind: "document",
          href: "/issues/PAP-2",
          updatedAt: "2026-12-26T11:00:00Z",
          issue: { id: "issue-2", identifier: "PAP-2", title: "Task 2" },
        },
      ],
      nextCursor: null,
    });

    const artifactsHarness = mountElement(
      <ProjectArtifactsPickerDialog
        open
        onOpenChange={() => {}}
        companyId="company-1"
        initialSelected={[]}
        onConfirm={() => {}}
      />,
    );
    try {
      await artifactsHarness.mount();
      expect(document.body.textContent).toContain("Page 1 Spec");
      const showMoreBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Show more"),
      )!;
      await act(async () => showMoreBtn.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(artifactsApi.listPicker).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({ cursor: "cursor-page-2" }),
        expect.anything(),
      );
      expect(artifactsApi.list).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("Page 2 Spec");
    } finally {
      await artifactsHarness.unmount();
    }
  });

  it("keeps Show more reachable on an empty first page, removes folders server-side, and refreshes after partial upload failure", async () => {
    vi.mocked(projectsApi.listContextPage)
      .mockResolvedValueOnce({ items: [], hasMore: true, nextOffset: 50 })
      .mockResolvedValueOnce({
        items: [makeFileContextItem("ctx-f-1", "spec.md", "design-docs/spec.md", "asset-10")],
        hasMore: false,
        nextOffset: null,
      })
      .mockResolvedValue({
        items: [makeFileContextItem("ctx-f-1", "spec.md", "design-docs/spec.md", "asset-10")],
        hasMore: false,
        nextOffset: null,
      });

    const harness = mountElement(<ProjectContextSection project={projectFixture} />);
    try {
      await harness.mount();

      // Even though page 1 had 0 visible items, Show more must still render when hasMore is true
      const showMoreBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Show more")!;
      expect(showMoreBtn).toBeTruthy();
      await act(async () => {
        showMoreBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(document.body.textContent).toContain("design-docs/");

      // Folder removal delegates to the server-side folder delete endpoint instead of deleting only loaded rows
      const removeFolderBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Remove design-docs/"]')!;
      await act(async () => {
        removeFolderBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(projectsApi.removeContextFolder).toHaveBeenCalledWith("proj-1", "design-docs", "company-1");
      expect(projectsApi.removeContextItem).not.toHaveBeenCalled();

      // Partial folder upload failure still invalidates and refreshes context so saved files appear
      const listCallsBeforeUpload = vi.mocked(projectsApi.listContextPage).mock.calls.length;
      vi.mocked(projectsApi.uploadProjectContextFile)
        .mockResolvedValueOnce(makeFileContextItem("ctx-f-2", "ok.md", "batch/ok.md", "asset-11"))
        .mockRejectedValueOnce(new Error("Second file rejected"));

      const folderInput = document.querySelector<HTMLInputElement>('input[aria-label="Upload project context folder"]')!;
      const f1 = new File(["ok"], "ok.md", { type: "text/markdown" });
      const f2 = new File(["bad"], "bad.md", { type: "text/markdown" });
      Object.defineProperty(f1, "webkitRelativePath", { value: "batch/ok.md", configurable: true });
      Object.defineProperty(f2, "webkitRelativePath", { value: "batch/bad.md", configurable: true });
      Object.defineProperty(folderInput, "files", { value: [f1, f2], configurable: true });

      await act(async () => {
        folderInput.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(document.body.textContent).toContain("Second file rejected");
      expect(vi.mocked(projectsApi.listContextPage).mock.calls.length).toBeGreaterThan(listCallsBeforeUpload);
    } finally {
      await harness.unmount();
    }
  });

  it("bounds search render work linearly for company-sized chat and artifact pickers", async () => {
    const itemCount = 240;
    vi.mocked(agentChatsApi.listPicker).mockResolvedValue({
      items: Array.from({ length: itemCount }, (_, index) => ({
        id: `chat-${index + 1}`,
        title: `Thread ${String(index + 1).padStart(3, "0")}`,
        scope: "chat",
        identifier: `PAP-${index + 1}`,
        updatedAt: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
      })),
      hasMore: false,
    });
    vi.mocked(issuesApi.listCompact).mockResolvedValue([]);
    vi.mocked(artifactsApi.listPicker).mockResolvedValue({
      items: Array.from({ length: itemCount }, (_, index) => ({
        id: `document:doc-${index + 1}`,
        source: "document" as const,
        title: `Artifact Doc ${String(index + 1).padStart(3, "0")}`,
        mediaKind: "document" as const,
        href: `/issues/PAP-${index + 1}`,
        updatedAt: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
        issue: { id: `issue-${index + 1}`, identifier: `PAP-${index + 1}`, title: `Task ${index + 1}` },
      })),
      nextCursor: null,
    });

    const MAX_MATCH_WORK = itemCount * 4;
    let matchWorkCount = 0;
    const originalScoreFields = searchableSelect.scoreFuzzyTextFields;
    const matchSpy = vi
      .spyOn(searchableSelect, "scoreFuzzyTextFields")
      .mockImplementation((fields, query) => {
        matchWorkCount += 1;
        if (matchWorkCount > MAX_MATCH_WORK) {
          throw new Error(`Runaway picker match work: ${matchWorkCount} > ${MAX_MATCH_WORK}`);
        }
        return originalScoreFields(fields, query);
      });

    const chatsHarness = mountElement(
      <ProjectChatsPickerDialog
        open
        onOpenChange={() => {}}
        companyId="company-1"
        initialSelected={[]}
        onConfirm={() => {}}
      />,
    );
    const artifactsHarness = mountElement(
      <ProjectArtifactsPickerDialog
        open
        onOpenChange={() => {}}
        companyId="company-1"
        initialSelected={[]}
        onConfirm={() => {}}
      />,
    );

    try {
      await chatsHarness.mount();
      expect(matchWorkCount).toBe(0);

      const chatSearch = document.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(chatSearch, "Thread 240");
        chatSearch.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(matchWorkCount).toBeLessThanOrEqual(itemCount);
      expect(document.body.textContent).toContain("Thread 240");
      await chatsHarness.unmount();

      await artifactsHarness.mount();
      const beforeArtifactSearch = matchWorkCount;
      const artifactSearch = document.querySelector<HTMLInputElement>('input[aria-label="Search artifacts"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          artifactSearch,
          "Artifact Doc 240",
        );
        artifactSearch.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(matchWorkCount - beforeArtifactSearch).toBeLessThanOrEqual(itemCount);
      expect(document.body.textContent).toContain("Artifact Doc 240");
    } finally {
      matchSpy.mockRestore();
      await artifactsHarness.unmount();
      await chatsHarness.unmount();
    }
  });

  it("shows an inline source error instead of an empty state when one picker source fails", async () => {
    vi.mocked(agentChatsApi.listPicker).mockRejectedValueOnce(new Error("Chats search timed out"));
    vi.mocked(issuesApi.listCompact).mockResolvedValue([]);

    const chatsHarness = mountElement(
      <ProjectChatsPickerDialog
        open
        onOpenChange={() => {}}
        companyId="company-1"
        initialSelected={[]}
        onConfirm={() => {}}
      />,
    );
    try {
      await chatsHarness.mount();
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Chats search timed out");
      });
      expect(document.body.textContent).not.toContain("No matching chats or tasks.");
      const retryBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.toLowerCase().includes("retry") || b.textContent?.toLowerCase().includes("try again"),
      );
      expect(retryBtn).toBeTruthy();
    } finally {
      await chatsHarness.unmount();
    }
  });

  it("preserves chats added concurrently by another user while the picker is open", async () => {
    const initialChatItem: ProjectContextItem = {
      id: "ctx-chat-1",
      companyId: "company-1",
      projectId: "proj-1",
      kind: "chat",
      title: "Original chat",
      assetId: null,
      relativePath: null,
      contentType: null,
      byteSize: null,
      contentPath: null,
      issueId: "issue-chat-1",
      issueIdentifier: "PAP-10",
      issueScope: "chat",
      artifactSource: null,
      artifactSourceId: null,
      mediaKind: null,
      href: null,
      metadata: null,
      createdByUserId: "user-1",
      createdByAgentId: null,
      createdAt: new Date("2026-12-26T10:00:00Z"),
      updatedAt: new Date("2026-12-26T10:00:00Z"),
    };
    const concurrentChatItem: ProjectContextItem = {
      ...initialChatItem,
      id: "ctx-chat-concurrent",
      title: "Added by teammate",
      issueId: "issue-chat-concurrent",
      issueIdentifier: "PAP-12",
    };

    vi.mocked(projectsApi.listContextPage)
      .mockResolvedValueOnce({ items: [initialChatItem], hasMore: false, nextOffset: null })
      .mockResolvedValue({ items: [initialChatItem, concurrentChatItem], hasMore: false, nextOffset: null });
    vi.mocked(agentChatsApi.listPicker).mockResolvedValue({
      items: [
        {
          id: "issue-chat-1",
          title: "Original chat",
          scope: "chat",
          identifier: "PAP-10",
          updatedAt: "2026-12-26T10:00:00Z",
        },
        {
          id: "issue-chat-2",
          title: "My new chat",
          scope: "chat",
          identifier: "PAP-11",
          updatedAt: "2026-12-26T11:00:00Z",
        },
      ],
      hasMore: false,
    });

    const harness = mountElement(<ProjectContextSection project={projectFixture} />);
    try {
      await harness.mount();

      // Open chats picker -> snapshot records only issue-chat-1
      const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add project context"]')!;
      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        addBtn.click();
      });
      const addChatsItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
        el.textContent?.includes("Add chats"),
      ) as HTMLElement;
      await act(async () => {
        addChatsItem.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // Simulate a live update refresh while the picker is open adding concurrentChatItem
      await act(async () => {
        await harness.client.invalidateQueries();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // Select My new chat and confirm -> must add issue-chat-2 and MUST NOT delete ctx-chat-concurrent
      const newBox = await vi.waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-label="My new chat"]');
        expect(el).not.toBeNull();
        return el!;
      });
      await act(async () => newBox.click());
      const confirmBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.startsWith("Add ("),
      )!;
      await act(async () => {
        confirmBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(projectsApi.addContextLinks).toHaveBeenCalledWith(
        "proj-1",
        { chatIssueIds: ["issue-chat-2"] },
        "company-1",
      );
      expect(projectsApi.removeContextItem).not.toHaveBeenCalled();
    } finally {
      await harness.unmount();
    }
  });

  it("surfaces pagination failures inline while preserving loaded rows in artifacts picker and project context", async () => {
    vi.mocked(artifactsApi.listPicker)
      .mockResolvedValueOnce({
        items: [
          {
            id: "document:doc-1",
            source: "document",
            title: "Loaded Artifact Page 1",
            mediaKind: "document",
            href: "/issues/PAP-1",
            updatedAt: "2026-12-26T12:00:00Z",
            issue: { id: "issue-1", identifier: "PAP-1", title: "Task 1" },
          },
        ],
        nextCursor: "cursor-2",
      })
      .mockRejectedValueOnce(new Error("Artifact page 2 failed"));

    const artifactsHarness = mountElement(
      <ProjectArtifactsPickerDialog
        open
        onOpenChange={() => {}}
        companyId="company-1"
        initialSelected={[]}
        onConfirm={() => {}}
      />,
    );
    try {
      await artifactsHarness.mount();
      expect(document.body.textContent).toContain("Loaded Artifact Page 1");
      const showMoreBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Show more"),
      )!;
      await act(async () => {
        showMoreBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Artifact page 2 failed");
      });
      expect(document.body.textContent).toContain("Loaded Artifact Page 1");
    } finally {
      await artifactsHarness.unmount();
    }

    vi.mocked(projectsApi.listContextPage)
      .mockResolvedValueOnce({
        items: [makeFileContextItem("ctx-1", "page1.md", "page1.md", "asset-1")],
        hasMore: true,
        nextOffset: 50,
      })
      .mockRejectedValueOnce(new Error("Context page 2 failed"));

    const contextHarness = mountElement(<ProjectContextSection project={projectFixture} />);
    try {
      await contextHarness.mount();
      expect(document.body.textContent).toContain("page1.md");
      const showMoreBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Show more")!;
      await act(async () => {
        showMoreBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Context page 2 failed");
      });
      expect(document.body.textContent).toContain("page1.md");
    } finally {
      await contextHarness.unmount();
    }
  });

  it("unifies environment, repository add/configure/remove, and context items in settings mode", async () => {
    const projectWithRepos = {
      ...projectFixture,
      urlKey: "api-performance",
      workspaces: [
        {
          id: "ws-1",
          companyId: "company-1",
          projectId: "proj-1",
          name: "paperclipai/paperclip",
          repoUrl: "https://github.com/paperclipai/paperclip",
          repoRef: "master",
          defaultRef: "master",
          isPrimary: true,
          metadata: {
            githubRepositoryId: "101",
            githubRepositoryPrivate: false,
          },
        },
      ],
    } as unknown as Project;

    vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
      connectionCount: 1,
      failedConnectionCount: 0,
      repositories: [
        {
          id: "101",
          fullName: "paperclipai/paperclip",
          url: "https://github.com/paperclipai/paperclip",
          private: false,
          connections: ["GitHub"],
        },
        {
          id: "102",
          fullName: "paperclipai/docs",
          url: "https://github.com/paperclipai/docs",
          private: false,
          connections: ["GitHub"],
        },
      ],
    });
    vi.mocked(projectsApi.setRepositories).mockResolvedValue({
      ...projectWithRepos,
      workspaces: [
        ...projectWithRepos.workspaces,
        {
          id: "ws-2",
          companyId: "company-1",
          projectId: "proj-1",
          name: "paperclipai/docs",
          repoUrl: "https://github.com/paperclipai/docs",
          repoRef: "release/v2",
          defaultRef: "release/v2",
          isPrimary: false,
          metadata: {
            githubRepositoryId: "102",
            githubRepositoryPrivate: false,
          },
        },
      ],
    } as unknown as Project);

    const harness = mountElement(
      <ProjectContextSection
        project={projectWithRepos}
        includeRepositories
        environmentRow={
          <div data-testid="project-storage-availability">
            <span>Environment</span>
            <span>Cloud US, Cloud EU</span>
          </div>
        }
      />,
    );
    try {
      await harness.mount();

      // Environment row renders inside the Context card alongside existing repository rows
      expect(document.querySelector('[data-testid="project-storage-availability"]')?.textContent).toContain(
        "Cloud US, Cloud EU",
      );
      expect(document.body.textContent).toContain("paperclipai/paperclip");
      // Crisp single-line repo rows must not render "Default" badges or branch subtext
      expect(document.body.textContent).not.toContain("Default");

      // Open "+" menu -> Add repository -> add paperclipai/docs
      const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add project context"]')!;
      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        addBtn.click();
      });
      const addRepoItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
        el.textContent?.includes("Add repository"),
      ) as HTMLElement | undefined;
      expect(addRepoItem).toBeTruthy();
      await act(async () => {
        addRepoItem!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const docsOption = await vi.waitFor(() => {
        const el = [...document.querySelectorAll('[role="option"]')].find((opt) =>
          opt.textContent?.includes("paperclipai/docs"),
        ) as HTMLElement | undefined;
        expect(el).toBeTruthy();
        return el!;
      });
      await act(async () => docsOption.click());
      const doneBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.startsWith("Done"),
      )!;
      await act(async () => doneBtn.click());

      // Configure base branch on paperclipai/docs via the gear popover
      const configDocsBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Configure paperclipai/docs"]',
      )!;
      expect(configDocsBtn).not.toBeNull();
      await act(async () => configDocsBtn.click());
      const branchInput = document.querySelector<HTMLInputElement>("#repo-base-ref-102")!;
      expect(branchInput).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          branchInput,
          "release/v2",
        );
        branchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });

      // Save repository changes through the inline footer bar
      const saveBtn = [...document.querySelectorAll("button")].find(
        (b) => b.textContent === "Save changes",
      )!;
      expect(saveBtn).toBeTruthy();
      expect(saveBtn.disabled).toBe(false);
      await act(async () => {
        saveBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(projectsApi.setRepositories).toHaveBeenCalledWith(
        "proj-1",
        ["101", "102"],
        undefined,
        undefined,
        { "102": "release/v2" },
      );
      expect(document.querySelector('[role="status"]')?.textContent).toBe("Changes saved");
    } finally {
      await harness.unmount();
    }
  });

  it("leaves GitHub repositories unmarked when a legacy or local workspace is primary and exposes Repositories region", async () => {
    const projectWithLegacyPrimary = {
      ...projectFixture,
      urlKey: "legacy-primary",
      workspaces: [
        {
          id: "ws-legacy",
          companyId: "company-1",
          projectId: "proj-1",
          name: "octocat/Hello-World",
          repoUrl: "https://github.com/octocat/Hello-World",
          isPrimary: true,
          metadata: null,
        },
        {
          id: "ws-gh-1",
          companyId: "company-1",
          projectId: "proj-1",
          name: "paperclipai/paperclip",
          repoUrl: "https://github.com/paperclipai/paperclip",
          isPrimary: false,
          metadata: { githubRepositoryId: "101", githubRepositoryPrivate: false },
        },
        {
          id: "ws-gh-2",
          companyId: "company-1",
          projectId: "proj-1",
          name: "paperclipai/docs",
          repoUrl: "https://github.com/paperclipai/docs",
          isPrimary: false,
          metadata: { githubRepositoryId: "102", githubRepositoryPrivate: false },
        },
      ],
    } as unknown as Project;

    const harness = mountElement(
      <ProjectContextSection project={projectWithLegacyPrimary} includeRepositories />,
    );
    try {
      await harness.mount();

      const repoRegion = document.querySelector('[role="region"][aria-label="Repositories"]');
      expect(repoRegion).not.toBeNull();
      expect(repoRegion?.textContent).toContain("octocat/Hello-World");
      expect(repoRegion?.textContent).toContain("paperclipai/paperclip");

      // Open config popover on the first GitHub repo: it must offer "Make default", not "Default"
      const configFirstBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Configure paperclipai/paperclip"]',
      )!;
      await act(async () => configFirstBtn.click());
      const makeDefaultBtn = [...document.querySelectorAll("button")].find(
        (b) => b.textContent === "Make default",
      );
      expect(makeDefaultBtn).toBeTruthy();

      await act(async () => makeDefaultBtn!.click());
      const saveBtn = [...document.querySelectorAll("button")].find(
        (b) => b.textContent === "Save changes",
      )!;
      expect(saveBtn).toBeTruthy();
      await act(async () => {
        saveBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(projectsApi.setRepositories).toHaveBeenCalledWith(
        "proj-1",
        ["101", "102"],
        undefined,
        "101",
        undefined,
      );
    } finally {
      await harness.unmount();
    }
  });

  it("shows a partial GitHub connection failure warning with retry when some connections fail", async () => {
    vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
      connectionCount: 2,
      failedConnectionCount: 1,
      repositories: [
        {
          id: "101",
          fullName: "paperclipai/paperclip",
          url: "https://github.com/paperclipai/paperclip",
          private: false,
          connections: ["GitHub"],
        },
      ],
    });

    const harness = mountElement(
      <ProjectContextSection project={{ ...projectFixture, workspaces: [] } as Project} includeRepositories />,
    );
    try {
      await harness.mount();
      const alert = await vi.waitFor(() => {
        const el = document.querySelector('[role="alert"]');
        expect(el?.textContent).toContain("Some GitHub connections could not load");
        return el!;
      });
      const retryBtn = [...alert.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
      expect(retryBtn).toBeTruthy();
      const callsBefore = vi.mocked(projectsApi.repositoryOptions).mock.calls.length;
      await act(async () => {
        retryBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(vi.mocked(projectsApi.repositoryOptions).mock.calls.length).toBeGreaterThan(callsBefore);
    } finally {
      await harness.unmount();
    }
  });

  it("forces a live repository refresh when clicking the refresh button in the repository picker", async () => {
    vi.mocked(projectsApi.repositoryOptions)
      .mockResolvedValueOnce({
        connectionCount: 1,
        failedConnectionCount: 0,
        repositories: [
          {
            id: "101",
            fullName: "cryppadotta/existing",
            url: "https://github.com/cryppadotta/existing",
            private: true,
            connections: ["GitHub"],
          },
        ],
      })
      .mockResolvedValueOnce({
        connectionCount: 1,
        failedConnectionCount: 0,
        repositories: [
          {
            id: "101",
            fullName: "cryppadotta/existing",
            url: "https://github.com/cryppadotta/existing",
            private: true,
            connections: ["GitHub"],
          },
          {
            id: "102",
            fullName: "cryppadotta/paperclip-ceo",
            url: "https://github.com/cryppadotta/paperclip-ceo",
            private: true,
            connections: ["GitHub"],
          },
        ],
      });

    const harness = mountElement(
      <ProjectContextSection project={{ ...projectFixture, workspaces: [] } as Project} includeRepositories />,
    );
    try {
      await harness.mount();

      const addContextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add project context"]')!;
      await act(async () => {
        addContextBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        addContextBtn.click();
      });
      const addRepoItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
        el.textContent?.includes("Add repository"),
      ) as HTMLElement;
      await act(async () => {
        addRepoItem.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh repositories"]')!;
      await act(async () => {
        refreshBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(projectsApi.repositoryOptions).toHaveBeenLastCalledWith("company-1", { refresh: true });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("cryppadotta/paperclip-ceo");
      });
    } finally {
      await harness.unmount();
    }
  });

  it("renders navigable artifact links both for server-synthesized hrefs and missing-href fallback", async () => {
    vi.mocked(projectsApi.listContextPage).mockResolvedValue({
      items: [
        {
          id: "ctx-art-1",
          companyId: "company-1",
          projectId: "proj-1",
          kind: "artifact",
          title: "Runbook",
          assetId: null,
          relativePath: null,
          contentType: null,
          byteSize: null,
          contentPath: null,
          issueId: "issue-1",
          issueIdentifier: "CTX-1",
          issueScope: "board",
          artifactSource: "document",
          artifactSourceId: "doc-1",
          mediaKind: "document",
          href: "/issues/CTX-1#document-runbook",
          metadata: { href: "/issues/CTX-1#document-runbook" },
          createdByUserId: "user-1",
          createdByAgentId: null,
          createdAt: new Date("2026-12-26T10:00:00Z"),
          updatedAt: new Date("2026-12-26T10:00:00Z"),
        },
        {
          id: "ctx-art-2",
          companyId: "company-1",
          projectId: "proj-1",
          kind: "artifact",
          title: "Legacy Artifact Without Href",
          assetId: null,
          relativePath: null,
          contentType: null,
          byteSize: null,
          contentPath: null,
          issueId: "issue-2",
          issueIdentifier: "CTX-2",
          issueScope: "board",
          artifactSource: "work_product",
          artifactSourceId: "wp-2",
          mediaKind: "link",
          href: null,
          metadata: null,
          createdByUserId: "user-1",
          createdByAgentId: null,
          createdAt: new Date("2026-12-26T10:01:00Z"),
          updatedAt: new Date("2026-12-26T10:01:00Z"),
        },
      ],
      hasMore: false,
      nextOffset: null,
    });

    const harness = mountElement(<ProjectContextSection project={projectFixture} />);
    try {
      await harness.mount();
      const links = [...document.querySelectorAll<HTMLAnchorElement>("a")];
      expect(links.find((a) => a.textContent === "Runbook")?.getAttribute("href")).toBe(
        "/issues/CTX-1#document-runbook",
      );
      expect(
        links.find((a) => a.textContent === "Legacy Artifact Without Href")?.getAttribute("href"),
      ).toBe("/issues/CTX-2");
    } finally {
      await harness.unmount();
    }
  });

  it("bounds repository suggestion and search work linearly for large company project and repository lists", async () => {
    const projectCount = 80;
    const repoCount = 120;
    let workspaceScans = 0;

    const largeCompanyProjects = Array.from({ length: projectCount }, (_, index) => {
      const workspaces = [
        {
          id: `ws-${index}`,
          companyId: "company-1",
          projectId: `proj-${index}`,
          name: `org/repo-${index}`,
          repoUrl: `https://github.com/org/repo-${index}`,
          isPrimary: true,
          metadata: { githubRepositoryId: String(index + 1), githubRepositoryPrivate: false },
        },
      ];
      return {
        id: `proj-${index}`,
        companyId: "company-1",
        name: `Project ${index}`,
        updatedAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString(),
        get workspaces() {
          workspaceScans += 1;
          return workspaces;
        },
      } as unknown as Project;
    });

    const largeRepos = Array.from({ length: repoCount }, (_, index) => ({
      id: String(index + 1),
      fullName: `org/repo-${index}`,
      url: `https://github.com/org/repo-${index}`,
      private: index % 4 === 0,
      connections: ["GitHub"],
    }));

    vi.mocked(projectsApi.list).mockResolvedValue(largeCompanyProjects);
    vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
      connectionCount: 1,
      failedConnectionCount: 0,
      repositories: largeRepos,
    });

    let matchWorkCount = 0;
    const originalScoreRepo = searchableSelect.scorePreparedProjectRepository;
    const matchSpy = vi
      .spyOn(searchableSelect, "scorePreparedProjectRepository")
      .mockImplementation((prepared, query) => {
        matchWorkCount += 1;
        return originalScoreRepo(prepared, query);
      });

    const harness = mountElement(
      <ProjectContextSection project={{ ...projectFixture, workspaces: [] } as Project} includeRepositories />,
    );
    try {
      await harness.mount();

      // Suggestions render top 3 most-recent repos from company projects with a single memoized pass
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("org/repo-79");
        expect(document.body.textContent).toContain("org/repo-78");
        expect(document.body.textContent).toContain("org/repo-77");
      });
      expect(workspaceScans).toBeLessThanOrEqual(projectCount * 2);
      expect(matchWorkCount).toBe(0);

      // Open "+" -> Add repository and type a search query
      const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add project context"]')!;
      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        addBtn.click();
      });
      const addRepoItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
        el.textContent?.includes("Add repository"),
      ) as HTMLElement;
      await act(async () => {
        addRepoItem.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const searchInput = await vi.waitFor(() => {
        const el = document.querySelector<HTMLInputElement>('input[aria-label="Search all repositories"]');
        expect(el).not.toBeNull();
        return el!;
      });
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          searchInput,
          "repo-119",
        );
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });

      expect(matchWorkCount).toBe(repoCount);
      expect(workspaceScans).toBeLessThanOrEqual(projectCount * 2);
      expect(document.body.textContent).toContain("org/repo-119");
    } finally {
      matchSpy.mockRestore();
      await harness.unmount();
    }
  });

  it("auto-selects the default GitHub connection when adding a private repository in project configuration", async () => {
    vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
      repositories: [
        {
          id: "42",
          fullName: "paperclipai/paperclip-content",
          url: "https://github.com/paperclipai/paperclip-content",
          private: true,
          connections: ["Dotta's Github"],
        },
      ],
      connectionCount: 1,
      failedConnectionCount: 0,
    });
    vi.mocked(projectsApi.gitAuthorization).mockResolvedValue({
      grantId: null,
      authorizedByUserId: null,
      authorizedRepositoryIds: [],
      options: [],
    });
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
      {
        grantId: "grant-default",
        login: "dotta",
        connectionName: "Dotta's Github",
        repositoryIds: ["42"],
      },
    ]);
    vi.mocked(projectsApi.setRepositories).mockResolvedValue({
      ...projectFixture,
      workspaces: [],
    } as Project);

    const harness = mountElement(
      <ProjectContextSection
        project={
          {
            ...projectFixture,
            workspaces: [],
            workspaceProvider: { requiresGitAuthorization: true },
          } as unknown as Project
        }
        includeRepositories
      />,
    );
    try {
      await harness.mount();

      const suggestedBtn = await vi.waitFor(() => {
        const btn = [...document.querySelectorAll("button")].find((el) =>
          el.textContent?.includes("paperclipai/paperclip-content"),
        ) as HTMLButtonElement | undefined;
        expect(btn).toBeDefined();
        return btn!;
      });
      await act(async () => {
        suggestedBtn.click();
      });

      const saveBtn = await vi.waitFor(() => {
        expect(document.body.textContent).toContain("dotta · Dotta's Github");
        const btn = [...document.querySelectorAll("button")].find(
          (el) => el.textContent === "Save changes",
        ) as HTMLButtonElement | undefined;
        expect(btn).toBeDefined();
        expect(btn!.disabled).toBe(false);
        return btn!;
      });
      expect(document.querySelector('select[aria-label="GitHub account for project"]')).toBeNull();

      await act(async () => {
        saveBtn.click();
      });

      expect(projectsApi.setRepositories).toHaveBeenCalledWith(
        "proj-1",
        ["42"],
        "grant-default",
        undefined,
        undefined,
      );
    } finally {
      await harness.unmount();
    }
  });
});
