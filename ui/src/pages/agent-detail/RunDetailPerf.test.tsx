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
import { ApiError } from "@/api/api-error";
import { agentDetailQueryKey, fetchAgentDetailWithAliases } from "@/lib/agent-detail-query";
import { isTerminalRunStatus } from "@/lib/heartbeat-run-cache";
import { createAppQueryClient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { useAgentLifecycleStatus } from "@/components/AgentLifecycleStatus";
import { LogViewer } from "@/components/run-log/LogViewer";
import { RunDetail } from "@/pages/AgentDetail";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

const mockHeartbeatsApi = vi.hoisted(() => ({
  get: vi.fn(),
  cancel: vi.fn(),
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
    queryClient.clear();
    store.dispose();
    vi.resetAllMocks();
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

  it("keeps lifecycle polls isolated from editable detail cache, does not coalesce detail invalidation onto in-flight lifecycle polls, and skips window-focus refetch", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const initialAgent = makeAgent({ companyId, name: "Original Editable Name" });
    let resolveLifecycle!: (value: Agent) => void;
    let resolveDetail!: (value: Agent) => void;
    mockAgentsApi.get
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveLifecycle = resolve; }))
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveDetail = resolve; }));

    // Seed detail cache as if user is editing a form, then mount standalone lifecycle hook without fresh seed.
    queryClient.setQueryData(agentDetailQueryKey(initialAgent.urlKey, companyId), initialAgent);
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: agentDetailQueryKey(initialAgent.urlKey, companyId),
        refetchType: "none",
      });
    });

    function LifecycleHarness() {
      const lifecycle = useAgentLifecycleStatus(initialAgent);
      return <div data-state={lifecycle.data?.lifecycleState ?? ""} />;
    }

    await renderTree(<LifecycleHarness />);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    // A detail invalidation/refetch while a lifecycle poll is in flight must start a fresh
    // detail fetch rather than coalescing onto the pre-invalidation lifecycle poll.
    const freshDetailPromise = fetchAgentDetailWithAliases(queryClient, initialAgent.urlKey, companyId);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);

    // Resolving the lifecycle poll must NOT overwrite the detail cache (protecting editable forms).
    await act(async () => {
      resolveLifecycle({ ...initialAgent, name: "Stale Lifecycle Snapshot", lifecycleState: "preparing" });
    });
    await flushReact();
    expect(queryClient.getQueryData(agentDetailQueryKey(initialAgent.urlKey, companyId))).toMatchObject({
      name: "Original Editable Name",
    });

    await act(async () => {
      resolveDetail({ ...initialAgent, name: "Fresh Saved Agent" });
    });
    await expect(freshDetailPromise).resolves.toMatchObject({ name: "Fresh Saved Agent" });
    await flushReact();

    // Window focus must not trigger an extra /api/agents/:id burst even if lifecycle is stale.
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: [...agentDetailQueryKey(initialAgent.id, companyId).slice(0, 3), "lifecycle"],
        refetchType: "none",
      });
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
  });

  it.each([
    { driverKind: "grok_bot_mcp", status: "running", showGuidance: true, label: "Stop Paperclip work" },
    { driverKind: "grok_bot_mcp", status: "succeeded", showGuidance: false, label: null },
    { driverKind: "claude_duet_mcp", status: "running", showGuidance: false, label: "Stop" },
    { driverKind: null, status: "running", showGuidance: false, label: "Cancel" },
  ] as const)("shows approval guidance and controls for $driverKind in $status status", async ({ driverKind, status, showGuidance, label }) => {
    const run = makeRun({ driverKind, status, ...(status === "running" ? { finishedAt: null } : {}) });
    mockHeartbeatsApi.get.mockResolvedValue(run);

    await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
    await flushReact();

    const guidance = "If work stalls, check the Grok Bot desktop app for pending approvals, especially during file uploads.";
    expect(container.textContent?.includes(guidance)).toBe(showGuidance);
    if (label) expect(action(label)).toBeDefined();
    if (driverKind === "grok_bot_mcp") {
      expect(container.textContent).toContain("Usage not reported");
      expect(container.textContent).toContain("remote execution may continue");
    }
  });

  function failedRun(phase: NonNullable<HeartbeatRun["execution"]>["phase"], driverKind = "openai_dot_mcp") {
    return makeRun({
      driverKind, status: "failed", errorCode: "native_provider_terminal_failed",
      execution: {
        phase, label: phase, canStop: phase === "retry_scheduled" && driverKind !== "grok_bot_mcp",
        cause: "native_provider_terminal_failed", lastConfirmedActivityAt: null,
        retryAt: phase === "retry_scheduled" ? new Date(Date.now() + 10_000).toISOString() : null,
        attempt: 1, maxAttempts: 3, recoveryOwner: phase === "failed" ? null : "agent",
        nextAction: null, permittedActions: ["inspect_run"], predecessorRunId: null, successorRunId: null,
      },
    });
  }

  const action = (label: string) => [...container.querySelectorAll("button")].find(button => button.textContent === label);

  describe("Duet replacement runs", () => {
    beforeEach(() => {
      queryClient = createAppQueryClient({ connectivity: store }, { defaultOptions: { queries: { staleTime: 30_000 } } });
    });

    const replacementId = "edd91ac9-8042-4978-a15f-17e025211223";
    const replacementLinks = () => container.querySelectorAll(`a[href="/CMP/agents/run-agent/runs/${replacementId}"]`);
    function duetAttempt() {
      const run = failedRun("completed", "claude_duet_mcp");
      run.execution!.successorRunId = replacementId;
      return run;
    }

    it("links a failed Duet attempt without caching pickup controls for the replacement page", async () => {
      const run = duetAttempt();
      const queued = makeRun({
        id: replacementId, retryOfRunId: run.id, status: "queued", startedAt: null, finishedAt: null,
        execution: { ...run.execution!, phase: "queued", predecessorRunId: run.id, successorRunId: null,
          label: "Waiting for Claude Duet pickup", cause: "manual_pickup", manualPickup: "claude_duet", canStop: true },
      });
      mockHeartbeatsApi.get.mockImplementation(async id => id === run.id ? run : queued);
      await renderTree(<RunDetail run={{ ...run, execution: undefined }} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{ provider: "claude_duet" }} />);
      await flushReact();

      expect(action("Retry")).toBeUndefined();
      expect(container.querySelector('[aria-label="Copy pickup prompt"]')).toBeNull();
      expect(replacementLinks()).toHaveLength(1);
      await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.runDetail(replacementId) }); });
      expect(mockHeartbeatsApi.get.mock.calls.map(([id]) => id)).toEqual([run.id, replacementId]);

      let finish!: (run: HeartbeatRun) => void;
      mockHeartbeatsApi.get.mockImplementationOnce(() => new Promise<HeartbeatRun>(resolve => { finish = resolve; }));
      const settled = makeRun({ id: replacementId, status: "cancelled" });
      await renderTree(<RunDetail key={settled.id} run={settled} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
      await flushReact();
      expect(container.querySelector('[aria-label="Copy pickup prompt"]')).toBeNull();
      expect(action("Cancel")).toBeUndefined();
      expect(action("Stop")).toBeUndefined();
      expect(container.textContent).toContain("cancelled");
      await act(async () => finish(settled));
      await flushReact();
    });

    it.each([false, true])("checks the listed Duet replacement without another detail request (redacted %s)", async redacted => {
      const run = duetAttempt();
      const listed = makeRun({ id: replacementId, redacted, status: "running", finishedAt: null });
      mockHeartbeatsApi.get.mockResolvedValue(run);
      await renderTree(<RunDetail run={run} runs={[run, listed]} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
      await flushReact();
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatsApi.get).toHaveBeenCalledWith(run.id, expect.anything());
      expect(replacementLinks()).toHaveLength(redacted ? 0 : 1);
    });

    it.each([{ agentId: "other" }, { companyId: "other" }, { id: "other" }, null])("withholds an unavailable Duet replacement (%j)", async mismatch => {
      const run = duetAttempt();
      mockHeartbeatsApi.get.mockImplementation(async id => {
        if (id === run.id) return run;
        if (!mismatch) throw new ApiError("Run not found", 404, {});
        return makeRun({ id: replacementId, ...mismatch });
      });
      await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
      await flushReact();

      expect(mockHeartbeatsApi.get).toHaveBeenCalledWith(replacementId, expect.anything());
      expect(container.textContent).toContain("replacement run is unavailable");
      expect(replacementLinks()).toHaveLength(0);
      expect(action("Retry")).toBeUndefined();
    });

    it("distinguishes a temporary Duet lookup failure from a missing replacement after backoff", async () => {
      vi.useFakeTimers();
      try {
        const run = duetAttempt();
        mockHeartbeatsApi.get.mockImplementation(async id => {
          if (id === run.id) return run;
          throw new ApiError("Too many requests", 429, {});
        });
        await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
        await act(async () => { await vi.advanceTimersByTimeAsync(32_000); });
        expect(container.textContent).toContain("could not check the replacement run");
        expect(replacementLinks()).toHaveLength(0);
        expect(action("Retry")).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps only the winning recovery notice for a superseded Duet replacement", async () => {
      const run = duetAttempt();
      mockHeartbeatsApi.get.mockResolvedValue(run);
      await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} recoveredByRunId="winner" />);
      await flushReact();

      expect(container.querySelectorAll('a[href="/CMP/agents/run-agent/runs/winner"]')).toHaveLength(1);
      expect(replacementLinks()).toHaveLength(0);
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(1);
    });
  });

  function queuedDuetRun() {
    return makeRun({
      driverKind: "claude_duet_mcp", status: "queued", startedAt: null, finishedAt: null,
      execution: {
        phase: "queued", label: "Waiting for Claude Duet pickup", cause: "manual_pickup", manualPickup: "claude_duet",
        lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
        nextAction: "Ask Claude Duet to collect this turn.", permittedActions: [], predecessorRunId: null, successorRunId: null,
      },
    });
  }

  describe("Duet pickup refresh", () => {
    const pickup = () => container.querySelector<HTMLButtonElement>('button[aria-label="Copy pickup prompt"]');
    const preview = () => document.querySelector('[aria-label="Setup prompt"]');
    const run = queuedDuetRun();
    const key = queryKeys.runDetail(run.id);
    const detail = <RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />;

    beforeEach(() => {
      queryClient = createAppQueryClient({ connectivity: store }, { defaultOptions: { queries: { staleTime: 30_000 } } });
      mockHeartbeatsApi.get.mockResolvedValue(run);
    });

    it.each(["refresh", "remount", "stop"])("requires a successful read after a %s with a failed refresh", async mode => {
      await renderTree(detail);
      await flushReact();
      await act(async () => pickup()!.click());
      expect(preview()?.textContent).toContain(run.id);
      let rejectRead!: (reason: Error) => void;
      mockHeartbeatsApi.get.mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }));
      if (mode === "remount") {
        await renderTree(null);
        await renderTree(detail);
        expect(pickup()).toBeNull();
      } else if (mode === "stop") {
        mockHeartbeatsApi.cancel.mockResolvedValueOnce(makeRun({ status: "cancelled" }));
        await act(async () => action("Stop")!.click());
        await flushReact();
      } else {
        await act(async () => { void queryClient.invalidateQueries({ queryKey: key }); });
        await flushReact();
        expect(preview()?.textContent).toContain(run.id);
      }
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(2);
      await act(async () => rejectRead(new ApiError("Unavailable", 404, {})));
      await flushReact();
      expect(preview()).toBeNull();
      expect(pickup()).toBeNull();
      expect(container.textContent).not.toContain(run.execution!.nextAction);
      expect(action("Reload details")).toBeDefined();
      if (mode === "stop") {
        expect(action("Stop")).toBeUndefined();
        expect(container.textContent).toContain("cancelled");
      }
      await act(async () => { queryClient.setQueryData(key, { ...run, status: "queued" }); });
      await flushReact();
      expect(pickup()).toBeNull();
      if (mode !== "refresh") mockHeartbeatsApi.get.mockResolvedValue(makeRun({ status: "cancelled" }));
      await act(async () => action("Reload details")!.click());
      await flushReact();
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(3);
      expect(action("Reload details")).toBeUndefined();
      expect(container.textContent).toContain(mode === "refresh" ? "queued" : "cancelled");
      expect(Boolean(pickup())).toBe(mode === "refresh");
    });

    it("never unlocks a cached prompt between a cancelled response and its observer update", async () => {
      vi.useFakeTimers();
      try {
        queryClient.setQueryData(key, run);
        let finish!: (value: HeartbeatRun) => void;
        mockHeartbeatsApi.get.mockImplementationOnce(() => new Promise<HeartbeatRun>(resolve => { finish = resolve; }));
        await renderTree(detail);
        expect(pickup()).toBeNull();
        await act(async () => finish(makeRun({ status: "cancelled" })));
        expect(pickup()).toBeNull();
        await act(async () => { await vi.advanceTimersByTimeAsync(50); });
        expect(container.textContent).toContain("cancelled");
      } finally {
        vi.useRealTimers();
      }
    });

    it("labels the expired offer action Stop as instructed, without exposing a pickup prompt", async () => {
      const expired = makeRun({
        driverKind: "claude_duet_mcp", status: "running", finishedAt: null,
        execution: { ...run.execution!, phase: "waiting_for_provider", manualPickup: undefined,
          cause: "duet_offer_expired", nextAction: "The pickup window closed. Wait for this run to end or use Stop." },
      });
      mockHeartbeatsApi.get.mockResolvedValue(expired);
      await renderTree(detail);
      await flushReact();
      expect(container.textContent).toContain("use Stop");
      expect(action("Stop")).toBeDefined();
      expect(pickup()).toBeNull();
    });

    it("hides pickup during automatic retry and restores it once a queued run is confirmed", async () => {
      vi.useFakeTimers();
      try {
        await renderTree(detail);
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        await act(async () => pickup()!.click());
        expect(preview()?.textContent).toContain(run.id);
        let finish!: (value: HeartbeatRun) => void;
        mockHeartbeatsApi.get.mockImplementationOnce(() => new Promise<HeartbeatRun>(resolve => { finish = resolve; }));
        await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
        await act(async () => finish({ ...run, execution: { ...run.execution!, lastConfirmedActivityAt: new Date().toISOString() } }));
        expect(preview()?.textContent).toContain(run.id);
        mockHeartbeatsApi.get.mockRejectedValueOnce(new ApiError("Try again", 503, {}));
        await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
        expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(3);
        expect(pickup()).toBeNull();
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(4);
        expect(pickup()).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each(["success", "error"])("requires fresh Duet pickup after a failed stop and a refresh with %s", async outcome => {
    const run = queuedDuetRun();
    let rejectCancel!: (error: Error) => void;
    mockHeartbeatsApi.cancel.mockImplementationOnce(() => new Promise((_, reject) => { rejectCancel = reject; }));
    mockHeartbeatsApi.get.mockResolvedValue(run);
    await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{ provider: "claude_duet" }} />);
    await flushReact();
    const pickup = () => container.querySelector('button[aria-label="Copy pickup prompt"]');
    expect(pickup()).not.toBeNull();
    await act(async () => action("Stop")!.click());
    await flushReact();
    expect(action("Stopping…")?.disabled).toBe(true);
    expect(mockHeartbeatsApi.cancel).toHaveBeenCalledWith(run.id);
    expect(pickup()).toBeNull();
    let refresh!: () => void;
    mockHeartbeatsApi.get.mockImplementationOnce(() => new Promise<HeartbeatRun>((resolve, reject) => {
      refresh = () => outcome === "success" ? resolve(run) : reject(new Error("Offline"));
    }));
    await act(async () => rejectCancel(new Error("Stop declined")));
    await flushReact();
    expect(pickup()).toBeNull();
    await act(async () => refresh());
    await flushReact();
    expect(container.textContent).toContain("Stop declined");
    if (outcome === "error") {
      expect(pickup()).toBeNull();
      await act(async () => queryClient.refetchQueries({ queryKey: queryKeys.runDetail(run.id) }));
      await flushReact();
    }
    expect(pickup()).not.toBeNull();
  });

  it.each([
    ["openai_dot_mcp", "reconnecting", "openai_dot"],
    ["openai_dot_mcp", "finishing", "openai_dot"],
    ["openai_dot_mcp", "queued", "openai_dot"],
    ["grok_bot_mcp", "retry_scheduled", "grok_bot"],
    ["muse_external", "retry_scheduled", "muse"],
    ["claude_duet_mcp", "reconnecting", "claude_duet"],
  ] as const)("keeps Retry out of %s run actions while %s and preserves Stop authority", async (driverKind, phase, provider) => {
    const run = failedRun(phase, driverKind);
    if (phase === "finishing") {
      run.errorCode = "native_governed_wait_settlement_pending";
      run.execution = { ...run.execution!, label: "Finishing shutdown", cause: run.errorCode, canStop: true };
    }
    if (phase === "queued") run.execution = { ...run.execution!, label: "Continuing automatically" };
    mockHeartbeatsApi.get.mockResolvedValue(run);
    await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{ provider }} />);
    await flushReact();
    expect(action("Inspect run")).toBeDefined();
    expect(action("Retry")).toBeUndefined();
    expect(action("Re-run with provider trace")).toBeUndefined();
    expect(Boolean(action("Stop"))).toBe(run.execution?.canStop);
  });

  it("checks a pending recovery once and restores Retry if the same attempt settles as failed", async () => {
    vi.useFakeTimers();
    try {
      const run = failedRun("reconnecting");
      mockHeartbeatsApi.get.mockResolvedValueOnce(run).mockResolvedValue(failedRun("failed"));
      await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(2);
      expect(action("Retry")).toBeDefined();
      expect(action("Re-run with provider trace")).toBeDefined();
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed summary readable while loading details, with a separate read action on error", async () => {
    const run = failedRun("retry_scheduled");
    const summary = { ...run, execution: undefined };
    mockHeartbeatsApi.get.mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(run);
    await renderTree(<RunDetail run={summary} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
    await flushReact();
    expect(action("Inspect run")).toBeDefined();
    expect(action("Retry")).toBeUndefined();
    expect(action("Reload details")).toBeDefined();
    expect(action("Re-run with provider trace")).toBeUndefined();
    await act(async () => action("Reload details")!.click());
    await flushReact();
    expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(2);
    expect(action("Stop")).toBeDefined();
    expect(action("Retry")).toBeUndefined();
    expect(action("Reload details")).toBeUndefined();
  });

  it("does not poll a stuck scheduled retry and checks again on remount", async () => {
    vi.useFakeTimers();
    try {
      const run = failedRun("retry_scheduled");
      mockHeartbeatsApi.get.mockResolvedValue(run);
      const detail = <RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />;
      await renderTree(detail);
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(2);
      await renderTree(<div />);
      mockHeartbeatsApi.get.mockResolvedValue(failedRun("recovery_needed"));
      await renderTree(detail);
      await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(3);
      expect(action("Stop")).toBeUndefined();
      expect(action("Retry")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers the recovery check while hidden and keeps Retry off if a successor started", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "hidden", "get");
    try {
      queryClient.setDefaultOptions({ queries: { staleTime: 30_000, refetchOnWindowFocus: true, retry: false } });
      const run = failedRun("reconnecting");
      const settled = failedRun("failed");
      settled.execution!.successorRunId = "next-attempt";
      mockHeartbeatsApi.get.mockResolvedValueOnce(run).mockResolvedValue(settled);
      await renderTree(<RunDetail run={run} agentRouteId="run-agent" adapterType="paperclip_runner" adapterConfig={{}} />);
      visibility.mockReturnValue(true);
      focusManager.setFocused(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue(false);
      await act(async () => { focusManager.setFocused(true); await vi.advanceTimersByTimeAsync(100); });
      expect(mockHeartbeatsApi.get).toHaveBeenCalledTimes(2);
      expect(action("Retry")).toBeUndefined();
    } finally {
      visibility.mockRestore();
      focusManager.setFocused(undefined);
      vi.useRealTimers();
    }
  });

  it("treats interrupted runs as terminal and refreshes capturing provider trace metadata on live-to-terminal transition", async () => {
    expect(isTerminalRunStatus("succeeded")).toBe(true);
    expect(isTerminalRunStatus("failed")).toBe(true);
    expect(isTerminalRunStatus("cancelled")).toBe(true);
    expect(isTerminalRunStatus("timed_out")).toBe(true);
    expect(isTerminalRunStatus("interrupted")).toBe(true);
    expect(isTerminalRunStatus("running")).toBe(false);
    expect(isTerminalRunStatus("queued")).toBe(false);

    const runningRun = makeRun({ id: "run-live-to-done", status: "running", finishedAt: null });
    const finishedRun = makeRun({ id: "run-live-to-done", status: "succeeded" });

    mockHeartbeatsApi.get.mockResolvedValueOnce(runningRun);
    mockHeartbeatsApi.providerTraceMetadata
      .mockResolvedValueOnce([{ runId: "run-live-to-done", status: "capturing", frameCount: 1 }])
      .mockResolvedValueOnce([{ runId: "run-live-to-done", status: "complete", frameCount: 4 }]);

    await renderTree(
      <RunDetail key={runningRun.id} run={runningRun} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact();
    expect(mockHeartbeatsApi.providerTraceMetadata).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getRunDecisionLookup).toHaveBeenCalledTimes(1);

    // Run transitions from running -> succeeded while mounted: must refresh capturing trace and tool decisions.
    await renderTree(
      <RunDetail key={finishedRun.id} run={finishedRun} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await act(async () => {
      queryClient.setQueryData(["heartbeat-run", finishedRun.id], finishedRun);
    });
    await flushReact();

    expect(mockHeartbeatsApi.providerTraceMetadata).toHaveBeenCalledTimes(2);
    expect(mockToolsApi.getRunDecisionLookup).toHaveBeenCalledTimes(2);

    // Leave while another run is live, then revisit after it becomes terminal:
    // workspaceOperations, toolDecisionLookup, and providerTraceMetadata must refresh once on revisit.
    const leavingLiveRun = makeRun({ id: "run-leave-revisit", status: "running", finishedAt: null });
    const revisitedDoneRun = makeRun({ id: "run-leave-revisit", status: "succeeded" });
    mockHeartbeatsApi.get.mockResolvedValueOnce(leavingLiveRun);
    await renderTree(
      <RunDetail key={leavingLiveRun.id} run={leavingLiveRun} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact();
    const opsBeforeLeave = mockHeartbeatsApi.workspaceOperations.mock.calls.filter(([id]) => id === "run-leave-revisit").length;
    const decisionsBeforeLeave = mockToolsApi.getRunDecisionLookup.mock.calls.filter(([, id]) => id === "run-leave-revisit").length;
    expect(opsBeforeLeave).toBe(1);
    expect(decisionsBeforeLeave).toBe(1);

    // Unmount (user navigates away while run is still running)
    await renderTree(<div />);
    await flushReact(2);

    // Revisit after run completed
    mockHeartbeatsApi.get.mockResolvedValueOnce(revisitedDoneRun);
    await renderTree(
      <RunDetail key={revisitedDoneRun.id} run={revisitedDoneRun} agentRouteId="run-agent" adapterType="process" adapterConfig={{}} />,
    );
    await flushReact();

    expect(mockHeartbeatsApi.workspaceOperations.mock.calls.filter(([id]) => id === "run-leave-revisit")).toHaveLength(2);
    expect(mockToolsApi.getRunDecisionLookup.mock.calls.filter(([, id]) => id === "run-leave-revisit")).toHaveLength(2);
  });

  it("caps terminal capturing provider trace polling after 15s", async () => {
    vi.useFakeTimers();
    try {
      const stuckTraceRun = makeRun({ id: "run-stuck-trace", status: "succeeded" });
      mockHeartbeatsApi.get.mockResolvedValue(stuckTraceRun);
      mockHeartbeatsApi.providerTraceMetadata.mockResolvedValue([
        { runId: "run-stuck-trace", status: "capturing", frameCount: 1 },
      ]);

      await act(async () => {
        root.render(
          <MemoryRouter>
            <PanelProvider>
              <ToastProvider>
                <ConnectivityProvider store={store}>
                  <QueryClientProvider client={queryClient}>
                    <RunDetail
                      key={stuckTraceRun.id}
                      run={stuckTraceRun}
                      agentRouteId="run-agent"
                      adapterType="process"
                      adapterConfig={{}}
                    />
                  </QueryClientProvider>
                </ConnectivityProvider>
              </ToastProvider>
            </PanelProvider>
          </MemoryRouter>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(mockHeartbeatsApi.providerTraceMetadata).toHaveBeenCalledTimes(1);

      // Polls at 3s while within the 15s terminal capturing window
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(mockHeartbeatsApi.providerTraceMetadata).toHaveBeenCalledTimes(2);

      // Stops polling after the 15s cap
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      const countAfterCap = mockHeartbeatsApi.providerTraceMetadata.mock.calls.length;
      expect(countAfterCap).toBeLessThanOrEqual(6);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(mockHeartbeatsApi.providerTraceMetadata).toHaveBeenCalledTimes(countAfterCap);
    } finally {
      vi.useRealTimers();
    }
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
    expect(mockInstanceSettingsApi.getExperimental).not.toHaveBeenCalled();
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
