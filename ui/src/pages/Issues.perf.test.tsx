// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Issues } from "./Issues";

const issuesListCompactMock = vi.hoisted(() => vi.fn());
const agentsListMock = vi.hoisted(() => vi.fn());
const liveRunsMock = vi.hoisted(() => vi.fn());
const pageContentReadyMock = vi.hoisted(() => vi.fn());
const navState = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  search: "",
  combinedInboxTasksEnabled: false,
  userId: "user-1" as string | null,
  identitySettled: true,
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    listCompact: issuesListCompactMock,
  },
}));
vi.mock("../api/agents", () => ({
  agentsApi: {
    list: agentsListMock,
  },
}));
vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: liveRunsMock,
  },
}));
vi.mock("@/lib/company-projects-query", () => ({
  companyProjectsQuery: (companyId: string) => ({
    queryKey: ["projects", companyId],
    queryFn: async () => [],
  }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: navState.selectedCompanyId }),
}));
vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));
vi.mock("../context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));
vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));
vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true }),
}));
vi.mock("../hooks/useCombinedInboxTasksEnabled", () => ({
  useCombinedInboxTasksEnabled: () => ({ enabled: navState.combinedInboxTasksEnabled }),
}));
vi.mock("../hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({
    enabled: false,
    userId: navState.userId,
    loaded: navState.identitySettled,
  }),
}));
vi.mock("../hooks/useShowAgentCreatedTasks", () => ({
  useShowAgentCreatedTasks: () => true,
}));
vi.mock("../hooks/useTaskArchiveAction", () => ({
  useTaskArchiveAction: () => () => null,
}));
vi.mock("../hooks/useUpdateIssueMutation", () => ({
  useUpdateIssueMutation: () => ({ mutate: vi.fn() }),
}));
vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean) => pageContentReadyMock(ready),
}));
vi.mock("../hooks/useInboxBadge", () => ({
  useInboxBadge: () => ({ inbox: 0 }),
}));
vi.mock("@/hooks/useSharedPolling", () => ({
  useSharedPollingQuery: () => ({ enabled: false, refetchInterval: false }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("../components/IssuesList", () => ({
  IssuesList: ({ issues, isLoading }: { issues: Array<{ id: string; title: string }>; isLoading?: boolean }) => (
    <div data-testid="issues-list" data-loading={String(Boolean(isLoading))}>
      {issues.map((issue) => issue.title).join(",")}
    </div>
  ),
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/issues", search: navState.search, hash: "" }),
  useNavigate: () => vi.fn(),
  useSearchParams: () => [new URLSearchParams(navState.search), vi.fn()],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Issues page index query cache reuse", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    onlineManager.setOnline(true);
    navState.selectedCompanyId = "company-1";
    navState.search = "";
    navState.combinedInboxTasksEnabled = false;
    navState.userId = "user-1";
    navState.identitySettled = true;
    pageContentReadyMock.mockReset();
    issuesListCompactMock.mockReset();
    issuesListCompactMock.mockResolvedValue([
      { id: "issue-1", companyId: "company-1", title: "Task 1", status: "in_progress", updatedAt: "2026-10-26T10:00:00Z" },
    ]);
    agentsListMock.mockResolvedValue([]);
    liveRunsMock.mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("reuses fresh view=index cache across remounts and window focus without duplicate fetches", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(issuesListCompactMock).toHaveBeenCalledTimes(1));

    // Simulate switching away and back (e.g. List -> Board / view toggle remount) within staleTime.
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(issuesListCompactMock).toHaveBeenCalledTimes(1);
  });

  it("keeps same-company rows with an updating indicator during uncached filter switches and reuses cached filters", async () => {
    let resolveFiltered!: (rows: Array<Record<string, unknown>>) => void;
    const filteredPromise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveFiltered = resolve;
    });

    issuesListCompactMock.mockImplementation((_companyId: string, params: { originKind?: string }) => {
      if (params.originKind === "routine_execution") return filteredPromise;
      return Promise.resolve([
        { id: "issue-1", companyId: "company-1", title: "All Task", status: "in_progress", updatedAt: "2026-10-26T10:00:00Z" },
      ]);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("All Task");
      expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(true);
    });

    navState.search = "?originKind=routine_execution";
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      const updatingStatus = container.querySelector('[data-testid="issues-filter-updating"]');
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("All Task");
      expect(container.querySelector('[data-testid="issues-list"]')?.getAttribute("data-loading")).toBe("false");
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(updatingStatus).not.toBeNull();
      expect(updatingStatus?.closest('[aria-busy="true"]')).toBeNull();
      expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(true);
    });

    await act(async () => {
      resolveFiltered([
        { id: "issue-2", companyId: "company-1", title: "Routine Task", status: "todo", updatedAt: "2026-10-26T11:00:00Z" },
      ]);
      await filteredPromise;
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("Routine Task");
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[data-testid="issues-filter-updating"]')).toBeNull();
    });

    navState.search = "";
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("All Task");
    });
    expect(issuesListCompactMock).toHaveBeenCalledTimes(2);
  });

  it("clears placeholder rows immediately when switching companies", async () => {
    let resolveCompany2!: (rows: Array<Record<string, unknown>>) => void;
    const company2Promise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveCompany2 = resolve;
    });

    issuesListCompactMock.mockImplementation((companyId: string) => {
      if (companyId === "company-2") return company2Promise;
      return Promise.resolve([
        { id: "issue-1", companyId: "company-1", title: "Company One Task", status: "todo", updatedAt: "2026-10-26T10:00:00Z" },
      ]);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("Company One Task");
    });

    navState.selectedCompanyId = "company-2";
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("");
      expect(container.querySelector('[data-testid="issues-list"]')?.getAttribute("data-loading")).toBe("true");
      expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(false);
    });

    await act(async () => {
      resolveCompany2([
        { id: "issue-9", companyId: "company-2", title: "Company Two Task", status: "todo", updatedAt: "2026-10-26T12:00:00Z" },
      ]);
      await company2Promise;
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("Company Two Task");
      expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("renders error state and signals ready when a filter transition fails", async () => {
    issuesListCompactMock.mockImplementation((_companyId: string, params: { originKind?: string }) => {
      if (params.originKind === "routine_execution") return Promise.reject(new Error("filter failed"));
      return Promise.resolve([
        { id: "issue-1", companyId: "company-1", title: "All Task", status: "todo", updatedAt: "2026-10-26T10:00:00Z" },
      ]);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("All Task");
    });

    navState.search = "?originKind=routine_execution";
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("keeps the updating indicator and aria-busy when an uncached filter switch pauses offline", async () => {
    issuesListCompactMock.mockImplementation((_companyId: string, params: { originKind?: string }) => {
      if (params.originKind === "routine_execution") {
        return Promise.resolve([
          { id: "issue-2", companyId: "company-1", title: "Routine Task", status: "todo", updatedAt: "2026-10-26T11:00:00Z" },
        ]);
      }
      return Promise.resolve([
        { id: "issue-1", companyId: "company-1", title: "All Task", status: "in_progress", updatedAt: "2026-10-26T10:00:00Z" },
      ]);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("All Task");
    });

    await act(async () => {
      onlineManager.setOnline(false);
    });
    navState.search = "?originKind=routine_execution";
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      const updatingStatus = container.querySelector('[data-testid="issues-filter-updating"]');
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("All Task");
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(updatingStatus).not.toBeNull();
      expect(updatingStatus?.closest('[aria-busy="true"]')).toBeNull();
      expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(true);
    });
    expect(issuesListCompactMock).toHaveBeenCalledTimes(1);
  });

  it("settles archived view readiness for signed-out users and waits for signed-in archived queries", async () => {
    let resolveArchived!: (rows: Array<Record<string, unknown>>) => void;
    const archivedPromise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveArchived = resolve;
    });
    issuesListCompactMock.mockReturnValue(archivedPromise);

    navState.combinedInboxTasksEnabled = true;
    navState.search = "?view=archived";
    navState.userId = null;
    navState.identitySettled = false;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    expect(container.textContent).toContain("Loading archived tasks");
    expect(issuesListCompactMock).not.toHaveBeenCalled();
    expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(false);

    navState.identitySettled = true;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    expect(container.textContent).toContain("Sign in to view archived tasks.");
    expect(issuesListCompactMock).not.toHaveBeenCalled();
    expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(true);

    navState.userId = "user-1";
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(issuesListCompactMock).toHaveBeenCalledTimes(1);
    });
    expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      resolveArchived([
        { id: "issue-arch", companyId: "company-1", title: "Archived Task", status: "done", updatedAt: "2026-10-26T10:00:00Z" },
      ]);
      await archivedPromise;
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')?.textContent).toBe("Archived Task");
      expect(pageContentReadyMock.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });
});
