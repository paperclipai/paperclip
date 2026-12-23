// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionWorkspace, Project, ProjectWorkspace } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { ProjectDetail } from "./ProjectDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

const api = vi.hoisted(() => ({
  getProject: vi.fn(),
  listProjects: vi.fn(),
  listAllIssues: vi.fn(),
  listIssues: vi.fn(),
  listExecutionWorkspaces: vi.fn(),
  listExecutionWorkspaceSummaries: vi.fn(),
  listExecutionWorkspacesByIds: vi.fn(),
  listAgents: vi.fn(),
  liveRuns: vi.fn(),
  experimentalSettings: vi.fn(),
  budgetsOverview: vi.fn(),
}));

const route = vi.hoisted(() => ({
  params: { companyPrefix: "ACME", projectId: "platform-core" } as Record<string, string | undefined>,
  pathname: "/ACME/projects/platform-core/workspaces",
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
    listByIds: api.listExecutionWorkspacesByIds,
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
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ closePanel: vi.fn() }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ loaded: true, enabled: true }),
}));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({
  useShowAgentCreatedTasks: () => true,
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
vi.mock("@/components/SummarySlotCard", () => ({ SummarySlotCard: () => null }));
vi.mock("@/components/ProjectProperties", () => ({
  ProjectProperties: ({ project }: { project: Project }) => <div data-project-config>{project.name}</div>,
}));
vi.mock("@/components/ProjectWorkspacesContent", () => ({
  ProjectWorkspacesContent: ({ summaries }: { summaries: Array<{ key: string }> }) => (
    <div data-project-workspaces>{summaries.map((s) => s.key).join(",")}</div>
  ),
}));
vi.mock("@/components/IssuesList", () => ({
  IssuesList: () => <div data-issues-list />,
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

function makeWorkspace(overrides: Partial<ProjectWorkspace> = {}): ProjectWorkspace {
  return {
    id: "workspace-primary",
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    name: "platform-core",
    sourceType: "git_repo",
    cwd: null,
    repoUrl: "https://github.com/example/platform-core",
    repoRef: "main",
    defaultRef: "main",
    visibility: "default",
    setupCommand: null,
    cleanupCommand: null,
    remoteProvider: null,
    remoteWorkspaceRef: null,
    sharedWorkspaceKey: null,
    metadata: null,
    runtimeConfig: null,
    isPrimary: true,
    runtimeServices: [],
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    ...overrides,
  };
}

function makeProjectWithoutWorkspaces(): Project {
  const project = makeProject();
  return {
    ...project,
    codebase: { ...project.codebase, workspaceId: null, repoUrl: null },
    workspaces: [],
    primaryWorkspace: null,
  };
}

function makeProject(): Project {
  const primaryWorkspace = makeWorkspace();
  return {
    id: PROJECT_ID,
    companyId: COMPANY_ID,
    urlKey: "platform-core",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Platform Core",
    description: "Core infrastructure",
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: "#6366f1",
    icon: "folder",
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: primaryWorkspace.id,
      repoUrl: primaryWorkspace.repoUrl,
      repoRef: "main",
      defaultRef: "main",
      repoName: "platform-core",
      localFolder: null,
      managedFolder: "/tmp/platform-core",
      effectiveLocalFolder: "/tmp/platform-core",
      origin: "managed_checkout",
    },
    workspaces: [primaryWorkspace],
    primaryWorkspace,
    managedByPlugin: null,
    archivedAt: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
  };
}

function makeExecutionWorkspace(id: string): ExecutionWorkspace {
  return {
    id,
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    projectWorkspaceId: "workspace-primary",
    mode: "isolated_workspace",
    strategyType: "git_worktree",
    name: `worktree-${id}`,
    status: "active",
    deliveryState: "unknown",
    cwd: `/tmp/${id}`,
    repoUrl: null,
    baseRef: null,
    branchName: `feat/${id}`,
    providerType: "local_fs",
    providerRef: null,
    sourceIssueId: null,
    derivedFromExecutionWorkspaceId: null,
    lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
    openedAt: new Date("2026-04-01T00:00:00.000Z"),
    closedAt: null,
    cleanupEligibleAt: null,
    cleanupReason: null,
    config: null,
    metadata: null,
    runtimeServices: [],
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-02T00:00:00.000Z"),
  };
}

function makeExecutionWorkspaceSummary(id: string) {
  const { mode, status, projectWorkspaceId, name, cwd, branchName, lastUsedAt } = makeExecutionWorkspace(id);
  return { id, mode, status, projectWorkspaceId, name, cwd, branchName, lastUsedAt };
}

describe("ProjectDetail Workspaces tab cache reuse and AbortSignal forwarding", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/workspaces";
    route.search = "";

    const never = () => new Promise<never>(() => {});
    const project = makeProject();
    api.getProject.mockResolvedValue(project);
    api.listProjects.mockImplementation(never);
    api.listAllIssues.mockResolvedValue([]);
    api.listIssues.mockResolvedValue([]);
    api.listExecutionWorkspaces.mockResolvedValue([]);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([
      makeExecutionWorkspaceSummary("exec-ws-1"),
      makeExecutionWorkspaceSummary("exec-ws-recovered"),
    ]);
    api.listExecutionWorkspacesByIds.mockResolvedValue([makeExecutionWorkspace("exec-ws-1")]);
    api.listAgents.mockImplementation(never);
    api.liveRuns.mockImplementation(never);
    api.budgetsOverview.mockImplementation(never);
    api.experimentalSettings.mockResolvedValue({ enableIsolatedWorkspaces: true });

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.restoreAllMocks();
  });

  it("reuses the 30s execution-workspaces and project-issues cache across tab switches, disables refetchOnWindowFocus, and forwards AbortSignal", async () => {
    // 1. Open Workspaces tab -> reads summaries, then full records for the shown ids, with AbortSignal.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("execution:exec-ws-1");
    });

    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledWith(
      COMPANY_ID,
      { projectId: PROJECT_ID },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledWith(
      COMPANY_ID,
      ["exec-ws-1", "exec-ws-recovered"],
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const summaryQuery = client.getQueryCache().find({
      queryKey: [...queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: PROJECT_ID }), "summary"],
      exact: true,
    });
    const fullRecordsQuery = client.getQueryCache().find({
      queryKey: queryKeys.executionWorkspaces.list(COMPANY_ID, {
        projectId: PROJECT_ID,
        projectTabIds: "exec-ws-1,exec-ws-recovered",
      }),
      exact: true,
    });
    for (const execWsQuery of [summaryQuery, fullRecordsQuery]) {
      expect(execWsQuery?.observers[0]?.options.staleTime).toBe(30_000);
      expect(execWsQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);
    }

    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      {
        projectId: PROJECT_ID,
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
        projection: "index",
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const issuesQuery = client.getQueryCache().find({
      queryKey: [...queryKeys.issues.listByProject(COMPANY_ID, PROJECT_ID), true, "index"],
    });
    expect(issuesQuery?.observers[0]?.options.staleTime).toBe(30_000);
    expect(issuesQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    route.pathname = "/ACME/projects/platform-core/overview";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);

    route.pathname = "/ACME/projects/platform-core/issues";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api.listAllIssues).toHaveBeenCalledTimes(2);
    });
    expect(api.listAllIssues).toHaveBeenLastCalledWith(
      COMPANY_ID,
      {
        projectId: PROJECT_ID,
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("aborts a pending execution-workspaces request on tab switch away and loads cleanly when returning", async () => {
    let firstSignal: AbortSignal | undefined;
    api.listExecutionWorkspacesByIds
      .mockImplementationOnce(
        (_companyId: string, _ids: unknown, options?: { signal?: AbortSignal }) =>
          new Promise<ExecutionWorkspace[]>((_resolve, reject) => {
            firstSignal = options?.signal;
            options?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      )
      .mockResolvedValueOnce([makeExecutionWorkspace("exec-ws-recovered")]);

    // 1. Open Workspaces tab while the full-records request stays pending.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
    });
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(firstSignal?.aborted).toBe(false);

    // 2. Switch away to Tasks tab -> TanStack Query aborts the pending request signal.
    route.pathname = "/ACME/projects/platform-core/issues";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(firstSignal?.aborted).toBe(true);
    });

    // 3. Return to Workspaces tab -> fresh request succeeds with no error state.
    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain(
        "execution:exec-ws-recovered",
      );
    });
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(2);
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(container.textContent).not.toMatch(/failed|could not load/i);
  });

  it("ignores a stale index-query error when warm full Tasks issues are available on return to Workspaces", async () => {
    api.listAllIssues
      .mockRejectedValueOnce(new Error("index query failed"))
      .mockResolvedValueOnce([]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.textContent).toMatch(/could not|failed|load workspaces/i);
    });

    route.pathname = "/ACME/projects/platform-core/issues";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api.listAllIssues).toHaveBeenCalledTimes(2);
    });

    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain(
        "execution:exec-ws-1",
      );
    });
    expect(container.textContent).not.toMatch(/could not|failed|load workspaces/i);
    expect(api.listAllIssues).toHaveBeenCalledTimes(2);
  });

  it("refetches projection index on Workspaces when project issues are invalidated after warming from Tasks", async () => {
    const secondaryWorkspace = makeWorkspace({
      id: "workspace-secondary",
      name: "secondary-checkout",
      isPrimary: false,
    });
    const project = makeProject();
    project.workspaces = [project.workspaces[0]!, secondaryWorkspace];
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    api.getProject.mockResolvedValue(project);
    api.listAllIssues
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "issue-live-1",
          companyId: COMPANY_ID,
          projectId: PROJECT_ID,
          projectWorkspaceId: secondaryWorkspace.id,
          executionWorkspaceId: null,
          identifier: "ACME-1",
          title: "Live updated task",
          status: "in_progress",
          priority: "medium",
          updatedAt: new Date("2026-04-03T00:00:00.000Z"),
        },
      ]);

    route.pathname = "/ACME/projects/platform-core/issues";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    });

    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("execution:exec-ws-1");
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.issues.listByProject(COMPANY_ID, PROJECT_ID) });
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain(
        `project:${secondaryWorkspace.id}`,
      );
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(2);
    expect(api.listAllIssues).toHaveBeenLastCalledWith(
      COMPANY_ID,
      {
        projectId: PROJECT_ID,
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
        projection: "index",
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  function renderPage() {
    return act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
  }

  function pendingAbortableSummaries(onSignal: (signal: AbortSignal | undefined) => void) {
    return (_companyId: string, _filters: unknown, options?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        onSignal(options?.signal);
        options?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
  }

  it("aborts a pending summaries request when leaving Workspaces for a tab that needs no discovery, then refetches on return", async () => {
    let firstSignal: AbortSignal | undefined;
    api.listExecutionWorkspaceSummaries
      .mockImplementationOnce(pendingAbortableSummaries((signal) => { firstSignal = signal; }))
      .mockResolvedValueOnce([makeExecutionWorkspaceSummary("exec-ws-recovered")]);
    api.listExecutionWorkspacesByIds.mockResolvedValue([makeExecutionWorkspace("exec-ws-recovered")]);

    // 1. Workspaces tab with the summaries request pending (primary workspace => intrinsic tab).
    await renderPage();
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    });
    expect(firstSignal?.aborted).toBe(false);

    // 2. Tasks tab: no fallback discovery needed, so the summaries request is aborted.
    route.pathname = "/ACME/projects/platform-core/issues";
    await renderPage();
    await vi.waitFor(() => {
      expect(firstSignal?.aborted).toBe(true);
    });

    // 3. Back to Workspaces: a fresh summaries request loads the tab.
    route.pathname = "/ACME/projects/platform-core/workspaces";
    await renderPage();
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain(
        "execution:exec-ws-recovered",
      );
    });
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(2);
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledWith(
      COMPANY_ID,
      ["exec-ws-recovered"],
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(container.textContent).not.toMatch(/failed|could not load/i);
  });

  it("keeps a pending summaries request alive when the Tasks tab still needs fallback discovery, and reuses it on return", async () => {
    const project = makeProjectWithoutWorkspaces();
    api.getProject.mockResolvedValue(project);
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    api.listAllIssues.mockResolvedValue([]);
    let firstSignal: AbortSignal | undefined;
    let resolveSummaries: ((value: ReturnType<typeof makeExecutionWorkspaceSummary>[]) => void) | undefined;
    api.listExecutionWorkspaceSummaries.mockImplementationOnce(
      (_companyId: string, _filters: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          firstSignal = options?.signal;
          resolveSummaries = resolve;
        }),
    );
    api.listExecutionWorkspacesByIds.mockResolvedValue([makeExecutionWorkspace("exec-ws-1")]);

    // 1. Workspaces tab with the summaries request pending (no project workspaces).
    await renderPage();
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    });

    // 2. Tasks tab: the fallback probe reads the same summaries, so nothing is aborted.
    route.pathname = "/ACME/projects/platform-core/issues";
    await renderPage();
    await act(async () => {
      await Promise.resolve();
    });
    expect(firstSignal?.aborted).toBe(false);
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);

    // 3. The request completes; returning to Workspaces reuses it.
    await act(async () => {
      resolveSummaries?.([makeExecutionWorkspaceSummary("exec-ws-1")]);
    });
    route.pathname = "/ACME/projects/platform-core/workspaces";
    await renderPage();
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("execution:exec-ws-1");
    });
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
  });
});
