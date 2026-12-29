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
  listExecutionWorkspacesByIds: vi.fn(),
  listAgents: vi.fn(),
  liveRuns: vi.fn(),
  experimentalSettings: vi.fn(),
  budgetsOverview: vi.fn(),
  attentionSummary: vi.fn(),
}));

const route = vi.hoisted(() => ({
  params: { companyPrefix: "ACME", projectId: "platform-core" } as Record<string, string | undefined>,
  pathname: "/ACME/projects/platform-core/issues",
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
    localStorage.clear();
    resetPageContentGatesForTest();
    ({ createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
      "../../storybook/fixtures/paperclipData",
    ));
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/issues";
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
    api.listExecutionWorkspacesByIds.mockResolvedValue([]);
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
    expect(container.textContent).toContain("Platform Core");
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
    route.params = { companyPrefix: "ACME", projectId: duplicateProjectId };
    route.pathname = `/ACME/projects/${duplicateProjectId}/issues`;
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

  it("renders tasks directly on bare project URL with settings gear link and zero workspace/budget probes", async () => {
    const project = makeProject();
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core";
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

    const settingsLink = container.querySelector('[data-testid="project-settings-link"]');
    expect(settingsLink?.getAttribute("href")).toBe("/projects/platform-core/configuration");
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
    route.params = { companyPrefix: "ACME", projectId: PROJECT_ID };
    route.pathname = `/ACME/projects/${PROJECT_ID}/issues`;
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
    api.listExecutionWorkspaceSummaries.mockResolvedValue([
      {
        id: "exec-ws-orphaned",
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        name: "orphaned-worktree",
        status: "active",
        cwd: "/workspace/wt-orphaned",
        branchName: "feat/orphaned",
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
      },
    ]);
    api.listExecutionWorkspacesByIds.mockResolvedValue([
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
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledWith(
      COMPANY_ID,
      ["exec-ws-orphaned"],
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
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

  it("uses lightweight listSummaries on non-workspaces tabs and fetches full records only for shown ids on the Workspaces tab", async () => {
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
    api.listExecutionWorkspacesByIds.mockResolvedValue([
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
    // The Workspaces tab reuses the cached summaries and fetches full records only for shown ids.
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledWith(
      COMPANY_ID,
      ["exec-ws-summary-1"],
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);

    api.listExecutionWorkspaceSummaries.mockResolvedValue([]);
    api.listExecutionWorkspacesByIds.mockResolvedValue([]);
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

  it("selects full-record ids from thousands of skipped summaries and linked tasks in O(N), without repeating selection on an unchanged render", async () => {
    const project = makeProject();
    route.pathname = "/ACME/projects/platform-core/workspaces";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(project);

    const SHARED_COUNT = 5_000;
    // Each summary's mode is read at most once per pass (linked tasks, then unlinked).
    const MODE_READ_LIMIT = 2 * (SHARED_COUNT + 2);
    let modeReads = 0;
    // Each summary's id is read at most once to index it and once when selected, so a
    // per-task scan of the summaries (O(N^2)) trips this bound early.
    const ID_READ_LIMIT = 2 * (SHARED_COUNT + 2);
    let idReads = 0;
    const track = <T extends object>(summary: T): T =>
      new Proxy(summary, {
        get(target, prop, receiver) {
          if (prop === "mode") {
            modeReads += 1;
            if (modeReads > MODE_READ_LIMIT) throw new Error(`selection read mode ${modeReads} times`);
          }
          if (prop === "id") {
            idReads += 1;
            if (idReads > ID_READ_LIMIT) throw new Error(`selection read id ${idReads} times`);
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    const lastUsedAt = new Date("2026-04-02T00:00:00.000Z");
    const summaries = [
      ...Array.from({ length: SHARED_COUNT }, (_, index) => ({
        id: `exec-shared-${index}`,
        projectWorkspaceId: "workspace-primary",
        mode: "shared_workspace" as const,
        name: `shared-${index}`,
        status: "active" as const,
        cwd: "/tmp/platform-core",
        branchName: null,
        lastUsedAt,
      })),
      {
        id: "exec-isolated-linked",
        projectWorkspaceId: "workspace-primary",
        mode: "isolated_workspace" as const,
        name: "isolated-linked",
        status: "active" as const,
        cwd: "/workspace/wt-linked",
        branchName: "feat/linked",
        lastUsedAt,
      },
      {
        id: "exec-isolated-unlinked",
        projectWorkspaceId: null,
        mode: "isolated_workspace" as const,
        name: "isolated-unlinked",
        status: "active" as const,
        cwd: "/workspace/wt-unlinked",
        branchName: "feat/unlinked",
        lastUsedAt,
      },
    ].map(track);
    const issues = [
      ...Array.from({ length: SHARED_COUNT }, (_, index) =>
        createIssue({
          id: `issue-shared-${index}`,
          companyId: COMPANY_ID,
          projectId: PROJECT_ID,
          projectWorkspaceId: "workspace-primary",
          executionWorkspaceId: `exec-shared-${index}`,
        }),
      ),
      createIssue({
        id: "issue-isolated-linked",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: "workspace-primary",
        executionWorkspaceId: "exec-isolated-linked",
      }),
    ];
    const fullRecord = (id: string, mode: ExecutionWorkspace["mode"], projectWorkspaceId: string | null): ExecutionWorkspace => ({
      id,
      companyId: COMPANY_ID,
      projectId: PROJECT_ID,
      projectWorkspaceId,
      mode,
      strategyType: "git_worktree",
      name: id,
      status: "active",
      deliveryState: "unknown",
      cwd: `/workspace/${id}`,
      repoUrl: null,
      baseRef: null,
      branchName: `feat/${id}`,
      providerType: "local_fs",
      providerRef: null,
      sourceIssueId: null,
      derivedFromExecutionWorkspaceId: null,
      lastUsedAt,
      openedAt: lastUsedAt,
      closedAt: null,
      cleanupEligibleAt: null,
      cleanupReason: null,
      config: null,
      metadata: null,
      runtimeServices: [],
      createdAt: lastUsedAt,
      updatedAt: lastUsedAt,
    });
    api.listExecutionWorkspaceSummaries.mockResolvedValue(summaries);
    api.listAllIssues.mockResolvedValue(issues);
    api.listExecutionWorkspacesByIds.mockResolvedValue([
      fullRecord("exec-isolated-linked", "isolated_workspace", "workspace-primary"),
      fullRecord("exec-isolated-unlinked", "isolated_workspace", null),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("exec-isolated-unlinked");
    });

    // Only the two shown ids are fetched in full; the 5,000 shared records are skipped.
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledWith(
      COMPANY_ID,
      ["exec-isolated-linked", "exec-isolated-unlinked"],
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const readsAfterSelection = modeReads;
    const idReadsAfterSelection = idReads;
    expect(readsAfterSelection).toBeGreaterThanOrEqual(SHARED_COUNT);
    expect(readsAfterSelection).toBeLessThanOrEqual(MODE_READ_LIMIT);
    expect(idReadsAfterSelection).toBeGreaterThanOrEqual(SHARED_COUNT);
    expect(idReadsAfterSelection).toBeLessThanOrEqual(ID_READ_LIMIT);

    // An unchanged render hits the memo and does not repeat the selection.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    expect(modeReads).toBe(readsAfterSelection);
    expect(idReads).toBe(idReadsAfterSelection);
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
  });

  it("fetches summaries and shown full records once on a cold Workspaces load with both ProjectSettingsSidebar and ProjectDetail mounted, listing Workspaces while records load", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.pathname = "/ACME/projects/platform-core/workspaces";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listAllIssues.mockResolvedValue([]);
    const lastUsedAt = new Date("2026-04-02T00:00:00.000Z");
    const summary = {
      id: "exec-ws-cold-1",
      projectWorkspaceId: null,
      mode: "isolated_workspace" as const,
      name: "cold-worktree",
      status: "active" as const,
      cwd: "/workspace/wt-cold",
      branchName: "feat/cold",
      lastUsedAt,
    };
    api.listExecutionWorkspaceSummaries.mockResolvedValue([summary]);
    let resolveRecords: (records: ExecutionWorkspace[]) => void = () => {};
    api.listExecutionWorkspacesByIds.mockImplementation(
      () => new Promise<ExecutionWorkspace[]>((resolve) => { resolveRecords = resolve; }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar projectRef="platform-core" />
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
    });
    // The selected id keeps the settings entry listed while its full record loads.
    expect(container.querySelector("nav a[href$='/workspaces']")).not.toBeNull();
    expect(container.querySelector("[data-navigate]")).toBeNull();
    expect(container.querySelector("[data-project-workspaces]")).toBeNull();

    await act(async () => {
      resolveRecords([
        {
          ...summary,
          companyId: COMPANY_ID,
          projectId: PROJECT_ID,
          strategyType: "git_worktree",
          deliveryState: "unknown",
          repoUrl: null,
          baseRef: null,
          providerType: "local_fs",
          providerRef: null,
          sourceIssueId: null,
          derivedFromExecutionWorkspaceId: null,
          openedAt: lastUsedAt,
          closedAt: null,
          cleanupEligibleAt: null,
          cleanupReason: null,
          config: null,
          metadata: null,
          runtimeServices: [],
          createdAt: lastUsedAt,
          updatedAt: lastUsedAt,
        } satisfies ExecutionWorkspace,
      ]);
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain("execution:exec-ws-cold-1");
    });
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
  });

  it.each([
    ["shared-only", "shared_workspace", "active"],
    ["archived-only", "isolated_workspace", "archived"],
  ] as const)("redirects a %s project from Workspaces without fetching full records", async (_label, mode, status) => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.pathname = "/ACME/projects/platform-core/workspaces";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([
      {
        id: "exec-ws-hidden",
        projectWorkspaceId: null,
        mode,
        name: "hidden",
        status,
        cwd: "/workspace/hidden",
        branchName: null,
        lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-navigate]")).not.toBeNull();
    });
    expect(container.querySelector("[data-navigate]")?.getAttribute("data-navigate")).not.toContain("workspaces");
    expect(api.listExecutionWorkspacesByIds).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
  });

  it.each([
    ["an active isolated workspace", "isolated_workspace", "active", true],
    ["only a shared workspace", "shared_workspace", "active", false],
    ["only an archived workspace", "isolated_workspace", "archived", false],
  ] as const)(
    "opens Workspaces from Configuration with the issue index pending and %s",
    async (_label, mode, status, listed) => {
      const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
      client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
      client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
      api.getProject.mockResolvedValue(bareProject);
      const lastUsedAt = new Date("2026-04-02T00:00:00.000Z");
      const summary = {
        id: "exec-ws-unlinked",
        projectWorkspaceId: null,
        mode,
        name: "unlinked",
        status,
        cwd: "/workspace/unlinked",
        branchName: "feat/unlinked",
        lastUsedAt,
      };
      api.listExecutionWorkspaceSummaries.mockResolvedValue([summary]);
      api.listExecutionWorkspacesByIds.mockResolvedValue([
        {
          ...summary,
          companyId: COMPANY_ID,
          projectId: PROJECT_ID,
          strategyType: "git_worktree",
          deliveryState: "unknown",
          repoUrl: null,
          baseRef: null,
          providerType: "local_fs",
          providerRef: null,
          sourceIssueId: null,
          derivedFromExecutionWorkspaceId: null,
          openedAt: lastUsedAt,
          closedAt: null,
          cleanupEligibleAt: null,
          cleanupReason: null,
          config: null,
          metadata: null,
          runtimeServices: [],
          createdAt: lastUsedAt,
          updatedAt: lastUsedAt,
        } satisfies ExecutionWorkspace,
      ]);
      let resolveIssues: (issues: Issue[]) => void = () => {};
      api.listAllIssues.mockImplementation(
        () => new Promise<Issue[]>((resolve) => { resolveIssues = resolve; }),
      );
      const renderAt = async (view: string) => {
        route.pathname = `/ACME/projects/platform-core/${view}`;
        await act(async () => {
          root.render(
            <QueryClientProvider client={client}>
              <ProjectSettingsSidebar projectRef="platform-core" />
              <ProjectDetail />
            </QueryClientProvider>,
          );
        });
      };
      const workspacesLink = () => container.querySelector("nav a[href$='/workspaces']");
      const summariesKey = [...queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: PROJECT_ID }), "summary"];

      await renderAt("configuration");
      await vi.waitFor(() => {
        expect(client.getQueryData(summariesKey)).toBeDefined();
        expect(workspacesLink() !== null).toBe(listed);
      });
      expect(api.listAllIssues).not.toHaveBeenCalled();

      await renderAt("workspaces");
      await vi.waitFor(() => {
        expect(api.listAllIssues).toHaveBeenCalledTimes(1);
      });
      // The index is pending: the summaries alone decide the entry, and nothing redirects yet.
      expect(workspacesLink() !== null).toBe(listed);
      expect(container.querySelector("[data-navigate]")).toBeNull();
      expect(api.listExecutionWorkspacesByIds).not.toHaveBeenCalled();

      await act(async () => {
        resolveIssues([]);
      });
      if (listed) {
        await vi.waitFor(() => {
          expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain(
            "execution:exec-ws-unlinked",
          );
        });
        expect(workspacesLink()).not.toBeNull();
        expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledTimes(1);
      } else {
        await vi.waitFor(() => {
          expect(container.querySelector("[data-navigate]")).not.toBeNull();
        });
        expect(workspacesLink()).toBeNull();
        expect(api.listExecutionWorkspacesByIds).not.toHaveBeenCalled();
      }
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
      expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    },
  );

  it("keeps the Workspaces view with a working Retry when the summaries request fails", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.pathname = "/ACME/projects/platform-core/workspaces";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaceSummaries.mockRejectedValue(new Error("boom"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    const retryButton = () =>
      Array.from(container.querySelectorAll("button")).find((el) => /retry|try again/i.test(el.textContent ?? ""));
    await vi.waitFor(() => {
      expect(retryButton()).toBeDefined();
    });
    expect(container.querySelector("[data-navigate]")).toBeNull();

    await act(async () => {
      retryButton()!.click();
    });
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps a pending summaries request when leaving Workspaces for a settings view that still probes, and reuses it on return", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    let signal: AbortSignal | undefined;
    let resolveSummaries: (summaries: unknown[]) => void = () => {};
    api.listExecutionWorkspaceSummaries.mockImplementation(
      (_companyId: string, _filters: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          signal = options?.signal;
          resolveSummaries = resolve;
        }),
    );
    const renderAt = async (view: string) => {
      route.pathname = `/ACME/projects/platform-core/${view}`;
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <ProjectSettingsSidebar projectRef="platform-core" />
            <ProjectDetail />
          </QueryClientProvider>,
        );
      });
    };

    await renderAt("workspaces");
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    });
    await renderAt("configuration");
    expect(signal?.aborted).toBe(false);

    await act(async () => {
      resolveSummaries([
        {
          id: "exec-ws-1",
          projectWorkspaceId: null,
          mode: "isolated_workspace",
          name: "worktree",
          status: "active",
          cwd: "/workspace/wt",
          branchName: "feat/wt",
          lastUsedAt: new Date("2026-04-02T00:00:00.000Z"),
        },
      ]);
    });
    await renderAt("workspaces");
    await vi.waitFor(() => {
      expect(api.listExecutionWorkspacesByIds).toHaveBeenCalledWith(
        COMPANY_ID,
        ["exec-ws-1"],
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(api.listExecutionWorkspaceSummaries).toHaveBeenCalledTimes(1);
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
  });
});
