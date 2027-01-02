// @vitest-environment jsdom

import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, Project } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { ProjectDetail } from "./ProjectDetail";
import { ProjectRepositoryInput, PROJECT_REPOSITORY_OPTIONS_STALE_TIME_MS } from "@/components/ProjectRepositoryInput";
import { TooltipProvider } from "@/components/ui/tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

const api = vi.hoisted(() => ({
  getProject: vi.fn(),
  listProjects: vi.fn(),
  repositoryOptions: vi.fn(),
  listAllIssues: vi.fn(),
  listIssues: vi.fn(),
  listCompactIssues: vi.fn(),
  listLabels: vi.fn(),
  listExecutionWorkspaces: vi.fn(),
  listExecutionWorkspaceSummaries: vi.fn(),
  listAgents: vi.fn(),
  liveRuns: vi.fn(),
  experimentalSettings: vi.fn(),
  budgetsOverview: vi.fn(),
}));

const route = vi.hoisted(() => ({
  params: { companyPrefix: "ACME", projectId: "platform-core", filter: "all" } as Record<string, string | undefined>,
  pathname: "/ACME/projects/platform-core/issues/all",
  search: "",
  navigate: vi.fn(),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    get: api.getProject,
    list: api.listProjects,
    update: vi.fn(),
    repositoryOptions: api.repositoryOptions,
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listAll: api.listAllIssues,
    list: api.listIssues,
    listCompact: api.listCompactIssues,
    listLabels: api.listLabels,
  },
}));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: vi.fn().mockResolvedValue({ users: [] }),
  },
}));
vi.mock("@/hooks/useTaskCancellation", () => ({
  TaskCancellationDismissedError: class extends Error {},
  useTaskCancellation: () => vi.fn(),
}));
vi.mock("@/api/execution-workspaces", () => ({
  executionWorkspacesApi: {
    list: api.listExecutionWorkspaces,
    listSummaries: api.listExecutionWorkspaceSummaries,
  },
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.listAgents } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: api.liveRuns } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.experimentalSettings } }));
vi.mock("@/api/budgets", () => ({ budgetsApi: { overview: api.budgetsOverview, upsertPolicy: vi.fn() } }));
vi.mock("@/api/assets", () => ({ assetsApi: { uploadImage: vi.fn() } }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" }],
    selectedCompanyId: COMPANY_ID,
    setSelectedCompanyId: vi.fn(),
  }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ closePanel: vi.fn() }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ loaded: true, enabled: true }),
}));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: false }),
}));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({
  useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }),
}));
vi.mock("@/hooks/useSharedPolling", () => ({
  useSharedPollingQuery: () => ({ enabled: false, refetchInterval: false }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("@/hooks/useResourceMemberships", () => ({
  isStarred: () => false,
  resourceMembershipState: () => "joined",
  useResourceMemberships: () => ({ data: [] }),
  useResourceMembershipMutation: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock("@/hooks/useUpdateIssueMutation", () => ({
  useUpdateIssueMutation: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: () => null,
  PluginSlotOutlet: () => null,
  usePluginSlots: () => ({ slots: [], isLoading: false }),
}));
vi.mock("@/plugins/launchers", () => ({ PluginLauncherOutlet: () => null }));
vi.mock("@/components/ProjectWorkspacesContent", () => ({
  ProjectWorkspacesContent: () => <div data-project-workspaces />,
}));
vi.mock("@/components/PageSkeleton", () => ({
  PageSkeleton: ({ variant }: { variant?: string }) => <div data-page-skeleton={variant ?? "default"} />,
}));
vi.mock("@/components/IssueRow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/IssueRow")>()),
  IssueRow: ({ issue }: { issue: Issue }) => <span data-task-row>{issue.title}</span>,
}));
vi.mock("@/components/KanbanBoard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/KanbanBoard")>()),
  KanbanBoard: ({ issues }: { issues: Issue[] }) => (
    <div data-board>
      {issues.map((issue) => (
        <span key={issue.id} data-board-card>{issue.title}</span>
      ))}
    </div>
  ),
}));
vi.mock("@/lib/router", () => ({
  useParams: () => route.params,
  useNavigate: () => route.navigate,
  useLocation: () => ({ pathname: route.pathname, search: route.search, hash: "" }),
  useSearchParams: () => {
    const [, forceUpdate] = React.useState(0);
    const params = new URLSearchParams(route.search);
    const setParams = (
      next: URLSearchParams | ((current: URLSearchParams) => URLSearchParams),
    ) => {
      const resolved = typeof next === "function" ? next(new URLSearchParams(route.search)) : next;
      const serialized = resolved.toString();
      route.search = serialized ? `?${serialized}` : "";
      forceUpdate((n) => n + 1);
    };
    return [params, setParams] as const;
  },
  Navigate: ({ to }: { to: string }) => <div data-navigate={to} />,
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

function makeProject(): Project {
  const now = new Date("2026-04-01T00:00:00.000Z");
  return {
    id: PROJECT_ID,
    companyId: COMPANY_ID,
    urlKey: "platform-core",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Platform Core",
    description: null,
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: null,
    icon: null,
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: { workspaceId: null, repoUrl: null, repoRef: null, defaultRef: null, repoName: null, localFolder: null, managedFolder: "", effectiveLocalFolder: "", origin: "managed_checkout" },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeIssue(index: number, overrides: Partial<Issue> = {}): Issue {
  const now = new Date("2026-04-01T00:00:00.000Z");
  return {
    id: `issue-${index}`,
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: `Task ${index}`,
    description: null,
    status: index % 2 === 0 ? "todo" : "in_progress",
    displayStatus: index % 2 === 0 ? "todo" : "in_progress",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    issueNumber: index + 1,
    identifier: `ACME-${index + 1}`,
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

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  route.params = { companyPrefix: "ACME", projectId: "platform-core", filter: "all" };
  route.pathname = "/ACME/projects/platform-core/issues/all";
  route.search = "";
  const project = makeProject();
  api.getProject.mockResolvedValue(project);
  api.listProjects.mockResolvedValue([project]);
  api.repositoryOptions.mockResolvedValue({ repositories: [], connectionCount: 1, failedConnectionCount: 0 });
  api.listAllIssues.mockResolvedValue([makeIssue(0), makeIssue(1), makeIssue(2)]);
  api.listIssues.mockResolvedValue([]);
  api.listCompactIssues.mockResolvedValue([makeIssue(0), makeIssue(1), makeIssue(2)]);
  api.listLabels.mockResolvedValue([]);
  api.listExecutionWorkspaces.mockResolvedValue([]);
  api.listExecutionWorkspaceSummaries.mockResolvedValue([]);
  api.listAgents.mockResolvedValue([]);
  api.liveRuns.mockResolvedValue([]);
  api.experimentalSettings.mockResolvedValue({ enableIsolatedWorkspaces: false, enableExternalObjects: false });
  api.budgetsOverview.mockResolvedValue({ policies: [] });

  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
  client.setQueryData(queryKeys.access.companyUserDirectory(COMPANY_ID), { users: [] });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: false, enableExternalObjects: false });

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  client.clear();
});

describe("ProjectDetail board and repository query performance", () => {
  it("fires zero displayStatus board queries when toggling List <-> Board for projects under 500 tasks", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ProjectDetail />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const displayStatusCalls = () =>
      api.listCompactIssues.mock.calls.filter(
        ([, filters]) => typeof (filters as { displayStatus?: string } | undefined)?.displayStatus === "string",
      );

    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(displayStatusCalls()).toHaveLength(0);

    const boardButton = container.querySelector<HTMLButtonElement>('button[aria-label="Board view"]');
    const listButton = container.querySelector<HTMLButtonElement>('button[aria-label="List view"]');
    expect(boardButton).not.toBeNull();
    expect(listButton).not.toBeNull();

    // Toggle List -> Board
    await act(async () => {
      boardButton!.click();
    });
    await flush();

    expect(container.querySelector("[data-board]")).not.toBeNull();
    expect([...container.querySelectorAll("[data-board-card]")].map((el) => el.textContent)).toEqual([
      "Task 0",
      "Task 1",
      "Task 2",
    ]);
    expect(displayStatusCalls()).toHaveLength(0);

    // Toggle Board -> List -> Board
    await act(async () => {
      listButton!.click();
    });
    await flush();
    await act(async () => {
      boardButton!.click();
    });
    await flush();

    expect(displayStatusCalls()).toHaveLength(0);
  });

  it("fires zero displayStatus queries on cold load when Board view is pre-selected in localStorage", async () => {
    localStorage.setItem(
      `paperclip:project-issues-view:${COMPANY_ID}`,
      JSON.stringify({ viewMode: "board" }),
    );
    let resolveIssues!: (issues: Issue[]) => void;
    api.listCompactIssues.mockImplementationOnce(
      () => new Promise<Issue[]>((resolve) => {
        resolveIssues = resolve;
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ProjectDetail />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // While listCompact is still pending, no displayStatus burst should fire.
    const displayStatusCalls = () =>
      api.listCompactIssues.mock.calls.filter(
        ([, filters]) => typeof (filters as { displayStatus?: string } | undefined)?.displayStatus === "string",
      );
    expect(displayStatusCalls()).toHaveLength(0);

    await act(async () => {
      resolveIssues([makeIssue(0), makeIssue(1)]);
    });
    await flush();

    expect(displayStatusCalls()).toHaveLength(0);
    expect(container.querySelectorAll("[data-board-card]")).toHaveLength(2);
  });

  it("renders 500 loaded tasks on the unified board without firing per-column displayStatus queries", async () => {
    const fiveHundredIssues = Array.from({ length: 500 }, (_, i) => makeIssue(i));
    api.listCompactIssues.mockResolvedValueOnce(fiveHundredIssues);
    localStorage.setItem(
      `paperclip:project-issues-view:${COMPANY_ID}`,
      JSON.stringify({ viewMode: "board" }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ProjectDetail />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const displayStatusCalls = api.listCompactIssues.mock.calls.filter(
      ([, filters]) => typeof (filters as { displayStatus?: string } | undefined)?.displayStatus === "string",
    );
    expect(displayStatusCalls).toHaveLength(0);
    expect(container.querySelectorAll("[data-board-card]")).toHaveLength(500);
  });

  it("keeps server search enabled when the user enters a search query in ProjectDetail", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ProjectDetail />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]');
    expect(searchInput).not.toBeNull();

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(searchInput, "ACME1");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await flush();

    const searchCalls = api.listCompactIssues.mock.calls.filter(
      ([, filters]) => (filters as { q?: string } | undefined)?.q?.toLowerCase() === "acme1",
    );
    expect(searchCalls.length).toBeGreaterThan(0);

    // Switching to Board view while searching must NOT fire 8 displayStatus requests.
    api.listCompactIssues.mockClear();
    const boardButton = container.querySelector<HTMLButtonElement>('button[aria-label="Board view"]');
    expect(boardButton).not.toBeNull();
    await act(async () => {
      boardButton!.click();
    });
    await flush();

    const displayStatusCalls = api.listCompactIssues.mock.calls.filter(
      ([, filters]) => typeof (filters as { displayStatus?: string } | undefined)?.displayStatus === "string",
    );
    expect(displayStatusCalls).toHaveLength(0);
  });

  it("does not request project-repositories when viewing the Budget tab", async () => {
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/budget";

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ProjectDetail />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(api.budgetsOverview).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        scopeType: "project",
        scopeId: PROJECT_ID,
        signal: expect.any(AbortSignal),
      }),
    );
    expect(api.repositoryOptions).not.toHaveBeenCalled();
  });

  it("caches project-repositories options for 5 minutes without refetching on window focus", async () => {
    expect(PROJECT_REPOSITORY_OPTIONS_STALE_TIME_MS).toBe(5 * 60_000);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectRepositoryInput
            companyId={COMPANY_ID}
            selected={[]}
            onChange={vi.fn()}
            onConnect={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(api.repositoryOptions).toHaveBeenCalledTimes(1);

    // Simulate window focus event; refetchOnWindowFocus must be disabled.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();

    expect(api.repositoryOptions).toHaveBeenCalledTimes(1);
  });
});
