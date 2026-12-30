// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { ProjectDetail } from "./ProjectDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

const api = vi.hoisted(() => ({
  getProject: vi.fn(),
  listProjects: vi.fn(),
}));

const route = vi.hoisted(() => ({
  params: { companyPrefix: "ACME", projectId: "22222222-2222-4222-8222-222222222222" } as Record<string, string | undefined>,
  pathname: "/ACME/projects/22222222-2222-4222-8222-222222222222/issues",
  search: "?view=unread&q=hello",
  hash: "",
  navigate: vi.fn(),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    get: api.getProject,
    list: api.listProjects,
    update: vi.fn(),
  },
}));
vi.mock("@/api/issues", () => ({ issuesApi: { list: vi.fn(), listAll: vi.fn(), listCompact: vi.fn() } }));
vi.mock("@/api/budgets", () => ({ budgetsApi: { overview: vi.fn(), upsertPolicy: vi.fn() } }));
vi.mock("@/api/assets", () => ({ assetsApi: { uploadImage: vi.fn() } }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" }],
    selectedCompanyId: COMPANY_ID,
    setSelectedCompanyId: vi.fn(),
  }),
}));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ closePanel: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ loaded: true, enabled: true }),
}));
vi.mock("@/hooks/useResourceMemberships", () => ({
  isStarred: () => false,
  resourceMembershipState: () => "joined",
  useResourceMemberships: () => ({ data: [] }),
  useResourceMembershipMutation: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: () => null,
  PluginSlotOutlet: () => null,
  usePluginSlots: () => ({ slots: [], isLoading: false }),
}));
vi.mock("@/plugins/launchers", () => ({ PluginLauncherOutlet: () => null }));
vi.mock("@/components/CanonicalTasksView", () => ({
  CanonicalTasksView: () => <div data-canonical-tasks-view />,
  prefetchCanonicalProjectTasks: vi.fn(),
}));
vi.mock("@/components/PageSkeleton", () => ({
  PageSkeleton: () => <div data-page-skeleton />,
}));
vi.mock("@/lib/router", () => ({
  useParams: () => route.params,
  useNavigate: () => route.navigate,
  useLocation: () => ({ pathname: route.pathname, search: route.search, hash: route.hash }),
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
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "",
      effectiveLocalFolder: "",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    managedByPlugin: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe("ProjectDetail canonical slug redirect", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    route.params = { companyPrefix: "ACME", projectId: PROJECT_ID };
    route.pathname = `/ACME/projects/${PROJECT_ID}/issues`;
    route.search = "?view=unread&q=hello";
    route.hash = "";
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  it("preserves query parameters when redirecting a UUID project URL to its canonical slug", async () => {
    const project = makeProject();
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [project]);
    api.getProject.mockResolvedValue(project);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectDetail />
        </QueryClientProvider>,
      );
    });

    expect(route.navigate).toHaveBeenCalledWith("/projects/platform-core?view=unread&q=hello", { replace: true });
  });
});
