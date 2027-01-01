// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { resetCoordinatorProjectVisitsForTests } from "@/lib/coordinator-recents";
import { CoordinatorSidebar } from "./CoordinatorSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
let seededPins: string[] | null = null;

function makeProject(id: string, urlKey: string, name: string, updatedAt: number): Project {
  return {
    id,
    companyId: COMPANY_ID,
    urlKey,
    goalId: null,
    goalIds: [],
    goals: [],
    name,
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
    archivedAt: null,
    createdAt: new Date(1_000),
    updatedAt: new Date(updatedAt),
  };
}

const mockProjects: Project[] = [
  makeProject("proj-alpha", "alpha", "Alpha Project", 4_500),
  makeProject("proj-beta", "beta", "Beta Project", 4_000),
];

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/api/sidebarPreferences", () => ({
  sidebarPreferencesApi: {
    getPinnedNavigation: () => Promise.resolve({ pins: seededPins, updatedAt: null }),
    updatePinnedNavigation: (_companyId: string, data: { pins: string[] }) =>
      Promise.resolve({ pins: data.pins, updatedAt: null }),
  },
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openNewProject: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, sidebarOpen: true, setSidebarOpen: vi.fn() }),
}));

vi.mock("@/hooks/useAgentChatNavigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAgentChatNavigation")>();
  return {
    ...actual,
    useAgentChatNavigation: () => ({
      companyId: COMPANY_ID,
      userId: USER_ID,
      agents: { data: [] },
      chats: { data: [] },
      session: { isSuccess: true },
    }),
  };
});

vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({
  useCoordinatorAttentionCount: () => 0,
}));

vi.mock("@/hooks/useInboxMineIssues", () => ({
  useInboxMinePrefetchHandlers: () => ({}),
}));

vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useRecentTasks", () => ({
  useRecentTasks: () => ({
    entries: [],
    hasMore: false,
    loadMore: vi.fn(),
    pinnedTasks: [],
    storageKey: `recent:${COMPANY_ID}:${USER_ID}`,
  }),
}));

vi.mock("@/hooks/useRecentTaskOpenWarmup", () => ({
  useRecentTaskOpenWarmup: () => {},
}));

vi.mock("@/hooks/useIssueNavigationPrefetch", () => ({
  useIssueNavigationPrefetch: () => ({}),
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotOutlet: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  PluginLauncherOutlet: () => null,
}));

vi.mock("./SidebarCompanyMenu", () => ({
  SidebarCompanyMenu: () => <div data-testid="company-menu">Paperclip</div>,
}));

describe("CoordinatorSidebar Projects active highlighting", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    notifyManager.setScheduler((callback) => callback());
    container = document.createElement("div");
    document.body.appendChild(container);
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
    seededPins = null;
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    document.body.innerHTML = "";
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
    vi.clearAllMocks();
    notifyManager.setScheduler(defaultScheduler);
  });

  function renderSidebar(initialPath: string) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), mockProjects);
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: USER_ID } });
    queryClient.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY_ID, USER_ID), {
      pins: seededPins,
      updatedAt: null,
    });
    root = createRoot(container);
    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[initialPath]}>
              <Routes>
                <Route path="/:companyPrefix/*" element={<CoordinatorSidebar />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
  }

  it("highlights Projects on /projects but not on project detail or sub-pages", () => {
    seededPins = ["/projects", `project:${COMPANY_ID}:proj-alpha`, `project:${COMPANY_ID}:proj-beta`];

    renderSidebar("/PAP/projects");
    expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/alpha/issues"]')?.getAttribute("aria-current")).toBeNull();
    expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/beta/issues"]')?.getAttribute("aria-current")).toBeNull();

    for (const path of ["/PAP/projects/alpha", "/PAP/projects/alpha/issues", "/PAP/projects/alpha/overview", "/PAP/projects/alpha/settings"]) {
      act(() => {
        root?.unmount();
      });
      root = null;
      renderSidebar(path);
      expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')?.getAttribute("aria-current"), path).toBeNull();
      expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/alpha/issues"]')?.getAttribute("aria-current"), path).toBe("page");
      expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/beta/issues"]')?.getAttribute("aria-current"), path).toBeNull();
    }
  });

  it("highlights only the recent project item and not pinned Projects on project sub-pages", () => {
    seededPins = ["/projects"];

    for (const path of ["/PAP/projects/alpha/issues", "/PAP/projects/alpha/overview"]) {
      act(() => {
        root?.unmount();
      });
      root = null;
      renderSidebar(path);
      expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')?.getAttribute("aria-current"), path).toBeNull();
      const recents = container.querySelector('[aria-label="Recents"]')!;
      expect(recents.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/alpha/issues"]')?.getAttribute("aria-current"), path).toBe("page");
    }
  });
});
