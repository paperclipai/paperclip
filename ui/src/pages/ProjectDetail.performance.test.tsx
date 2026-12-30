// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionWorkspace, Issue, Project, ProjectWorkspace } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { ProjectDetail } from "./ProjectDetail";
import { ProjectSettingsSidebar } from "@/components/ProjectSettingsSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

const api = vi.hoisted(() => ({
  getProject: vi.fn(),
  listProjects: vi.fn(),
  listAllIssues: vi.fn(),
  listIssues: vi.fn(),
  listCompactIssues: vi.fn(),
  listLabels: vi.fn(),
  listUserDirectory: vi.fn(),
  listExecutionWorkspaces: vi.fn(),
  listExecutionWorkspaceSummaries: vi.fn(),
  listAgents: vi.fn(),
  liveRuns: vi.fn(),
  experimentalSettings: vi.fn(),
  budgetsOverview: vi.fn(),
  attentionSummary: vi.fn(),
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
    listUserDirectory: api.listUserDirectory,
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
vi.mock("@/api/budgets", () => ({ budgetsApi: { overview: api.budgetsOverview, upsertPolicy: vi.fn() } }));
vi.mock("@/api/assets", () => ({ assetsApi: { uploadImage: vi.fn() } }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" }],
    selectedCompany: { id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" },
    selectedCompanyId: COMPANY_ID,
    setSelectedCompanyId: vi.fn(),
  }),
}));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ closePanel: vi.fn() }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));
const breadcrumbState = vi.hoisted(() => ({
  breadcrumbs: [] as Array<{ label: string; href?: string }>,
  toolbarAction: null as ReactNode,
  setBreadcrumbs: vi.fn((crumbs: Array<{ label: string; href?: string }>) => {
    breadcrumbState.breadcrumbs = crumbs;
  }),
  setBreadcrumbToolbarAction: vi.fn((node: ReactNode) => {
    breadcrumbState.toolbarAction = node;
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: breadcrumbState.setBreadcrumbs,
    setBreadcrumbToolbarAction: breadcrumbState.setBreadcrumbToolbarAction,
  }),
}));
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
  ProjectWorkspacesContent: ({ summaries }: { summaries: Array<{ key: string }> }) => (
    <div data-project-workspaces>{summaries.map((s) => s.key).join(",")}</div>
  ),
}));
vi.mock("@/components/PageSkeleton", () => ({
  PageSkeleton: ({ variant }: { variant?: string }) => <div data-page-skeleton={variant ?? "default"} />,
}));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));
vi.mock("@/hooks/useTaskCancellation", () => ({
  TaskCancellationDismissedError: class extends Error {},
  useTaskCancellation: () => vi.fn(),
}));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({
  useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue, error: null, retry: vi.fn() }),
}));
vi.mock("@/components/TaskListToolbar", () => ({
  TaskListToolbar: () => <div data-task-list-toolbar />,
}));
vi.mock("@/components/TaskList", () => ({
  includeTaskListAncestors: <T,>(_all: readonly T[], matching: readonly T[]) => [...matching],
  TaskList: ({ items }: { items: Array<{ issue: Issue }> }) => (
    <div data-issues-list>
      {items.map(({ issue }) => (
        <span key={issue.id} data-project-issue>{issue.title}</span>
      ))}
    </div>
  ),
}));
vi.mock("@/lib/router", () => ({
  useParams: () => route.params,
  useNavigate: () => route.navigate,
  useLocation: () => ({ pathname: route.pathname, search: route.search, hash: "" }),
  useSearchParams: () => [new URLSearchParams(route.search), vi.fn()] as const,
  Navigate: ({ to }: { to: string }) => <div data-navigate={to} />,
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [key: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  NavLink: ({ children, to, className }: { children: ReactNode; to: string; className?: string | ((args: { isActive: boolean }) => string) }) => (
    <a href={to} className={typeof className === "function" ? className({ isActive: false }) : className}>{children}</a>
  ),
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

function makeProject(overrides: Partial<Project> = {}): Project {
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
    ...overrides,
  };
}

function PendingBackgroundQueries() {
  useQuery({
    queryKey: [...queryKeys.attention(COMPANY_ID), "user-1", "summary"],
    queryFn: api.attentionSummary,
  });
  return null;
}

describe("ProjectDetail waterfall elimination and content readiness", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let createIssue: typeof import("../../storybook/fixtures/paperclipData").createIssue;

  beforeEach(async () => {
    vi.clearAllMocks();
    breadcrumbState.breadcrumbs = [];
    breadcrumbState.toolbarAction = null;
    localStorage.clear();
    resetPageContentGatesForTest();
    ({ createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
      "../../storybook/fixtures/paperclipData",
    ));
    route.params = { companyPrefix: "ACME", projectId: "platform-core", filter: "all" };
    route.pathname = "/ACME/projects/platform-core/issues/all";
    route.search = "";

    const never = () => new Promise<never>(() => {});
    api.getProject.mockImplementation(never);
    api.listProjects.mockImplementation(never);
    api.listAllIssues.mockResolvedValue([]);
    api.listIssues.mockResolvedValue([]);
    api.listCompactIssues.mockResolvedValue([]);
    api.listLabels.mockResolvedValue([]);
    api.listUserDirectory.mockResolvedValue({ users: [] });
    api.listExecutionWorkspaces.mockResolvedValue([]);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([]);
    api.listAgents.mockImplementation(never);
    api.liveRuns.mockImplementation(never);
    api.budgetsOverview.mockImplementation(never);
    api.attentionSummary.mockImplementation(never);
    api.experimentalSettings.mockResolvedValue({ enableIsolatedWorkspaces: true });

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    resetPageContentGatesForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders immediately from cached projects.list without PageSkeleton and starts project issues fetch in Wave 1", async () => {
    const project = makeProject();
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    api.listCompactIssues.mockResolvedValue([
      createIssue({ id: "issue-1", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Wave-1 task" }),
    ]);

    // Keep projectsApi.get unresolved to prove Wave 1 does not block on detail revalidation.
    api.getProject.mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector("[data-page-skeleton]")).toBeNull();
    expect(breadcrumbState.breadcrumbs).toHaveLength(1);
    expect(breadcrumbState.breadcrumbs[0]?.label).toBe("Platform Core");
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ projectId: PROJECT_ID, projection: "index" }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Wave-1 task");
    });
  });

  it("does not seed a slug placeholder when multiple cached projects share the route slug, while still seeding an exact UUID match", async () => {
    const projectA = makeProject({ id: PROJECT_ID, name: "Platform Core", urlKey: "platform-core" });
    const duplicateProjectId = "33333333-3333-4333-8333-333333333333";
    const projectB = makeProject({
      id: duplicateProjectId,
      name: "Platform Core",
      urlKey: "platform-core",
      archivedAt: new Date("2026-04-02T00:00:00.000Z"),
    });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [projectA, projectB]);
    api.getProject.mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    // Ambiguous slug must wait for server resolution (409) instead of picking the first cached UUID.
    expect(container.querySelector("[data-page-skeleton='detail']")).not.toBeNull();
    expect(api.listCompactIssues).not.toHaveBeenCalled();

    // Navigating by exact UUID remains unambiguous even when two projects share a slug.
    route.params = { companyPrefix: "ACME", projectId: duplicateProjectId, filter: "all" };
    route.pathname = `/ACME/projects/${duplicateProjectId}/issues/all`;
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector("[data-page-skeleton]")).toBeNull();
    expect(api.listCompactIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ projectId: duplicateProjectId, projection: "index" }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("renders tasks directly on the project tasks URL with unified header actions and zero workspace/budget probes", async () => {
    const project = makeProject();
    route.params = { companyPrefix: "ACME", projectId: "platform-core", filter: "all" };
    route.pathname = "/ACME/projects/platform-core/issues/all";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(project);
    api.listCompactIssues.mockResolvedValue([
      createIssue({ id: "issue-1", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Single fetch task" }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Single fetch task");
    });

    expect(breadcrumbState.breadcrumbs).toHaveLength(1);
    expect(breadcrumbState.breadcrumbs[0]?.label).toBe("Platform Core");
    expect(breadcrumbState.toolbarAction).not.toBeNull();
    expect(container.querySelector("h2")).toBeNull();
    expect(container.querySelector("[data-navigate]")).toBeNull();
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspaceSummaries).not.toHaveBeenCalled();
    expect(api.budgetsOverview).not.toHaveBeenCalled();
  });

  it("discovers Workspaces in settings sidebar for a workspace-less project independently of showAgentCreatedTasks=false", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([
      {
        id: "exec-ws-1",
        projectWorkspaceId: null,
        mode: "cloud_sandbox",
        name: "sandbox-1",
        status: "active",
        cwd: "/workspace",
        branchName: "feat/sandbox",
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Workspaces");
    });
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listAllIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("starts projectIssuesQuery in parallel on a cold UUID route before projectsApi.get resolves", async () => {
    route.params = { companyPrefix: "ACME", projectId: PROJECT_ID, filter: "all" };
    route.pathname = `/ACME/projects/${PROJECT_ID}/issues/all`;
    api.getProject.mockImplementation(() => new Promise<never>(() => {}));
    api.listCompactIssues.mockResolvedValue([
      createIssue({ id: "issue-uuid", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Parallel UUID task" }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(api.getProject).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ projectId: PROJECT_ID, projection: "index" }),
      expect.anything(),
    );
    // Must not eagerly probe execution workspaces or unfiltered issues before project metadata resolves.
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspaceSummaries).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("does not fire an unpaginated issues scan on Configuration tab when discovering Workspaces tab", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([
      {
        id: "exec-ws-config",
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        name: "worktree-1",
        status: "active",
        cwd: "/workspace/wt-1",
        branchName: "feat/worktree",
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Workspaces");
    });
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledWith(
      COMPANY_ID,
      { projectId: PROJECT_ID },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();
    expect(api.listAllIssues).not.toHaveBeenCalled();
  });

  it("keeps the Workspaces tab open without redirecting when an active isolated workspace has no remaining linked tasks", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/workspaces";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    // All issues had executionWorkspaceId cleared (e.g. after fresh_isolated_workspace recovery).
    api.listIssues.mockResolvedValue([]);
    api.listExecutionWorkspaces.mockResolvedValue([
      {
        id: "exec-ws-orphaned",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "orphaned-worktree",
        status: "active",
        deliveryState: "unknown",
        cwd: "/workspace/wt-orphaned",
        repoUrl: null,
        baseRef: null,
        branchName: "feat/orphaned",
        providerType: "local_fs",
        providerRef: null,
        sourceIssueId: "issue-recovered",
        derivedFromExecutionWorkspaceId: null,
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
        openedAt: new Date("2026-04-02T00:00:00.000Z"),
        closedAt: null,
        cleanupEligibleAt: null,
        cleanupReason: null,
        config: null,
        metadata: null,
        runtimeServices: [],
        createdAt: new Date("2026-04-02T00:00:00.000Z"),
        updatedAt: new Date("2026-04-02T00:00:00.000Z"),
      } satisfies ExecutionWorkspace,
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("execution:exec-ws-orphaned");
    });
    expect(container.querySelector("[data-navigate]")).toBeNull();
  });

  it("discovers Workspaces tab on a cold Configuration route for a non-primary project workspace linked to a task", async () => {
    const secondaryWorkspace = makeWorkspace({
      id: "workspace-secondary",
      name: "secondary-checkout",
      isPrimary: false,
      runtimeConfig: null,
      runtimeServices: [],
    });
    const secondaryProject = makeProject({
      workspaces: [secondaryWorkspace],
      primaryWorkspace: makeWorkspace({ id: "workspace-primary-other", isPrimary: true }),
    });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [secondaryProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(secondaryProject);
    api.listExecutionWorkspaces.mockResolvedValue([]);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([]);
    api.listAllIssues.mockResolvedValue([
      createIssue({
        id: "issue-secondary-ws",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: secondaryWorkspace.id,
        executionWorkspaceId: null,
        title: "Secondary workspace task",
      }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Workspaces");
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        projectId: PROJECT_ID,
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("does not show a false-positive Workspaces tab for a default shared execution workspace whose projectWorkspaceId falls back to the issue", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([
      {
        id: "exec-shared-null-ws",
        projectWorkspaceId: null,
        mode: "shared_workspace",
        name: "default-shared",
        status: "active",
        cwd: "/workspace",
        branchName: null,
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    });
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Workspaces");
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("scans large execution workspace lists in O(N) with memoization for both last-match and no-match cases", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);

    const COUNT = 250;
    const makeTrackedList = (includeMatchAtEnd: boolean) => {
      let statusReads = 0;
      const items: ExecutionWorkspace[] = Array.from({ length: COUNT }, (_, index) => {
        const isLastMatch = includeMatchAtEnd && index === COUNT - 1;
        const base: ExecutionWorkspace = {
          id: `exec-ws-${index}`,
          companyId: COMPANY_ID,
          projectId: PROJECT_ID,
          projectWorkspaceId: null,
          mode: isLastMatch ? "isolated_workspace" : "shared_workspace",
          strategyType: "git_worktree",
          name: `workspace-${index}`,
          status: isLastMatch ? "active" : "archived",
          deliveryState: "unknown",
          cwd: `/workspace/wt-${index}`,
          repoUrl: null,
          baseRef: null,
          branchName: `feat/wt-${index}`,
          providerType: "local_fs",
          providerRef: null,
          sourceIssueId: isLastMatch ? "issue-last" : null,
          derivedFromExecutionWorkspaceId: null,
          lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
          openedAt: new Date("2026-04-02T00:00:00.000Z"),
          closedAt: null,
          cleanupEligibleAt: null,
          cleanupReason: null,
          config: null,
          metadata: null,
          runtimeServices: [],
          createdAt: new Date("2026-04-02T00:00:00.000Z"),
          updatedAt: new Date("2026-04-02T00:00:00.000Z"),
        };
        return new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === "status") statusReads += 1;
            return Reflect.get(target, prop, receiver);
          },
        });
      });
      return { items, getStatusReads: () => statusReads };
    };

    // Case 1: matching workspace at the end of 250 entries.
    const matchLast = makeTrackedList(true);
    api.listExecutionWorkspaceSummaries.mockResolvedValue(matchLast.items);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Workspaces");
    });
    const readsAfterInitial = matchLast.getStatusReads();
    expect(readsAfterInitial).toBeGreaterThanOrEqual(COUNT);
    expect(readsAfterInitial).toBeLessThanOrEqual(COUNT * 2);

    // Unchanged rerender must hit useMemo with zero extra scans.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    expect(matchLast.getStatusReads()).toBe(readsAfterInitial);
    expect(api.listIssues).not.toHaveBeenCalled();

    // Case 2: 250 archived/non-matching entries -> Workspaces tab hidden in O(N).
    const noMatch = makeTrackedList(false);
    await act(async () => {
      client.setQueryData(
        [...queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: PROJECT_ID }), "summary"],
        noMatch.items,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).not.toContain("Workspaces");
    });
    expect(noMatch.getStatusReads()).toBe(COUNT);
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("skips execution-workspace probes on the main Tasks page for a workspace-less project", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listCompactIssues.mockResolvedValue([
      createIssue({ id: "issue-plain", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Plain project task" }),
    ]);
    api.listExecutionWorkspaces.mockResolvedValue([]);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Plain project task");
    });
    expect(api.listExecutionWorkspaceSummaries).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Workspaces");
  });

  it("marks content gate ready once the active tab content loads while background queries remain pending", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const project = makeProject();
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    api.listCompactIssues.mockResolvedValue([
      createIssue({ id: "issue-1", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Ready project task" }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PendingBackgroundQueries />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll("[data-project-issue]")).toHaveLength(1);
    });

    now = 320;
    while (rafQueue.length > 0) {
      const due = rafQueue.splice(0);
      for (const cb of due) cb(now);
    }

    expect(readPageContentGates()).toMatchObject({
      blockingCount: 0,
      contentCount: 2,
      pendingContentCount: 0,
    });
    expect(readPageContentGates().lastContentReadyAt).not.toBeNull();
  });

  it("uses lightweight listSummaries on non-workspaces tabs and fetches full list only on the Workspaces tab", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([
      {
        id: "exec-ws-summary-1",
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        name: "worktree-summary",
        status: "active",
        cwd: "/workspace/wt-summary",
        branchName: "feat/summary",
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
      },
    ]);
    api.listExecutionWorkspaces.mockResolvedValue([
      {
        id: "exec-ws-summary-1",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "worktree-summary",
        status: "active",
        deliveryState: "unknown",
        cwd: "/workspace/wt-summary",
        repoUrl: null,
        baseRef: null,
        branchName: "feat/summary",
        providerType: "local_fs",
        providerRef: null,
        sourceIssueId: null,
        derivedFromExecutionWorkspaceId: null,
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
        openedAt: new Date("2026-04-02T00:00:00.000Z"),
        closedAt: null,
        cleanupEligibleAt: null,
        cleanupReason: null,
        config: null,
        metadata: null,
        runtimeServices: [],
        createdAt: new Date("2026-04-02T00:00:00.000Z"),
        updatedAt: new Date("2026-04-02T00:00:00.000Z"),
      } satisfies ExecutionWorkspace,
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Workspaces");
    });
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledWith(
      COMPANY_ID,
      { projectId: PROJECT_ID },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();

    const summaryKey = [...queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: PROJECT_ID }), "summary"];
    const summaryQuery = client.getQueryCache().find({ queryKey: summaryKey });
    expect(summaryQuery).toBeDefined();
    expect(summaryQuery?.observers[0]?.options.staleTime).toBe(30_000);
    expect(summaryQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("execution:exec-ws-summary-1");
    });
    expect(api.listExecutionWorkspaces).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaces).toHaveBeenCalledWith(
      COMPANY_ID,
      { projectId: PROJECT_ID },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);

    api.listExecutionWorkspaceSummaries.mockResolvedValue([]);
    api.listExecutionWorkspaces.mockResolvedValue([]);
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: PROJECT_ID }) });
    });

    route.pathname = "/ACME/projects/platform-core/configuration";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain("Workspaces");
    });

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.executionWorkspaces.list(COMPANY_ID) });
    });
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(3);
    });
  });

  it("fetches only full execution workspaces once on a cold Workspaces load with both ProjectSettingsSidebar and ProjectDetail mounted", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/workspaces";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listAllIssues.mockResolvedValue([]);
    api.listExecutionWorkspaces.mockResolvedValue([
      {
        id: "exec-ws-cold-1",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "cold-worktree",
        status: "active",
        deliveryState: "unknown",
        cwd: "/workspace/wt-cold",
        repoUrl: null,
        baseRef: null,
        branchName: "feat/cold",
        providerType: "local_fs",
        providerRef: null,
        sourceIssueId: null,
        derivedFromExecutionWorkspaceId: null,
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
        openedAt: new Date("2026-04-02T00:00:00.000Z"),
        closedAt: null,
        cleanupEligibleAt: null,
        cleanupReason: null,
        config: null,
        metadata: null,
        runtimeServices: [],
        createdAt: new Date("2026-04-02T00:00:00.000Z"),
        updatedAt: new Date("2026-04-02T00:00:00.000Z"),
      } satisfies ExecutionWorkspace,
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("execution:exec-ws-cold-1");
    });
    expect(api.listExecutionWorkspaces).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaceSummaries).not.toHaveBeenCalled();
  });

  it("resolves a cold slug route as soon as projects.list completes without waiting for projectsApi.get", async () => {
    const project = makeProject();
    let resolveList!: (projects: Project[]) => void;
    api.listProjects.mockImplementation(
      () => new Promise<Project[]>((resolve) => {
        resolveList = resolve;
      }),
    );
    api.getProject.mockImplementation(() => new Promise<never>(() => {}));
    api.listCompactIssues.mockResolvedValue([
      createIssue({ id: "issue-cold-slug", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Cold slug task" }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector("[data-page-skeleton='detail']")).not.toBeNull();
    expect(api.listProjects).toHaveBeenCalledTimes(1);
    expect(api.listCompactIssues).not.toHaveBeenCalled();

    await act(async () => {
      resolveList([project]);
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-page-skeleton]")).toBeNull();
      expect(breadcrumbState.breadcrumbs[0]?.label).toBe("Platform Core");
      expect(container.textContent).toContain("Cold slug task");
    });
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
  });

  it("skips redundant projectsApi.get on warm navigation when projects.list is fresh, and revalidates when stale or invalidated", async () => {
    const project = makeProject();
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    api.getProject.mockResolvedValue(project);
    api.listCompactIssues.mockResolvedValue([]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(breadcrumbState.breadcrumbs[0]?.label).toBe("Platform Core");
    });
    expect(api.getProject).not.toHaveBeenCalled();

    // Explicit invalidation still revalidates via projectsApi.get.
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.projects.detail("platform-core") });
    });
    await vi.waitFor(() => {
      expect(api.getProject).toHaveBeenCalledTimes(1);
    });
  });

  it.each([PROJECT_ID, "platform-core"])("uses an invalidated project list only as a placeholder for %s", async (ref) => {
    route.params.projectId = ref;
    route.pathname = `/ACME/projects/${ref}/issues/all`;
    const listKey = queryKeys.projects.list(COMPANY_ID, { includeArchived: true });
    client.setQueryData(listKey, [makeProject({ workspaces: [] })]);
    await client.invalidateQueries({ queryKey: listKey });
    let resolveProject!: (project: Project) => void;
    api.getProject.mockReturnValue(new Promise<Project>((resolve) => { resolveProject = resolve; }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(breadcrumbState.breadcrumbs[0]?.label).toBe("Platform Core");
    expect(api.getProject).toHaveBeenCalledWith(ref, COMPANY_ID);
    const detailKey = [...queryKeys.projects.detail(ref), COMPANY_ID];
    expect(client.getQueryData(detailKey)).toBeUndefined();
    const current = makeProject();
    await act(async () => resolveProject(current));
    expect(client.getQueryData<Project>(detailKey)?.workspaces).toEqual(current.workspaces);
  });

  it("revalidates projectsApi.get in the background when cached projects.list data is stale", async () => {
    const project = makeProject();
    client.setQueryData(
      queryKeys.projects.list(COMPANY_ID, { includeArchived: true }),
      [project],
      { updatedAt: Date.now() - 60_000 },
    );
    api.getProject.mockResolvedValue(project);
    api.listCompactIssues.mockResolvedValue([]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(breadcrumbState.breadcrumbs[0]?.label).toBe("Platform Core");
    await vi.waitFor(() => {
      expect(api.getProject).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps page content gate pending while project tasks are still loading after project metadata resolves", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const project = makeProject();
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    let resolveTasks!: (issues: Issue[]) => void;
    api.listCompactIssues.mockImplementation(
      () => new Promise<Issue[]>((resolve) => {
        resolveTasks = resolve;
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    // Flush rAFs while tasks are still pending: page must NOT report ready yet.
    now = 200;
    while (rafQueue.length > 0) {
      const due = rafQueue.splice(0);
      for (const cb of due) cb(now);
    }
    expect(readPageContentGates().pendingContentCount).toBeGreaterThan(0);

    await act(async () => {
      resolveTasks([
        createIssue({ id: "issue-delayed", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Delayed task" }),
      ]);
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Delayed task");
    });

    now = 350;
    while (rafQueue.length > 0) {
      const due = rafQueue.splice(0);
      for (const cb of due) cb(now);
    }
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(readPageContentGates().lastContentReadyAt).toBe(350);
  });
});
