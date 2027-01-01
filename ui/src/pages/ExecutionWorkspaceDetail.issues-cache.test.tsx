// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionWorkspaceDetail } from "./ExecutionWorkspaceDetail";

const state = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  listWorkspaceOperations: vi.fn(),
  getProject: vi.fn(),
  listIssues: vi.fn(),
  listCompactIssues: vi.fn(),
  listAgents: vi.fn(),
  listLiveRuns: vi.fn(),
  listRoutines: vi.fn(),
  pluginSlots: [] as Array<{ pluginKey: string; id: string; displayName: string; order?: number }>,
  pluginSlotsLoading: false,
  workspaceIsolationControlsVisible: true,
  usePageContentReady: vi.fn(),
}));

vi.mock("@/lib/router", async () => {
  const router = await import("react-router-dom");
  return {
    Link: router.Link,
    Navigate: router.Navigate,
    useLocation: router.useLocation,
    useNavigate: router.useNavigate,
    useParams: router.useParams,
  };
});

vi.mock("../api/execution-workspaces", () => ({
  executionWorkspacesApi: {
    get: state.getWorkspace,
    listWorkspaceOperations: state.listWorkspaceOperations,
    update: vi.fn(),
    controlRuntimeCommands: vi.fn(),
  },
}));

vi.mock("../api/projects", () => ({
  projectsApi: {
    get: state.getProject,
  },
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    get: vi.fn(),
    list: state.listIssues,
    listCompact: state.listCompactIssues,
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: state.listAgents,
  },
}));

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: state.listLiveRuns,
  },
}));

vi.mock("../api/routines", () => ({
  routinesApi: {
    list: state.listRoutines,
  },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({
  useWorkspaceIsolationControls: () => ({ visible: state.workspaceIsolationControlsVisible, loaded: true }),
}));

vi.mock("../hooks/useManagedSandboxOnly", () => ({
  useManagedSandboxOnly: () => false,
}));

vi.mock("../hooks/useUpdateIssueMutation", () => ({
  useUpdateIssueMutation: () => ({ mutate: vi.fn() }),
}));

vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({
  useRecordRoutineRunInRecents: () => vi.fn(),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: () => null,
  PluginSlotOutlet: () => null,
  usePluginSlots: () => ({ slots: state.pluginSlots, isLoading: state.pluginSlotsLoading, errorMessage: null }),
}));


vi.mock("../components/ExecutionWorkspaceCloseDialog", () => ({
  ExecutionWorkspaceCloseDialog: () => null,
}));

vi.mock("../components/TaskCollection", () => ({
  TaskCollection: ({ issues }: { issues: Array<{ id: string; title: string }> }) => (
    <div data-testid="workspace-issues-list">
      {issues.map((issue) => (
        <div key={issue.id}>{issue.title}</div>
      ))}
    </div>
  ),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const workspaceFixture = {
  id: "ws-1",
  companyId: "company-1",
  projectId: "proj-1",
  projectWorkspaceId: null,
  sourceIssueId: null,
  derivedFromExecutionWorkspaceId: null,
  name: "Primary workspace",
  mode: "shared_workspace",
  strategyType: "project_primary",
  status: "active",
  cwd: "/workspace",
  branchName: "main",
  baseRef: "main",
  repoUrl: null,
  providerType: "local_fs",
  providerRef: null,
  config: null,
  metadata: null,
  runtimeServices: [],
  cleanupEligibleAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("ExecutionWorkspaceDetail linkedIssues cache and readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    state.getWorkspace.mockReset();
    state.listWorkspaceOperations.mockReset();
    state.getProject.mockReset();
    state.listIssues.mockReset();
    state.listCompactIssues.mockReset();
    state.listAgents.mockReset();
    state.listLiveRuns.mockReset();
    state.listRoutines.mockReset();
    state.pluginSlots = [];
    state.pluginSlotsLoading = false;
    state.workspaceIsolationControlsVisible = true;
    state.usePageContentReady.mockReset();
    state.listWorkspaceOperations.mockResolvedValue([]);
    state.listRoutines.mockResolvedValue([]);
    state.getProject.mockResolvedValue({
      id: "proj-1",
      companyId: "company-1",
      name: "Core",
      urlKey: "core",
      workspaces: [],
      executionWorkspacePolicy: null,
    });
    state.listAgents.mockResolvedValue([]);
    state.listLiveRuns.mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("wires usePageContentReady, forwards AbortSignal on full linkedIssues list, and suppresses refetch on remount", async () => {
    state.getWorkspace.mockResolvedValue(workspaceFixture);
    const linkedRequest = deferred<Array<Record<string, unknown>>>();
    state.listIssues.mockReturnValue(linkedRequest.promise);

    const renderPage = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/execution-workspaces/ws-1/issues"]}>
          <Routes>
            <Route path="/execution-workspaces/:workspaceId/:tab" element={<ExecutionWorkspaceDetail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPage());
    });

    await vi.waitFor(() => {
      expect(state.listIssues).toHaveBeenCalledTimes(1);
    });
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: true });

    await act(async () => {
      linkedRequest.resolve([{ id: "issue-1", title: "Workspace task #1", status: "todo", displayStatus: "todo" }]);
      await linkedRequest.promise;
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Workspace task #1");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    expect(state.listCompactIssues).not.toHaveBeenCalled();
    expect(state.listIssues).toHaveBeenCalledWith(
      "company-1",
      { executionWorkspaceId: "ws-1" },
      { signal: expect.any(AbortSignal) },
    );

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    await act(async () => {
      root.render(renderPage());
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Workspace task #1");
    });

    expect(state.listIssues).toHaveBeenCalledTimes(1);
  });

  it("holds usePageContentReady until runtime_logs operations settle", async () => {
    state.getWorkspace.mockResolvedValue(workspaceFixture);
    state.listIssues.mockResolvedValue([]);
    const opsRequest = deferred<Array<Record<string, unknown>>>();
    state.listWorkspaceOperations.mockReturnValue(opsRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/execution-workspaces/ws-1/runtime-logs"]}>
            <Routes>
              <Route path="/execution-workspaces/:workspaceId/:tab" element={<ExecutionWorkspaceDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Loading workspace operations");
    });
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      opsRequest.resolve([]);
      await opsRequest.promise;
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("holds usePageContentReady on routines tab until workspace routines settle", async () => {
    state.getWorkspace.mockResolvedValue(workspaceFixture);
    state.listIssues.mockResolvedValue([]);
    const routinesRequest = deferred<Array<Record<string, unknown>>>();
    state.listRoutines.mockReturnValue(routinesRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/execution-workspaces/ws-1/routines"]}>
            <Routes>
              <Route path="/execution-workspaces/:workspaceId/:tab" element={<ExecutionWorkspaceDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(state.listRoutines).toHaveBeenCalledTimes(1);
    });
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      routinesRequest.resolve([]);
      await routinesRequest.promise;
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("holds usePageContentReady on plugin tab while plugin slots are loading even with a matching contribution", async () => {
    state.getWorkspace.mockResolvedValue(workspaceFixture);
    state.listIssues.mockResolvedValue([]);
    state.pluginSlots = [{ pluginKey: "demo", id: "panel", displayName: "Demo Panel" }];
    state.pluginSlotsLoading = true;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/execution-workspaces/ws-1?tab=plugin:demo:panel"]}>
            <Routes>
              <Route path="/execution-workspaces/:workspaceId" element={<ExecutionWorkspaceDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    });
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: true });
  });

  it("holds usePageContentReady on services tab until projectQuery settles", async () => {
    state.getWorkspace.mockResolvedValue(workspaceFixture);
    state.listIssues.mockResolvedValue([]);
    const projectRequest = deferred<Record<string, unknown>>();
    state.getProject.mockReturnValue(projectRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/execution-workspaces/ws-1/services"]}>
            <Routes>
              <Route path="/execution-workspaces/:workspaceId/:tab" element={<ExecutionWorkspaceDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(state.getProject).toHaveBeenCalledTimes(1);
    });
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      projectRequest.resolve({
        id: "proj-1",
        companyId: "company-1",
        name: "Core",
        urlKey: "core",
        workspaces: [],
        executionWorkspacePolicy: null,
      });
      await projectRequest.promise;
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("shows Close workspace and Retry close in the header when isolation controls hide the Configuration tab", async () => {
    state.workspaceIsolationControlsVisible = false;
    state.getWorkspace.mockResolvedValue({ ...workspaceFixture, status: "cleanup_failed" });
    state.listIssues.mockResolvedValue([]);
    state.getProject.mockResolvedValue({
      id: "proj-1",
      companyId: "company-1",
      name: "Core",
      urlKey: "core",
      workspaces: [],
      executionWorkspacePolicy: null,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/execution-workspaces/ws-1/issues"]}>
            <Routes>
              <Route path="/execution-workspaces/:workspaceId/:tab" element={<ExecutionWorkspaceDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Retry close");
    });
  });
});
