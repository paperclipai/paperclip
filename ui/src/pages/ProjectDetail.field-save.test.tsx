// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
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
  updateProject: vi.fn(),
  pushToast: vi.fn(),
}));

const route = vi.hoisted(() => ({
  params: { companyPrefix: "ACME", projectId: "platform-core", tab: "configuration" } as Record<string, string | undefined>,
  pathname: "/ACME/projects/platform-core/configuration",
  search: "",
  navigate: vi.fn(),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    get: api.getProject,
    list: api.listProjects,
    update: api.updateProject,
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
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: api.pushToast }) }));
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
vi.mock("@/components/SummarySlotCard", () => ({ SummarySlotCard: () => null }));
vi.mock("@/components/ProjectProperties", () => ({
  ProjectProperties: ({ onFieldUpdate }: { onFieldUpdate?: (field: string, data: Record<string, unknown>) => void }) => (
    <div>
      <button type="button" data-save-env onClick={() => onFieldUpdate?.("env", { env: { FONTAWESOME_AUTH_TOKEN: "plain" } })}>
        Save env
      </button>
      <button type="button" data-save-name onClick={() => onFieldUpdate?.("name", { name: "Renamed Platform" })}>
        Save name
      </button>
    </div>
  ),
}));
vi.mock("@/components/ProjectWorkspacesContent", () => ({
  ProjectWorkspacesContent: () => <div data-project-workspaces />,
}));
vi.mock("@/components/IssuesList", () => ({
  IssuesList: () => <div data-issues-list />,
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

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("ProjectDetail field autosave", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    api.getProject.mockResolvedValue(makeProject());
    api.listProjects.mockResolvedValue([makeProject()]);
    api.listAllIssues.mockResolvedValue([]);
    api.listIssues.mockResolvedValue([]);
    api.listExecutionWorkspaces.mockResolvedValue([]);
    api.listExecutionWorkspaceSummaries.mockResolvedValue([]);
    api.listAgents.mockResolvedValue([]);
    api.liveRuns.mockResolvedValue([]);
    api.experimentalSettings.mockResolvedValue({ enableIsolatedWorkspaces: false });
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

  it("reports a rejected save in a toast instead of leaving an unhandled rejection", async () => {
    const message = "Strict secret mode requires secret references for sensitive key: FONTAWESOME_AUTH_TOKEN";
    api.updateProject.mockRejectedValue(new ApiError(message, 422, { error: message }));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <QueryClientProvider client={queryClient}>
            <ProjectDetail />
          </QueryClientProvider>,
        );
      });
      await flush();

      const save = container.querySelector<HTMLButtonElement>("[data-save-env]");
      expect(save).not.toBeNull();
      await act(async () => {
        save?.click();
      });
      await flush();

      expect(api.updateProject).toHaveBeenCalledWith(
        PROJECT_ID,
        { env: { FONTAWESOME_AUTH_TOKEN: "plain" } },
        COMPANY_ID,
      );
      expect(api.pushToast).toHaveBeenCalledWith({ title: "Couldn't save project", body: message, tone: "error" });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("renames a project on save and replaces the route slug without losing the settings tab", async () => {
    const renamedProject: Project = {
      ...makeProject(),
      name: "Renamed Platform",
      urlKey: "renamed-platform",
      updatedAt: new Date("2026-04-01T00:05:00.000Z"),
    };
    api.updateProject.mockResolvedValue(renamedProject);

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });
    await flush();

    const saveName = container.querySelector<HTMLButtonElement>("[data-save-name]");
    expect(saveName).not.toBeNull();
    await act(async () => {
      saveName?.click();
    });
    await flush();

    expect(api.updateProject).toHaveBeenCalledTimes(1);
    expect(api.updateProject).toHaveBeenCalledWith(
      PROJECT_ID,
      { name: "Renamed Platform" },
      COMPANY_ID,
    );
    expect(route.navigate).toHaveBeenCalledWith("/projects/renamed-platform/configuration", { replace: true });
    expect(api.pushToast).not.toHaveBeenCalled();
  });
});
