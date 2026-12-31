// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetOverview, Project } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { ProjectDetail } from "./ProjectDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT_ID = "project-1";

const api = vi.hoisted(() => ({
  getProject: vi.fn(),
  listProjects: vi.fn(),
  listAllIssues: vi.fn(),
  listIssues: vi.fn(),
  listExecutionWorkspaces: vi.fn(),
  listExecutionWorkspaceSummaries: vi.fn(),
  listAgents: vi.fn(),
  liveRuns: vi.fn(),
  experimentalSettings: vi.fn(),
  budgetsOverview: vi.fn(),
  upsertPolicy: vi.fn(),
}));

const route = vi.hoisted(() => ({
  params: { companyPrefix: "ACME", projectId: "platform-core", tab: "budget" } as Record<string, string | undefined>,
  pathname: "/ACME/projects/platform-core/budget",
  search: "",
  navigate: vi.fn(),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    get: api.getProject,
    list: api.listProjects,
    update: vi.fn(),
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listAll: api.listAllIssues,
    list: api.listIssues,
  },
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
vi.mock("@/api/budgets", () => ({ budgetsApi: { overview: api.budgetsOverview, upsertPolicy: api.upsertPolicy } }));
vi.mock("@/api/assets", () => ({ assetsApi: { uploadImage: vi.fn() } }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" }],
    selectedCompanyId: COMPANY_ID,
    setSelectedCompanyId: vi.fn(),
  }),
}));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ closePanel: vi.fn() }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ loaded: true, enabled: true }),
}));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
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
vi.mock("@/components/ProjectProperties", () => ({
  ProjectProperties: ({ project }: { project: Project }) => <div data-project-config>{project.name}</div>,
}));
vi.mock("@/components/ProjectWorkspacesContent", () => ({
  ProjectWorkspacesContent: () => <div data-project-workspaces />,
}));
vi.mock("@/components/CanonicalTasksView", () => ({
  CanonicalTasksView: () => <div data-issues-list />,
  prefetchCanonicalProjectTasks: vi.fn(),
}));
vi.mock("@/components/TaskCollection", () => ({
  TaskCollection: () => <div data-issues-list />,
}));
vi.mock("@/components/BudgetPolicyCard", () => ({
  BudgetPolicyCard: ({ summary }: { summary: { scopeId: string; amount: number } }) => (
    <div data-budget-card data-scope-id={summary.scopeId} data-amount={summary.amount} />
  ),
}));
vi.mock("@/components/PageSkeleton", () => ({
  PageSkeleton: ({ variant }: { variant?: string }) => <div data-page-skeleton={variant ?? "default"} />,
}));
vi.mock("@/lib/router", () => ({
  useParams: () => route.params,
  useNavigate: () => route.navigate,
  useLocation: () => ({ pathname: route.pathname, search: route.search, hash: "" }),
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
    color: "#3b82f6",
    icon: null,
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/tmp/platform-core",
      effectiveLocalFolder: "/tmp/platform-core",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeBudgetOverview(): BudgetOverview {
  const now = new Date("2026-04-01T00:00:00.000Z");
  return {
    companyId: COMPANY_ID,
    policies: [
      {
        policyId: "policy-1",
        companyId: COMPANY_ID,
        scopeType: "project",
        scopeId: PROJECT_ID,
        scopeName: "Platform Core",
        metric: "billed_cents",
        windowKind: "lifetime",
        amount: 5000,
        unpricedEventCount: 0,
        pendingRunCount: 0,
        unpricedUsagePolicy: "block",
        observedAmount: 1200,
        remainingAmount: 3800,
        utilizationPercent: 24,
        warnPercent: 80,
        hardStopEnabled: true,
        notifyEnabled: true,
        isActive: true,
        status: "ok",
        paused: false,
        pauseReason: null,
        windowStart: now,
        windowEnd: now,
      },
    ],
    activeIncidents: [],
    pausedAgentCount: 0,
    pausedProjectCount: 0,
    pendingApprovalCount: 0,
  };
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("ProjectDetail project-scoped budget overview", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    route.params = { companyPrefix: "ACME", projectId: "platform-core", tab: "budget" };
    route.pathname = "/ACME/projects/platform-core/budget";
    route.search = "";
    api.getProject.mockResolvedValue(makeProject());
    api.listProjects.mockResolvedValue([makeProject()]);
    api.listAllIssues.mockResolvedValue([]);
    api.listIssues.mockResolvedValue([]);
    api.listExecutionWorkspaces.mockResolvedValue([]);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([]);
    api.listAgents.mockResolvedValue([]);
    api.liveRuns.mockResolvedValue([]);
    api.experimentalSettings.mockResolvedValue({ enableIsolatedWorkspaces: false });
    api.budgetsOverview.mockResolvedValue(makeBudgetOverview());
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    queryClient.clear();
    container.remove();
  });

  it("scopes budgetsApi.overview to the project, passes AbortSignal, supports prefix invalidation, and suppresses focus/background refetch", async () => {
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(api.budgetsOverview).toHaveBeenCalledTimes(1);
    expect(api.budgetsOverview).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        scopeType: "project",
        scopeId: PROJECT_ID,
        signal: expect.any(AbortSignal),
      }),
    );

    const expectedKey = [...queryKeys.budgets.overview(COMPANY_ID), "project", PROJECT_ID];
    const query = queryClient.getQueryCache().find({ queryKey: expectedKey, exact: true });
    expect(query).toBeDefined();
    expect(query?.observers).toHaveLength(1);
    const observerOptions = query?.observers[0]?.options;
    expect(observerOptions?.staleTime).toBe(30_000);
    expect(observerOptions?.refetchInterval).toBe(30_000);
    expect(observerOptions?.refetchIntervalInBackground).toBe(false);
    expect(observerOptions?.refetchOnWindowFocus).toBe(false);

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flush();
    expect(api.budgetsOverview).toHaveBeenCalledTimes(1);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.budgets.overview(COMPANY_ID) });
    });
    await flush();
    expect(api.budgetsOverview).toHaveBeenCalledTimes(2);
  });

  it("does not fetch budget overview while on a non-budget tab", async () => {
    route.params = { companyPrefix: "ACME", projectId: "platform-core", tab: "configuration" };
    route.pathname = "/ACME/projects/platform-core/configuration";

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.querySelector("[data-project-config]")).not.toBeNull();
    expect(api.budgetsOverview).not.toHaveBeenCalled();
  });
});
