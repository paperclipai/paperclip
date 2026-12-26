// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import {
  saveTaskCollectionPreferences,
  taskCollectionPreferencesStorageKey,
} from "@/lib/task-collection-preferences";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskCollection } from "./TaskCollection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT_ID = "project-1";

const mocks = vi.hoisted(() => ({
  openNewIssue: vi.fn(),
  listUserDirectory: vi.fn(),
  listLabels: vi.fn(),
  listCompact: vi.fn(),
  getArchiveAction: vi.fn(() => undefined as { archived: boolean; onClick: () => void } | undefined),
  lastKanbanProps: null as null | { issues: Issue[]; liveIssueIds?: ReadonlySet<string> },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: mocks.listUserDirectory,
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listLabels: mocks.listLabels,
    listCompact: mocks.listCompact,
  },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
    companies: [{ id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" }],
  }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: mocks.openNewIssue }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ loaded: true, enabled: true, userId: "user-1" }),
}));
vi.mock("@/hooks/useIssueRowDetails", () => ({
  useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue, error: null, retry: vi.fn() }),
}));
vi.mock("@/hooks/useTaskArchiveAction", () => ({
  useTaskArchiveAction: () => mocks.getArchiveAction,
}));
vi.mock("@/components/KanbanBoard", () => ({
  KanbanBoard: ({
    issues,
    liveIssueIds,
  }: {
    issues: Issue[];
    liveIssueIds?: ReadonlySet<string>;
  }) => {
    mocks.lastKanbanProps = { issues, liveIssueIds };
    return (
      <div data-testid="kanban-board" data-live-count={liveIssueIds?.size ?? 0}>
        {issues.map((issue) => (
          <span key={issue.id} data-testid="board-card">
            {issue.title}
          </span>
        ))}
      </div>
    );
  },
}));

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  const now = new Date("2026-04-01T00:00:00.000Z");
  return {
    id: "issue-1",
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Unify project task list",
    description: null,
    status: "in_progress",
    displayStatus: "in_progress",
    priority: "medium",
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    issueNumber: 1,
    identifier: "PAP-1",
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Issue;
}

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

function render(node: ReactNode) {
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TooltipProvider>{node}</TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lastKanbanProps = null;
  localStorage.clear();
  const directoryUsers = [
    {
      principalId: "user-1",
      status: "active",
      user: { id: "user-1", name: "Dotta", email: "dotta@example.com", image: null },
    },
  ];
  mocks.listUserDirectory.mockResolvedValue({ users: directoryUsers });
  mocks.listLabels.mockResolvedValue([]);
  mocks.listCompact.mockResolvedValue([]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.access.companyUserDirectory(COMPANY_ID), { users: directoryUsers });
  client.setQueryData(queryKeys.issues.labels(COMPANY_ID), []);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  client.clear();
});

describe("TaskCollection", () => {
  it("renders the canonical task toolbar and TaskList without a global view switcher", () => {
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        issues={[makeIssue(), makeIssue({ id: "issue-2", identifier: "PAP-2", title: "Ship Storybook coverage" })]}
        agents={[{ id: "agent-1", name: "Engineer" }]}
        projects={[{ id: PROJECT_ID, name: "Paperclip" }]}
        onUpdateIssue={vi.fn()}
      />,
    );

    const toolbar = container.querySelector('[data-canonical-toolbar="tasks"]');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.querySelector(".design-view-trigger")).toBeNull();
    expect(container.textContent).toContain("Unify project task list");
    expect(container.textContent).toContain("Ship Storybook coverage");
    expect(container.textContent).toContain("PAP-1");
  });

  it("toggles between list and board views, forwards liveIssueIds, and persists layout per collectionKey", () => {
    const liveIds = new Set(["issue-1"]);
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        liveIssueIds={liveIds}
        issues={[makeIssue()]}
        agents={[{ id: "agent-1", name: "Engineer" }]}
        onUpdateIssue={vi.fn()}
      />,
    );

    const boardButton = container.querySelector('button[aria-label="Board view"]') as HTMLButtonElement;
    expect(boardButton).not.toBeNull();
    act(() => {
      boardButton.click();
    });

    expect(container.querySelector('[data-testid="kanban-board"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="board-card"]')?.textContent).toBe("Unify project task list");
    expect(mocks.lastKanbanProps?.liveIssueIds).toBe(liveIds);

    const listButton = container.querySelector('button[aria-label="List view"]') as HTMLButtonElement;
    act(() => {
      listButton.click();
    });
    expect(container.querySelector('[data-testid="kanban-board"]')).toBeNull();
  });

  it("defaults New Task creation to projectId and createIssueDefaults", () => {
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="execution-workspace-issues"
        createIssueDefaults={{ executionWorkspaceId: "ws-1", executionWorkspaceMode: "reuse_existing" }}
        issues={[makeIssue()]}
        onUpdateIssue={vi.fn()}
      />,
    );

    const newTaskButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("New Task"),
    );
    expect(newTaskButton).toBeDefined();
    act(() => {
      newTaskButton!.click();
    });

    expect(mocks.openNewIssue).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      executionWorkspaceId: "ws-1",
      executionWorkspaceMode: "reuse_existing",
    });
  });

  it("hides agent-created tasks by default and honors persisted showAgentCreatedTasks preference", async () => {
    const issues = [
      makeIssue({ id: "human-1", title: "Human created task", createdByUserId: "user-1", createdByAgentId: null }),
      makeIssue({ id: "agent-1", title: "Agent created task", createdByUserId: null, createdByAgentId: "agent-1" }),
    ];
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        viewStateKey="paperclip:project-issues-view"
        enableAgentCreatedVisibilityFilter
        issues={issues}
        onUpdateIssue={vi.fn()}
      />,
    );
    await flush();

    expect(container.textContent).toContain("Human created task");
    expect(container.textContent).not.toContain("Agent created task");

    saveTaskCollectionPreferences(
      { companyId: COMPANY_ID, collectionKey: "paperclip:project-issues-view" },
      { viewState: { showAgentCreatedTasks: true }, columns: [] },
    );
    await flush();

    expect(container.textContent).toContain("Human created task");
    expect(container.textContent).toContain("Agent created task");
  });

  it("executes server-backed search via issuesApi.listCompact when searchWithinLoadedIssues is false", async () => {
    mocks.listCompact.mockResolvedValueOnce([
      makeIssue({ id: "server-hit", identifier: "PAP-99", title: "Matched via comment text" }),
    ]);

    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        searchFilters={{ projectId: PROJECT_ID }}
        searchWithinLoadedIssues={false}
        issues={[makeIssue()]}
        onUpdateIssue={vi.fn()}
      />,
    );

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]');
    expect(searchInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(searchInput, "CommentMatch");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });
    await flush();

    expect(mocks.listCompact).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ projectId: PROJECT_ID, q: "commentmatch", limit: 500 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.textContent).toContain("Matched via comment text");
  });

  it("surfaces server-search errors with retry instead of showing unrelated loaded tasks", async () => {
    mocks.listCompact
      .mockRejectedValueOnce(new Error("Search service unavailable"))
      .mockResolvedValueOnce([
        makeIssue({ id: "recovered-hit", identifier: "PAP-100", title: "Recovered search match" }),
      ]);

    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        searchFilters={{ projectId: PROJECT_ID }}
        searchWithinLoadedIssues={false}
        issues={[makeIssue({ title: "Unrelated loaded task" })]}
        onUpdateIssue={vi.fn()}
      />,
    );

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(searchInput, "Outage");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Search service unavailable");
    expect(container.textContent).not.toContain("Unrelated loaded task");

    const retryButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry");
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton!.click();
    });
    await flush();

    expect(container.textContent).toContain("Recovered search match");
  });

  it("renders error state with retry action", () => {
    const onRetry = vi.fn();
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        collectionKey="routine-recent-runs"
        issues={[]}
        error={new Error("Failed to load tasks")}
        onRetry={onRetry}
        onUpdateIssue={vi.fn()}
      />,
    );

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Failed to load tasks");
    const retryButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry");
    expect(retryButton).toBeDefined();
    act(() => {
      retryButton!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("handles a 250-task collection across list, board, and agent-created visibility within bounded query work", async () => {
    let listCompactCalls = 0;
    mocks.listCompact.mockImplementation(async (_companyId: string, filters: { parentIds?: string[] }) => {
      listCompactCalls += 1;
      if (filters.parentIds?.includes("parent-0")) {
        return [
          makeIssue({
            id: "hidden-agent-child",
            parentId: "parent-0",
            identifier: "PAP-900",
            title: "Agent child fetched via bounded hierarchy",
            createdByUserId: null,
            createdByAgentId: "agent-1",
          }),
        ];
      }
      return [];
    });

    const largeIssues: Issue[] = Array.from({ length: 250 }, (_, index) => {
      const isAgentCreated = index >= 150;
      return makeIssue({
        id: isAgentCreated ? `agent-task-${index}` : `parent-${index}`,
        identifier: `PAP-${index + 1}`,
        issueNumber: index + 1,
        title: isAgentCreated ? `Agent task ${index}` : `Board task ${index}`,
        status: index % 2 === 0 ? "todo" : "in_progress",
        displayStatus: index % 2 === 0 ? "todo" : "in_progress",
        createdByUserId: isAgentCreated ? null : "user-1",
        createdByAgentId: isAgentCreated ? "agent-1" : null,
      });
    });

    const liveIds = new Set(["parent-0", "parent-1"]);
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        viewStateKey="paperclip:project-issues-view"
        enableAgentCreatedVisibilityFilter
        liveIssueIds={liveIds}
        issues={largeIssues}
        agents={[{ id: "agent-1", name: "Engineer" }]}
        projects={[{ id: PROJECT_ID, name: "Paperclip" }]}
        onUpdateIssue={vi.fn()}
      />,
    );
    await flush();

    // Bounded hierarchy child read should include the excluded agent child under parent-0.
    expect(container.textContent).toContain("Agent child fetched via bounded hierarchy");
    // Deterministic work bound: no N+1 listCompact fan-out and cached directory is not refetched.
    expect(listCompactCalls).toBeLessThanOrEqual(4);
    expect(mocks.listUserDirectory).toHaveBeenCalledTimes(0);

    // Collapse all must collapse parents whose children came from hierarchy.issues.
    const collapseAllButton = container.querySelector<HTMLButtonElement>('button[aria-label="Collapse all tasks"]');
    expect(collapseAllButton).not.toBeNull();
    await act(async () => {
      collapseAllButton!.click();
    });
    await flush();
    expect(container.textContent).not.toContain("Agent child fetched via bounded hierarchy");
    expect(listCompactCalls).toBeLessThanOrEqual(6);

    // Switch to board view: renders the 150 board-visible tasks and forwards liveIssueIds.
    const boardButton = container.querySelector<HTMLButtonElement>('button[aria-label="Board view"]');
    expect(boardButton).not.toBeNull();
    await act(async () => {
      boardButton!.click();
    });
    await flush();

    expect(container.querySelectorAll('[data-testid="board-card"]')).toHaveLength(150);
    expect(mocks.lastKanbanProps?.liveIssueIds).toBe(liveIds);

    // Enabling showAgentCreatedTasks reveals all 250 tasks on the board without extra listCompact calls.
    const callsBeforeToggle = listCompactCalls;
    saveTaskCollectionPreferences(
      { companyId: COMPANY_ID, collectionKey: "paperclip:project-issues-view" },
      { viewState: { showAgentCreatedTasks: true }, columns: [] },
    );
    await flush();

    expect(container.querySelectorAll('[data-testid="board-card"]')).toHaveLength(250);
    expect(listCompactCalls).toBe(callsBeforeToggle);
    expect(
      localStorage.getItem(
        taskCollectionPreferencesStorageKey({
          companyId: COMPANY_ID,
          collectionKey: "paperclip:project-issues-view",
        }),
      ),
    ).toContain('"showAgentCreatedTasks":true');
  });

  it("renders mobile title timestamp metadata on every TaskList row to match the mobile Tasks page", () => {
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        issues={[
          makeIssue({ id: "issue-1", identifier: "PAP-1", title: "First project task" }),
          makeIssue({ id: "issue-2", identifier: "PAP-2", title: "Second project task" }),
        ]}
        agents={[{ id: "agent-1", name: "Engineer" }]}
        projects={[{ id: PROJECT_ID, name: "Paperclip" }]}
        onUpdateIssue={vi.fn()}
      />,
    );

    const rows = container.querySelectorAll('[data-slot="task-row"]');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const mobileMeta = row.querySelector('[data-slot="task-row-mobile-meta"]');
      expect(mobileMeta).not.toBeNull();
      expect(mobileMeta?.textContent?.trim().length).toBeGreaterThan(0);
      expect(mobileMeta?.className).toContain("sm:hidden");
    }
  });

  it("keeps the status glyph and archive action in the DOM when desktop saved columns hide the task column", () => {
    mocks.getArchiveAction.mockReturnValueOnce({ archived: false, onClick: vi.fn() });
    saveTaskCollectionPreferences(
      { companyId: COMPANY_ID, collectionKey: "project-issues:user-1" },
      { viewState: {}, columns: ["assignee", "lastUpdated"] },
    );

    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        viewStateKey="paperclip:project-issues-view"
        issues={[makeIssue({ id: "issue-1", identifier: "PAP-1", title: "Hidden task column row" })]}
        agents={[{ id: "agent-1", name: "Engineer" }]}
        projects={[{ id: PROJECT_ID, name: "Paperclip" }]}
        onUpdateIssue={vi.fn()}
      />,
    );

    const row = container.querySelector('[data-slot="task-row"]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute("data-status-hidden")).toBe("true");
    expect(row?.getAttribute("data-title-hidden")).toBe("true");
    expect(row?.querySelector('[data-slot="task-row-status-slot"] [data-slot="task-row-status"]')).not.toBeNull();
    expect(row?.querySelector('[data-slot="task-row-mobile-meta"]')).not.toBeNull();
    expect(row?.querySelector('[data-slot="task-row-archive"] [data-task-archive]')).not.toBeNull();
  });
});
