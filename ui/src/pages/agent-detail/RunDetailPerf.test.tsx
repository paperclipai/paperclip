// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, HeartbeatRun, HeartbeatRunEvent } from "@paperclipai/shared";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { ToastProvider } from "@/context/ToastContext";
import { PanelProvider } from "@/context/PanelContext";
import { agentDetailQueryKey, fetchAgentDetailWithAliases } from "@/lib/agent-detail-query";
import { useAgentLifecycleStatus } from "@/components/AgentLifecycleStatus";
import { LogViewer } from "@/components/run-log/LogViewer";
import { RunDetail } from "@/pages/AgentDetail";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

const mockHeartbeatsApi = vi.hoisted(() => ({
  get: vi.fn(),
  events: vi.fn(),
  log: vi.fn(),
  workspaceOperations: vi.fn(),
  providerTraceMetadata: vi.fn(),
}));

const mockActivityApi = vi.hoisted(() => ({
  issuesForRun: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  getCurrentBoardAccess: vi.fn(),
  listUserDirectory: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
  getGeneral: vi.fn(),
}));

const mockToolsApi = vi.hoisted(() => ({
  getRunDecisionLookup: vi.fn(),
}));

const streamState = vi.hoisted(() => ({ healthy: true, epoch: 0 }));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: mockHeartbeatsApi,
}));

vi.mock("@/api/activity", () => ({
  activityApi: mockActivityApi,
}));

vi.mock("@/api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/access")>();
  return {
    ...actual,
    accessApi: mockAccessApi,
  };
});

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("@/api/tools", () => ({
  toolsApi: mockToolsApi,
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: [], errorMessage: null }),
  PluginSlotMount: () => null,
}));

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTranscriptLiveStream: () => ({ healthy: streamState.healthy, epoch: streamState.epoch }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "CMP" },
    companies: [{ id: "company-1", issuePrefix: "CMP" }],
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    isMobile: false,
  }),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000099",
    name: "Run Agent",
    urlKey: "run-agent",
    status: "idle",
    pauseReason: null,
    pausedAt: null,
    lifecycleState: "ready",
    lifecycleVersion: 1,
    lifecycleError: null,
    ...overrides,
  } as Agent;
}

function makeRun(overrides: Partial<HeartbeatRun> = {}): HeartbeatRun {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "run-a",
    companyId: "company-1",
    agentId: "agent-1",
    invocationSource: "on_demand",
    triggerDetail: null,
    status: "succeeded",
    startedAt: now,
    finishedAt: "2026-01-01T00:01:00.000Z",
    error: null,
    wakeupRequestId: null,
    exitCode: 0,
    signal: null,
    usageJson: null,
    resultJson: null,
    sessionIdBefore: null,
    sessionIdAfter: null,
    logStore: null,
    logRef: null,
    logBytes: 0,
    logSha256: null,
    logCompressed: false,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    errorCode: null,
    externalRunId: null,
    contextSnapshot: null,
    responsibleUserId: "user-1",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as unknown as HeartbeatRun;
}

function makeEvent(runId: string, seq: number, message: string): HeartbeatRunEvent {
  return {
    id: seq,
    companyId: "company-1",
    runId,
    agentId: "agent-1",
    seq,
    eventType: "log",
    stream: "stdout",
    level: "info",
    color: null,
    message,
    payload: null,
    createdAt: "2026-01-01T00:00:05.000Z",
  } as unknown as HeartbeatRunEvent;
}

describe("RunDetail and LogViewer dedup & terminal run caching", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ConnectivityStore;
  let queryClient: QueryClient;

  beforeEach(() => {
    streamState.healthy = true;
    streamState.epoch = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    store = createConnectivityStore({
      probe: async () => ({ reachable: true, retryAfterMs: null }),
      browserOnline: true,
    });
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    mockHeartbeatsApi.get.mockImplementation(async (runId: string) => makeRun({ id: runId }));
    mockHeartbeatsApi.events.mockImplementation(async (runId: string) => [
      makeEvent(runId, 1, `event-for-${runId}`),
    ]);
    mockHeartbeatsApi.workspaceOperations.mockResolvedValue([]);
    mockHeartbeatsApi.providerTraceMetadata.mockResolvedValue([]);
    mockHeartbeatsApi.log.mockResolvedValue({
      runId: "run-a",
      store: "local_file",
      logRef: "runs/run-a.ndjson",
      content: "",
    });
    mockActivityApi.issuesForRun.mockResolvedValue([]);
    mockAccessApi.getCurrentBoardAccess.mockResolvedValue({
      userId: "user-1",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: ["company-1"],
      memberships: [],
    });
    mockAccessApi.listUserDirectory.mockResolvedValue({
      users: [{ principalId: "user-1", user: { name: "Alice", email: "alice@example.com" } }],
    });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enablePaperclipDeveloperMode: false,
    });
    mockInstanceSettingsApi.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
    });
    mockToolsApi.getRunDecisionLookup.mockResolvedValue({ decisions: [] });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    store.dispose();
    vi.clearAllMocks();
  });

  function renderTree(node: ReactNode) {
    return act(async () => {
      root.render(
        <MemoryRouter>
          <PanelProvider>
            <ToastProvider>
              <ConnectivityProvider store={store}>
                <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
              </ConnectivityProvider>
            </ToastProvider>
          </PanelProvider>
        </MemoryRouter>,
      );
    });
  }

  it("routes useAgentLifecycleStatus through fetchAgentDetailWithAliases, seeds alias keys, and skips window-focus refetch", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId });
    let resolveAgent!: (value: Agent) => void;
    mockAgentsApi.get.mockImplementationOnce(
      () => new Promise<Agent>((resolve) => { resolveAgent = resolve; }),
    );

    function LifecycleHarness() {
      const lifecycle = useAgentLifecycleStatus(agent);
      return <div data-state={lifecycle.data?.lifecycleState ?? ""} />;
    }

    await renderTree(<LifecycleHarness />);
    // Concurrent detail fetch by slug must coalesce with the in-flight lifecycle fetch.
    const coalescedDetail = fetchAgentDetailWithAliases(queryClient, agent.urlKey, companyId);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAgent({ ...agent, name: "Refreshed Agent" });
    });
    await expect(coalescedDetail).resolves.toMatchObject({ name: "Refreshed Agent" });
    await flushReact();

    // Alias keys (both UUID and slug) must be seeded by the lifecycle fetch.
    expect(queryClient.getQueryData(agentDetailQueryKey(agent.id, companyId))).toMatchObject({
      name: "Refreshed Agent",
    });
    expect(queryClient.getQueryData(agentDetailQueryKey(agent.urlKey, companyId))).toMatchObject({
      name: "Refreshed Agent",
    });

    // Window focus must not trigger an extra /api/agents/:id burst even if stale.
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: [...agentDetailQueryKey(agent.id, companyId).slice(0, 3), "lifecycle"],
        refetchType: "none",
      });
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
  });

  it("forwards AbortSignal options on heartbeatsApi.get, workspaceOperations, and providerTraceMetadata", async () => {
    const [{ heartbeatsApi: realHeartbeatsApi }, { api }] = await Promise.all([
      vi.importActual<typeof import("@/api/heartbeats")>("@/api/heartbeats"),
      vi.importActual<typeof import("@/api/client")>("@/api/client"),
    ]);
    const getSpy = vi.spyOn(api, "get").mockResolvedValue([] as never);
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    try {
      await realHeartbeatsApi.get("run-1", opts);
      await realHeartbeatsApi.workspaceOperations("run-1", opts);
      await realHeartbeatsApi.providerTraceMetadata("company-1", ["run-1"], opts);

      expect(getSpy).toHaveBeenNthCalledWith(1, "/heartbeat-runs/run-1", opts);
      expect(getSpy).toHaveBeenNthCalledWith(2, "/heartbeat-runs/run-1/workspace-operations", opts);
      expect(getSpy).toHaveBeenNthCalledWith(
        3,
        "/companies/company-1/provider-traces?runIds=run-1",
        opts,
      );
    } finally {
      getSpy.mockRestore();
    }
  });

  it("caches terminal run events and metadata across Run A -> Run B -> Run A switches and aborts superseded reads", async () => {
    const runA = makeRun({ id: "run-a", status: "succeeded" });
    const runB = makeRun({ id: "run-b", status: "failed" });
    const runC = makeRun({ id: "run-c", status: "cancelled" });

    // 1. Visit Run A
    await renderTree(
      <RunDetail key={runA.id} run={runA} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact();
    expect(container.textContent).toContain("event-for-run-a");

    // 2. Switch to Run B
    await renderTree(
      <RunDetail key={runB.id} run={runB} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact();
    expect(container.textContent).toContain("event-for-run-b");

    // 3. Revisit Run A -> 0 repeat network requests for Run A or shared 60s metadata
    await renderTree(
      <RunDetail key={runA.id} run={runA} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact();
    expect(container.textContent).toContain("event-for-run-a");

    expect(mockHeartbeatsApi.get.mock.calls.filter(([id]) => id === "run-a")).toHaveLength(1);
    expect(mockHeartbeatsApi.get.mock.calls.filter(([id]) => id === "run-b")).toHaveLength(1);
    expect(mockHeartbeatsApi.events.mock.calls.filter(([id]) => id === "run-a")).toHaveLength(1);
    expect(mockHeartbeatsApi.events.mock.calls.filter(([id]) => id === "run-b")).toHaveLength(1);
    expect(mockHeartbeatsApi.workspaceOperations.mock.calls.filter(([id]) => id === "run-a")).toHaveLength(1);
    expect(mockHeartbeatsApi.workspaceOperations.mock.calls.filter(([id]) => id === "run-b")).toHaveLength(1);
    expect(mockActivityApi.issuesForRun.mock.calls.filter(([id]) => id === "run-a")).toHaveLength(1);
    expect(mockActivityApi.issuesForRun.mock.calls.filter(([id]) => id === "run-b")).toHaveLength(1);
    expect(mockHeartbeatsApi.providerTraceMetadata).toHaveBeenCalledTimes(2);
    expect(mockAccessApi.getCurrentBoardAccess).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsApi.getExperimental).toHaveBeenCalledTimes(1);
    expect(mockAccessApi.listUserDirectory).toHaveBeenCalledTimes(1);

    // 4. Switching away from an in-flight Run C aborts superseded run reads
    let capturedRunSignal: AbortSignal | undefined;
    let capturedEventsSignal: AbortSignal | undefined;
    let capturedIssuesSignal: AbortSignal | undefined;
    let capturedOpsSignal: AbortSignal | undefined;

    mockHeartbeatsApi.get.mockImplementationOnce((_id: string, opts?: { signal?: AbortSignal }) => {
      capturedRunSignal = opts?.signal;
      return new Promise(() => {});
    });
    mockHeartbeatsApi.events.mockImplementationOnce((_id: string, _after: number, _limit: number, opts?: { signal?: AbortSignal }) => {
      capturedEventsSignal = opts?.signal;
      return new Promise(() => {});
    });
    mockActivityApi.issuesForRun.mockImplementationOnce((_id: string, opts?: { signal?: AbortSignal }) => {
      capturedIssuesSignal = opts?.signal;
      return new Promise(() => {});
    });
    mockHeartbeatsApi.workspaceOperations.mockImplementationOnce((_id: string, opts?: { signal?: AbortSignal }) => {
      capturedOpsSignal = opts?.signal;
      return new Promise(() => {});
    });

    await renderTree(
      <RunDetail key={runC.id} run={runC} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact(2);

    // Switch back to Run A while Run C is still in-flight
    await renderTree(
      <RunDetail key={runA.id} run={runA} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact(2);

    expect(capturedRunSignal?.aborted).toBe(true);
    expect(capturedEventsSignal?.aborted).toBe(true);
    expect(capturedIssuesSignal?.aborted).toBe(true);
    expect(capturedOpsSignal?.aborted).toBe(true);
  });

  it("keeps incremental afterSeq polling intact for active running runs", async () => {
    vi.useFakeTimers();
    try {
      streamState.healthy = false;
      const liveRun = makeRun({ id: "run-live", status: "running", finishedAt: null });
      mockHeartbeatsApi.events
        .mockResolvedValueOnce([makeEvent("run-live", 1, "first-live-event")])
        .mockResolvedValueOnce([makeEvent("run-live", 2, "second-live-event")]);

      await act(async () => {
        root.render(
          <MemoryRouter>
            <ConnectivityProvider store={store}>
              <QueryClientProvider client={queryClient}>
                <LogViewer run={liveRun} adapterType="process" />
              </QueryClientProvider>
            </ConnectivityProvider>
          </MemoryRouter>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(mockHeartbeatsApi.events).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatsApi.events).toHaveBeenNthCalledWith(
        1,
        "run-live",
        0,
        1000,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });

      expect(mockHeartbeatsApi.events).toHaveBeenCalledTimes(2);
      expect(mockHeartbeatsApi.events).toHaveBeenNthCalledWith(
        2,
        "run-live",
        1,
        1000,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(container.textContent).toContain("second-live-event");
    } finally {
      vi.useRealTimers();
    }
  });
});
