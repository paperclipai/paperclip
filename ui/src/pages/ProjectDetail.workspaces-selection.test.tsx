// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionWorkspace, Issue, Project } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { ProjectDetail } from "./ProjectDetail";
import { ProjectSettingsSidebar } from "@/components/ProjectSettingsSidebar";
import { COMPANY_ID, makeProject, PROJECT_ID } from "@/test-support/project-detail-test-fixtures";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("ProjectDetail Workspaces full-record selection", () => {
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
    vi.unstubAllGlobals();
  });

  it("selects full-record ids from thousands of skipped summaries and linked tasks in O(N), without repeating selection on an unchanged render", async () => {
    const project = makeProject();
    route.pathname = "/ACME/projects/platform-core/workspaces";
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: true });
    api.getProject.mockResolvedValue(project);

    const SHARED_COUNT = 5_000;
    const MODE_READ_LIMIT = 2 * (SHARED_COUNT + 2);
    let modeReads = 0;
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
