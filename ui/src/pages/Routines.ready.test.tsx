// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutineListItem } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { Routines } from "./Routines";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  streamlinedUiEnabled: true,
  listRoutines: vi.fn(),
  listFolders: vi.fn(),
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  listUsers: vi.fn(),
  listIssues: vi.fn(),
  listLiveRuns: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/lib/router", async () => {
  const router = await import("react-router-dom");
  return {
    Link: router.Link,
    Navigate: router.Navigate,
    useLocation: router.useLocation,
    useNavigate: router.useNavigate,
    useSearchParams: router.useSearchParams,
  };
});

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: state.selectedCompanyId,
    selectedCompany: state.selectedCompanyId
      ? { id: state.selectedCompanyId, issuePrefix: "OPS", name: "Ops" }
      : null,
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: state.streamlinedUiEnabled }),
}));

vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({
  useRecordRoutineRunInRecents: () => vi.fn(),
}));

vi.mock("../hooks/useUpdateIssueMutation", () => ({
  useUpdateIssueMutation: () => ({ mutate: vi.fn() }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

vi.mock("../components/routine-page/RoutineCreateDialog", () => ({
  RoutineCreateDialog: () => null,
}));

vi.mock("../components/RoutineRunVariablesDialog", () => ({
  RoutineRunVariablesDialog: () => null,
}));

vi.mock("../api/routines", () => ({
  routinesApi: {
    list: state.listRoutines,
    update: vi.fn(),
    run: vi.fn(),
  },
}));

vi.mock("../api/folders", () => ({
  foldersApi: {
    list: state.listFolders,
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    moveItem: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: state.listAgents,
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: state.listProjects,
  },
}));

vi.mock("../api/access", () => ({
  accessApi: {
    listUserDirectory: state.listUsers,
  },
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    list: state.listIssues,
  },
}));

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: state.listLiveRuns,
  },
}));

vi.mock("../components/PageTabBar", () => ({
  PageTabBar: () => null,
}));

vi.mock("../components/TaskCollection", () => ({
  TaskCollection: ({ isLoading, issues }: { isLoading?: boolean; issues: Array<{ title: string }> }) => (
    <div data-testid="issues-list" data-loading={String(Boolean(isLoading))}>
      {issues.map((issue) => issue.title).join(",")}
    </div>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const routineFixture = {
  id: "routine-1",
  companyId: "company-1",
  title: "Nightly health sweep",
  description: null,
  status: "active",
  originKind: "user",
  folderId: null,
  projectId: null,
  assigneeAgentId: "agent-1",
  priority: "medium",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  variables: [],
  triggers: [],
  lastRun: null,
  createdByUserId: null,
  updatedByUserId: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
} as unknown as RoutineListItem;

describe("Routines page content readiness and warm agents cache reuse", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    window.localStorage.clear();
    state.selectedCompanyId = "company-1";
    state.streamlinedUiEnabled = true;
    state.listRoutines.mockReset();
    state.listFolders.mockReset().mockReturnValue(new Promise(() => {}));
    state.listAgents.mockReset().mockReturnValue(new Promise(() => {}));
    state.listProjects.mockReset().mockReturnValue(new Promise(() => {}));
    state.listUsers.mockReset().mockReturnValue(new Promise(() => {}));
    state.listIssues.mockReset().mockReturnValue(new Promise(() => {}));
    state.listLiveRuns.mockReset().mockReturnValue(new Promise(() => {}));
    state.usePageContentReady.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("signals ready as soon as routines and folders settle even while agents, projects, and directory stay pending", async () => {
    const routinesRequest = deferred<RoutineListItem[]>();
    state.listRoutines.mockReturnValue(routinesRequest.promise);
    state.listFolders.mockResolvedValue({ folders: [], unfiledCount: 1 });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/routines"]}>
            <Routines />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady).toHaveBeenCalled();
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: true });

    await act(async () => {
      routinesRequest.resolve([routineFixture]);
      await routinesRequest.promise;
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Nightly health sweep");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("signals ready when the routines query settles in an error state", async () => {
    state.listRoutines.mockRejectedValue(new Error("routines unavailable"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/routines"]}>
            <Routines />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("disables the readiness gate when no company is selected", async () => {
    state.selectedCompanyId = null;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/routines"]}>
            <Routines />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: false });
  });

  it("reuses warm agents cache on mount without refetching", async () => {
    state.listRoutines.mockResolvedValue([routineFixture]);
    state.listFolders.mockResolvedValue({ folders: [], unfiledCount: 1 });
    queryClient.setQueryData(queryKeys.agents.list("company-1"), [
      { id: "agent-1", name: "Ada", companyId: "company-1" },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/routines"]}>
            <Routines />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Nightly health sweep");
    });

    expect(state.listAgents).toHaveBeenCalledTimes(0);
    const cachedAgentsQuery = queryClient.getQueryCache().find({
      queryKey: queryKeys.agents.list("company-1"),
    });
    expect((cachedAgentsQuery?.options as { staleTime?: number })?.staleTime).toBe(60_000);
    expect((cachedAgentsQuery?.options as { refetchOnWindowFocus?: boolean })?.refetchOnWindowFocus).toBe(false);
  });

  it("waits for recentRunsReady on the legacy runs tab when streamlined UI is disabled", async () => {
    state.streamlinedUiEnabled = false;
    state.listRoutines.mockResolvedValue([routineFixture]);
    const recentRunsRequest = deferred<Array<{ id: string; title: string }>>();
    state.listIssues.mockReturnValue(recentRunsRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/routines?tab=runs"]}>
            <Routines />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="issues-list"]')).not.toBeNull();
    });
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: true });

    await act(async () => {
      recentRunsRequest.resolve([{ id: "issue-run-1", title: "Routine run #1" }]);
      await recentRunsRequest.promise;
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Routine run #1");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("disables the readiness gate while redirecting legacy runs tab under streamlined UI", async () => {
    state.streamlinedUiEnabled = true;
    state.listRoutines.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/routines?tab=runs"]}>
            <Routes>
              <Route path="/routines" element={<Routines />} />
              <Route path="*" element={<div data-testid="redirected" />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady).toHaveBeenCalled();
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: false });
    expect(container.querySelector('[data-testid="redirected"]')).not.toBeNull();
  });

  it("forwards AbortSignal and reuses warm recentRuns cache across remounts", async () => {
    state.streamlinedUiEnabled = false;
    state.listRoutines.mockResolvedValue([routineFixture]);
    state.listIssues.mockResolvedValue([{ id: "issue-run-1", title: "Routine run #1" }]);

    const renderRuns = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/routines?tab=runs"]}>
          <Routines />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderRuns());
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Routine run #1");
    });

    expect(state.listIssues).toHaveBeenCalledTimes(1);
    expect(state.listIssues).toHaveBeenCalledWith(
      "company-1",
      { originKind: "routine_execution" },
      { signal: expect.any(AbortSignal) },
    );

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    await act(async () => {
      root.render(renderRuns());
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Routine run #1");
    });

    expect(state.listIssues).toHaveBeenCalledTimes(1);
  });
});
