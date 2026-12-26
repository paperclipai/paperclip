// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskCollection } from "./TaskCollection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT_ID = "project-1";

const mocks = vi.hoisted(() => ({
  openNewIssue: vi.fn(),
  listUserDirectory: vi.fn(),
  listLabels: vi.fn(),
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: mocks.listUserDirectory,
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listLabels: mocks.listLabels,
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
  useTaskArchiveAction: () => () => undefined,
}));
vi.mock("@/components/KanbanBoard", () => ({
  KanbanBoard: ({ issues }: { issues: Issue[] }) => (
    <div data-testid="kanban-board">
      {issues.map((issue) => (
        <span key={issue.id} data-testid="board-card">
          {issue.title}
        </span>
      ))}
    </div>
  ),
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

beforeEach(() => {
  vi.clearAllMocks();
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

  it("toggles between list and board views and persists layout per collectionKey", () => {
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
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

  it("hides agent-created tasks by default when enableAgentCreatedVisibilityFilter is true", () => {
    render(
      <TaskCollection
        companyId={COMPANY_ID}
        projectId={PROJECT_ID}
        collectionKey="project-issues"
        enableAgentCreatedVisibilityFilter
        issues={[
          makeIssue({ id: "human-1", title: "Human created task", createdByUserId: "user-1", createdByAgentId: null }),
          makeIssue({ id: "agent-1", title: "Agent created task", createdByUserId: null, createdByAgentId: "agent-1" }),
        ]}
        onUpdateIssue={vi.fn()}
      />,
    );

    expect(container.textContent).toContain("Human created task");
    expect(container.textContent).not.toContain("Agent created task");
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
});
