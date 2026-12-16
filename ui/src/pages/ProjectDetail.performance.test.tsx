// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionWorkspace, Issue, Project, ProjectWorkspace } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { createPageLoadRecorder, type PageLoadMeasurement } from "@/lib/browser-tracing/page-load-recorder";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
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
  },
}));
vi.mock("@/api/execution-workspaces", () => ({
  executionWorkspacesApi: {
    list: api.listExecutionWorkspaces,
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
const showAgentCreatedTasksState = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({
  useShowAgentCreatedTasks: () => showAgentCreatedTasksState.value,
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
  IssuesList: ({ issues, isLoading }: { issues: Issue[]; isLoading?: boolean }) => (
    <div data-issues-list data-loading={String(Boolean(isLoading))}>
      {issues.map((issue) => (
        <span key={issue.id} data-project-issue>{issue.title}</span>
      ))}
    </div>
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
    showAgentCreatedTasksState.value = false;

    const never = () => new Promise<never>(() => {});
    api.getProject.mockImplementation(never);
    api.listProjects.mockImplementation(never);
    api.listAllIssues.mockResolvedValue([]);
    api.listIssues.mockResolvedValue([]);
    api.listExecutionWorkspaces.mockResolvedValue([]);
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
    api.listAllIssues.mockResolvedValue([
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
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ projectId: PROJECT_ID }),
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
    expect(api.listAllIssues).not.toHaveBeenCalled();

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
    expect(api.listAllIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ projectId: duplicateProjectId }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("avoids duplicate issues?projectId and execution-workspaces?projectId fetches on the Tasks tab while keeping Workspaces tab visibility accurate", async () => {
    const project = makeProject();
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(project);
    api.listAllIssues.mockResolvedValue([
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

    // Primary workspace already proves the Workspaces tab belongs in the tab bar without extra Wave-2 fetches.
    expect(container.textContent).toContain("Workspaces");
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.budgetsOverview).not.toHaveBeenCalled();
  });

  it("discovers Workspaces tab for a workspace-less project independently of showAgentCreatedTasks=false", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    // Filtered Tasks query (showAgentCreatedTasks=false) omits the agent-created task:
    api.listAllIssues.mockResolvedValue([]);
    // Unfiltered workspace probe includes the agent-created task linked to exec-ws-1:
    api.listIssues.mockResolvedValue([
      createIssue({
        id: "issue-agent-isolated",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        createdByAgentId: "agent-1",
        executionWorkspaceId: "exec-ws-1",
        title: "Agent isolated sandbox task",
      }),
    ]);
    api.listExecutionWorkspaces.mockResolvedValue([
      {
        id: "exec-ws-1",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: null,
        mode: "cloud_sandbox",
        strategyType: "cloud_sandbox",
        name: "sandbox-1",
        status: "active",
        deliveryState: "unknown",
        cwd: "/workspace",
        repoUrl: null,
        baseRef: null,
        branchName: "feat/sandbox",
        providerType: "cloud_sandbox",
        providerRef: null,
        sourceIssueId: "issue-agent-isolated",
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
      expect(container.textContent).toContain("Workspaces");
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("starts projectIssuesQuery in parallel on a cold UUID route before projectsApi.get resolves", async () => {
    route.params = { companyPrefix: "ACME", projectId: PROJECT_ID };
    route.pathname = `/ACME/projects/${PROJECT_ID}/issues`;
    api.getProject.mockImplementation(() => new Promise<never>(() => {}));
    api.listAllIssues.mockResolvedValue([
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
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ projectId: PROJECT_ID }),
      expect.anything(),
    );
    // Must not eagerly probe execution workspaces or unfiltered issues before project metadata resolves.
    expect(api.listExecutionWorkspaces).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("does not fire an unpaginated issues scan on Configuration tab when discovering Workspaces tab", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaces.mockResolvedValue([
      {
        id: "exec-ws-config",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "worktree-1",
        status: "active",
        deliveryState: "unknown",
        cwd: "/workspace/wt-1",
        repoUrl: null,
        baseRef: null,
        branchName: "feat/worktree",
        providerType: "local_fs",
        providerRef: null,
        sourceIssueId: "issue-wt-1",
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
      expect(container.textContent).toContain("Workspaces");
    });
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

  it("reuses the bounded project issues cache across Tasks <-> Workspaces when showAgentCreatedTasks=true with zero unbounded list calls", async () => {
    showAgentCreatedTasksState.value = true;
    const secondaryWorkspace = makeWorkspace({
      id: "workspace-secondary",
      name: "secondary-checkout",
      isPrimary: false,
    });
    const project = makeProject({
      workspaces: [makeWorkspace(), secondaryWorkspace],
    });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(project);
    api.listAllIssues.mockResolvedValue([
      createIssue({
        id: "issue-secondary-agent",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        createdByAgentId: "agent-1",
        projectWorkspaceId: secondaryWorkspace.id,
        executionWorkspaceId: null,
        title: "Agent secondary task",
      }),
    ]);

    // 1. Start on Tasks tab with showAgentCreatedTasks=true -> single bounded listAll fetch.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Agent secondary task");
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();

    // 2. Switch to Workspaces tab -> reuses warm [..., true] cache with 0 extra issue fetches.
    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain(`project:${secondaryWorkspace.id}`);
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();

    // 3. Switch back to Tasks tab -> still fresh, 0 extra issue fetches.
    route.pathname = "/ACME/projects/platform-core/issues";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Agent secondary task");
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("uses bounded listAll (never unbounded list) on Workspaces when showAgentCreatedTasks=false and avoids refetches when bouncing between tabs", async () => {
    showAgentCreatedTasksState.value = false;
    const secondaryWorkspace = makeWorkspace({
      id: "workspace-secondary",
      name: "secondary-checkout",
      isPrimary: false,
    });
    const project = makeProject({
      workspaces: [makeWorkspace(), secondaryWorkspace],
    });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(project);
    api.listAllIssues.mockImplementation(async (_companyId, filters) => {
      if (filters.includeAgentCreatedTasks === false) {
        return [
          createIssue({
            id: "issue-human",
            companyId: COMPANY_ID,
            projectId: PROJECT_ID,
            title: "Human task",
          }),
        ];
      }
      return [
        createIssue({
          id: "issue-human",
          companyId: COMPANY_ID,
          projectId: PROJECT_ID,
          title: "Human task",
        }),
        createIssue({
          id: "issue-agent-secondary",
          companyId: COMPANY_ID,
          projectId: PROJECT_ID,
          createdByAgentId: "agent-1",
          projectWorkspaceId: secondaryWorkspace.id,
          executionWorkspaceId: null,
          title: "Agent secondary task",
        }),
      ];
    });

    // 1. Tasks tab fetches filtered bounded listAll.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Human task");
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();

    // 2. Switch to Workspaces tab -> fetches unfiltered bounded listAll (never unbounded list).
    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-project-workspaces]")?.textContent).toContain(`project:${secondaryWorkspace.id}`);
    });
    expect(api.listAllIssues).toHaveBeenCalledTimes(2);
    expect(api.listIssues).not.toHaveBeenCalled();

    // 3. Bounce Tasks -> Workspaces within staleTime -> 0 additional fetches.
    route.pathname = "/ACME/projects/platform-core/issues";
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
    expect(api.listAllIssues).toHaveBeenCalledTimes(2);
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("does not show a false-positive Workspaces tab for a default shared execution workspace whose projectWorkspaceId falls back to the issue", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/configuration";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listExecutionWorkspaces.mockResolvedValue([
      {
        id: "exec-shared-null-ws",
        companyId: COMPANY_ID,
        projectId: PROJECT_ID,
        projectWorkspaceId: null,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "default-shared",
        status: "active",
        deliveryState: "unknown",
        cwd: "/workspace",
        repoUrl: null,
        baseRef: null,
        branchName: null,
        providerType: "local_fs",
        providerRef: null,
        sourceIssueId: "issue-shared-1",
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
      expect(api.listExecutionWorkspaces).toHaveBeenCalledTimes(1);
    });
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
    api.listExecutionWorkspaces.mockResolvedValue(matchLast.items);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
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
        queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: PROJECT_ID }),
        noMatch.items,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).not.toContain("Workspaces");
    });
    expect(noMatch.getStatusReads()).toBe(COUNT);
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("skips the duplicate unfiltered issues probe on a workspace-less project when it has zero execution workspaces", async () => {
    const bareProject = makeProject({ workspaces: [], primaryWorkspace: null });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [bareProject]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(bareProject);
    api.listAllIssues.mockResolvedValue([
      createIssue({ id: "issue-plain", companyId: COMPANY_ID, projectId: PROJECT_ID, title: "Plain project task" }),
    ]);
    api.listExecutionWorkspaces.mockResolvedValue([]);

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
    expect(api.listAllIssues).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Workspaces");
  });

  it("finishes page.load with readySignal=content once the active tab content loads while background queries remain pending", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    let frames: Array<() => void> = [];
    const ended: PageLoadMeasurement[] = [];
    const recorder = createPageLoadRecorder({
      now: () => now,
      requestFrame: (cb) => frames.push(cb),
      cancelFrame: () => { frames = []; },
      setTimer: () => 0,
      clearTimer: () => {},
      isDocumentHidden: () => false,
      hasPendingPrimaryData: () => true,
      readGates: readPageContentGates,
    });
    recorder.attachSink({ begin: () => {}, end: (m) => ended.push(m) });
    recorder.begin({ routeTemplate: "/:companyPrefix/projects/:projectId/issues", loadType: "client", startTime: 0 });

    const project = makeProject();
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    api.listAllIssues.mockResolvedValue([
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
    for (let i = 0; i < 3; i++) {
      const due = frames;
      frames = [];
      for (const cb of due) cb();
    }

    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      outcome: "ready",
      readySignal: "content",
      routeTemplate: "/:companyPrefix/projects/:projectId/issues",
    });
  });
});
