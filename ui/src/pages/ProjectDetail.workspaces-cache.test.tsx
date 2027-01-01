// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, Project, ProjectWorkspace } from "@paperclipai/shared";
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
  listCompactIssues: vi.fn(),
  listLabels: vi.fn(),
  listUserDirectory: vi.fn(),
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

const showAgentCreatedTasksState = vi.hoisted(() => ({ value: false }));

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
    selectedCompanyId: COMPANY_ID,
    setSelectedCompanyId: vi.fn(),
  }),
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

describe("ProjectDetail Tasks <-> Workspaces bounded issue cache reuse", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let createIssue: typeof import("../../storybook/fixtures/paperclipData").createIssue;

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    ({ createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
      "../../storybook/fixtures/paperclipData",
    ));
    route.params = { companyPrefix: "ACME", projectId: "platform-core", filter: "all" };
    route.pathname = "/ACME/projects/platform-core/issues/all";
    route.search = "";
    showAgentCreatedTasksState.value = false;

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
    vi.restoreAllMocks();
  });

  it("reuses the bounded project issues cache across Tasks <-> Workspaces with zero extra fetches", async () => {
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
    api.listCompactIssues.mockResolvedValue([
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

    // 1. Start on Tasks tab -> single bounded listCompact index fetch that seeds workspace issues cache.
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
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();

    // 2. Switch to Workspaces tab -> reuses warm workspace issues cache with 0 extra issue fetches.
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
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
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();

    // 3. Switch back to Tasks tab -> still fresh, 0 extra issue fetches.
    route.params = { companyPrefix: "ACME", projectId: "platform-core", filter: "all" };
    route.pathname = "/ACME/projects/platform-core/issues/all";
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
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();
  });

  it("avoids refetches when bouncing between Tasks and Workspaces tabs within staleTime", async () => {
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
    api.listCompactIssues.mockResolvedValue([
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
    ]);

    // 1. Tasks tab fetches bounded listCompact index (includes agent-created tasks, seeds workspace cache).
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
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();

    // 2. Switch to Workspaces tab -> reuses seeded cache (zero extra issue fetches).
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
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
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();

    // 3. Bounce Tasks -> Workspaces within staleTime -> 0 additional fetches.
    route.params = { companyPrefix: "ACME", projectId: "platform-core", filter: "all" };
    route.pathname = "/ACME/projects/platform-core/issues/all";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    route.params = { companyPrefix: "ACME", projectId: "platform-core" };
    route.pathname = "/ACME/projects/platform-core/workspaces";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    expect(api.listCompactIssues).toHaveBeenCalledTimes(1);
    expect(api.listAllIssues).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();
  });
});
