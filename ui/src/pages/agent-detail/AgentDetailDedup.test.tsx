// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { agentDetailQueryKey, fetchAgentDetailWithAliases } from "@/lib/agent-detail-query";
import { shouldReconcileOnInitialHealthyOpen } from "@/lib/live-invalidation-policy";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import { routineHistoryQueryKey } from "@/pages/RoutineDetail";
import { useAgentLifecycleStatus } from "@/components/AgentLifecycleStatus";
import { AgentDetail } from "@/pages/AgentDetail";
import { resolveAgentDetailQueryGates } from "@/pages/agent-detail/overview-queries";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  runtimeState: vi.fn(),
  skills: vi.fn(),
  activitySummary: vi.fn(),
}));

const mockHeartbeatsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockIssuesApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  getCurrentBoardAccess: vi.fn(),
  listUserDirectory: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

const mockBuiltInAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockResourceMembershipsApi = vi.hoisted(() => ({
  listMine: vi.fn(),
}));

const mockCompanyState = vi.hoisted(() => ({
  selectedCompanyId: "00000000-0000-4000-8000-000000000099" as string | null,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: mockHeartbeatsApi,
}));

vi.mock("@/api/issues", () => ({
  issuesApi: mockIssuesApi,
}));

vi.mock("@/api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("@/api/builtInAgents", () => ({
  builtInAgentsApi: mockBuiltInAgentsApi,
}));

vi.mock("@/api/resourceMemberships", () => ({
  resourceMembershipsApi: mockResourceMembershipsApi,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [],
    selectedCompany: null,
    selectedCompanyId: mockCompanyState.selectedCompanyId,
    setSelectedCompanyId: vi.fn(),
  }),
  useOptionalCompany: () => ({
    companies: [],
    selectedCompany: null,
    selectedCompanyId: mockCompanyState.selectedCompanyId,
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({ closePanel: vi.fn() }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000099",
    name: "Primary Agent",
    urlKey: "primary-agent",
    status: "idle",
    pauseReason: null,
    pausedAt: null,
    lifecycleState: "ready",
    lifecycleVersion: 1,
    lifecycleError: null,
    ...overrides,
  } as Agent;
}

describe("AgentDetail and RoutineDetail duplicate-fetch prevention", () => {
  const roots: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("fires agentsApi.get only once across detail + sidebar observers and seeded useAgentLifecycleStatus", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId });
    mockAgentsApi.get.mockResolvedValue(agent);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    function AgentOverviewHarness() {
      // Mirrors AgentDetail + AgentContextualSidebar sharing the exact same key and helper
      const detail = useQuery({
        queryKey: agentDetailQueryKey(agent.urlKey, companyId),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.urlKey, companyId),
      });
      const sidebar = useQuery({
        queryKey: agentDetailQueryKey(agent.urlKey, companyId),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.urlKey, companyId),
      });
      const lifecycle = useAgentLifecycleStatus(detail.data, {
        initialDataUpdatedAt: detail.dataUpdatedAt,
      });
      return (
        <div
          data-detail-name={detail.data?.name ?? ""}
          data-sidebar-name={sidebar.data?.name ?? ""}
          data-lifecycle-state={lifecycle.data?.lifecycleState ?? ""}
        />
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentOverviewHarness />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).toHaveBeenCalledWith(agent.urlKey, companyId);
    expect(queryClient.getQueryData([...queryKeys.agents.detail(agent.id), companyId])).toEqual(agent);

    // Explicit invalidation of the lifecycle key still refetches when needed
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: [...queryKeys.agents.detail(agent.id), "lifecycle"],
      });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
  });

  it("isolates routineHistoryQueryKey from unrelated company issue broadcasts and skips fresh initial-open reconcile", () => {
    const companyId = "company-1";
    const routineId = "routine-1";
    const key = routineHistoryQueryKey(companyId, routineId);

    // Must sit under ["routines", ...] so routine_run invalidations refresh it
    // while unrelated company-wide ["issues", companyId] broadcasts do not.
    expect(key[0]).toBe("routines");
    expect(key).toEqual(["routines", "history", companyId, routineId]);

    const openAt = 1_700_000_000_000;
    expect(
      shouldReconcileOnInitialHealthyOpen(
        companyId,
        {
          queryKey: key,
          state: { data: { pages: [[]], pageParams: [0] }, dataUpdatedAt: openAt - 500, fetchStatus: "idle" },
        },
        { now: openAt, isRestoredSavedRead: false },
      ),
    ).toBe(false);
    // Stale reads (> 10s old) still reconcile on initial healthy open.
    expect(
      shouldReconcileOnInitialHealthyOpen(
        companyId,
        {
          queryKey: key,
          state: { data: { pages: [[]], pageParams: [0] }, dataUpdatedAt: openAt - 15_000, fetchStatus: "idle" },
        },
        { now: openAt, isRestoredSavedRead: false },
      ),
    ).toBe(true);
  });

  it("seeds urlKey alias when sidebar mounts first by UUID so UUID-to-slug redirect reuses cache without refetching", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId });
    mockAgentsApi.get.mockResolvedValue(agent);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    function SidebarByUuid() {
      const sidebar = useQuery({
        queryKey: agentDetailQueryKey(agent.id, companyId),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.id, companyId),
      });
      return <div data-sidebar-name={sidebar.data?.name ?? ""} />;
    }

    function DetailAfterRedirectToSlug() {
      const detail = useQuery({
        queryKey: agentDetailQueryKey(agent.urlKey, companyId),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.urlKey, companyId),
      });
      return <div data-detail-name={detail.data?.name ?? ""} />;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    // 1. Sidebar mounts first on the UUID URL
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SidebarByUuid />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).toHaveBeenCalledWith(agent.id, companyId);

    // 2. Route redirects to the canonical slug URL; Detail mounts and hits the seeded urlKey cache
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DetailAfterRedirectToSlug />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-detail-name]")?.getAttribute("data-detail-name")).toBe(agent.name);
  });

  it("invalidates routine history on updates to that routine's tasks while ignoring unrelated company issues", () => {
    const companyId = "company-1";
    const routineId = "routine-1";
    const routineTaskId = "issue-routine-task-1";
    const unrelatedTaskId = "issue-unrelated-99";
    const historyKey = routineHistoryQueryKey(companyId, routineId);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    queryClient.setQueryData(historyKey, {
      pages: [[{ id: routineTaskId, title: "Nightly check", status: "in_progress" }]],
      pageParams: [0],
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const pushToast = vi.fn(() => null);
    const gate: Parameters<typeof __liveUpdatesTestUtils.handleLiveEvent>[5] = {
      cooldownHits: new Map(),
      suppressUntil: 0,
      observedRunOutcomes: new Set(),
    };
    const currentActor = { userId: "user-1", agentId: null };

    // 1. Unrelated issue.updated does NOT invalidate routine history
    __liveUpdatesTestUtils.handleLiveEvent(
      queryClient,
      companyId,
      `/ACME/routines/${routineId}`,
      {
        id: 1,
        companyId,
        type: "activity.logged",
        createdAt: new Date().toISOString(),
        payload: { entityType: "issue", entityId: unrelatedTaskId, action: "issue.updated", details: {} },
      },
      pushToast,
      gate,
      currentActor,
    );
    expect(
      invalidateSpy.mock.calls.some(([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(historyKey)),
    ).toBe(false);

    // 2. issue.updated for a task already listed in this routine's cached history DOES invalidate it
    invalidateSpy.mockClear();
    __liveUpdatesTestUtils.handleLiveEvent(
      queryClient,
      companyId,
      `/ACME/routines/${routineId}`,
      {
        id: 2,
        companyId,
        type: "activity.logged",
        createdAt: new Date().toISOString(),
        payload: { entityType: "issue", entityId: routineTaskId, action: "issue.updated", details: { title: "Updated" } },
      },
      pushToast,
      gate,
      currentActor,
    );
    expect(
      invalidateSpy.mock.calls.some(([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(historyKey)),
    ).toBe(true);

    // 3. routine_run activity event invalidates ["routines"] (covering routineHistoryQueryKey)
    invalidateSpy.mockClear();
    __liveUpdatesTestUtils.handleLiveEvent(
      queryClient,
      companyId,
      `/ACME/routines/${routineId}`,
      {
        id: 3,
        companyId,
        type: "activity.logged",
        createdAt: new Date().toISOString(),
        payload: {
          entityType: "routine_run",
          entityId: "run-1",
          action: "routine.run_triggered",
          details: {},
        },
      },
      pushToast,
      gate,
      currentActor,
    );
    expect(
      invalidateSpy.mock.calls.some(([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(["routines"])),
    ).toBe(true);
  });

  it("fetches lifecycle status immediately when useAgentLifecycleStatus is called without initialDataUpdatedAt", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId, lifecycleState: "ready" });
    mockAgentsApi.get.mockResolvedValue({ ...agent, lifecycleState: "preparing" });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    function StandaloneLifecycleCaller() {
      const lifecycle = useAgentLifecycleStatus(agent);
      return <div data-lifecycle-state={lifecycle.data?.lifecycleState ?? ""} />;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <StandaloneLifecycleCaller />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).toHaveBeenCalledWith(agent.id, companyId);
    expect(container.querySelector("[data-lifecycle-state]")?.getAttribute("data-lifecycle-state")).toBe("preparing");
  });

  it("seeds lifecycle cache from fetchAgentDetailWithAliases and avoids duplicate UUID fetches on mount or stale revisit", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId });
    let resolveSecondFetch!: (value: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(agent)
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveSecondFetch = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function AgentPageWithConfigForm() {
      const detail = useQuery({
        queryKey: agentDetailQueryKey(agent.urlKey, companyId),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.urlKey, companyId),
        staleTime: 30_000,
      });
      const detailLifecycle = useAgentLifecycleStatus(detail.data, {
        initialDataUpdatedAt: detail.dataUpdatedAt,
      });
      const formLifecycle = useAgentLifecycleStatus(detail.data);
      return (
        <div
          data-detail-state={detailLifecycle.data?.lifecycleState ?? ""}
          data-form-state={formLifecycle.data?.lifecycleState ?? ""}
        />
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentPageWithConfigForm />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).toHaveBeenCalledWith(agent.urlKey, companyId);
    expect(
      queryClient.getQueryData([...queryKeys.agents.detail(agent.id), "lifecycle", companyId]),
    ).toEqual(agent);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <div />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id), refetchType: "none" });
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentPageWithConfigForm />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(mockAgentsApi.get).toHaveBeenLastCalledWith(agent.urlKey, companyId);

    await act(async () => {
      resolveSecondFetch({ ...agent, name: "Updated Agent", lifecycleState: "ready", lifecycleVersion: 2 });
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-form-state]")?.getAttribute("data-form-state")).toBe("ready");
    expect(queryClient.getQueryData(agentDetailQueryKey(agent.urlKey, companyId))).toMatchObject({
      name: "Updated Agent",
    });
  });

  it("starts a fresh detail fetch on invalidation after save and prevents a late pre-save response from overwriting cache", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const staleAgent = makeAgent({ companyId, name: "Before Save" });
    const savedAgent = makeAgent({ companyId, name: "After Save" });
    let resolveStale!: (value: Agent) => void;
    let resolveFresh!: (value: Agent) => void;
    mockAgentsApi.get
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveStale = resolve; }))
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveFresh = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const first = fetchAgentDetailWithAliases(queryClient, staleAgent.urlKey, companyId);
    const second = fetchAgentDetailWithAliases(queryClient, staleAgent.urlKey, companyId);

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);

    resolveFresh(savedAgent);
    await second;
    expect(queryClient.getQueryData(agentDetailQueryKey(savedAgent.id, companyId))).toMatchObject({
      name: "After Save",
    });

    resolveStale(staleAgent);
    await first;
    expect(queryClient.getQueryData(agentDetailQueryKey(savedAgent.id, companyId))).toMatchObject({
      name: "After Save",
    });
  });

  it("propagates UUID invalidation staleness to slug aliases without firing a duplicate fetch on paired save invalidations", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId, name: "Initial" });
    mockAgentsApi.get
      .mockResolvedValueOnce(agent)
      .mockResolvedValueOnce({ ...agent, name: "Saved" });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function ActiveSlugObserver() {
      const detail = useQuery({
        queryKey: agentDetailQueryKey(agent.urlKey, companyId),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.urlKey, companyId),
        staleTime: 30_000,
      });
      return <div data-agent-name={detail.data?.name ?? ""} />;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ActiveSlugObserver />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) });
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-agent-name]")?.getAttribute("data-agent-name")).toBe("Saved");
  });

  it("coalesces concurrent slug/companyId vs undefined fetches, seeds both companyId and null alias keys, and avoids duplicate UUID fetches", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId, urlKey: "codie", name: "Codie" });
    let resolveFetch!: (value: Agent) => void;
    mockAgentsApi.get.mockImplementationOnce(
      () => new Promise<Agent>((resolve) => { resolveFetch = resolve; }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    // Two concurrent fetches for the same slug with scoped companyId vs undefined coalesce to 1 network request.
    const scopedFetch = fetchAgentDetailWithAliases(queryClient, agent.urlKey, companyId);
    const unscopedFetch = fetchAgentDetailWithAliases(queryClient, agent.urlKey, undefined);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    resolveFetch(agent);
    await expect(Promise.all([scopedFetch, unscopedFetch])).resolves.toEqual([agent, agent]);

    // All 4 alias keys (id + urlKey, scoped + null) are seeded.
    expect(queryClient.getQueryData(agentDetailQueryKey(agent.id, companyId))).toEqual(agent);
    expect(queryClient.getQueryData(agentDetailQueryKey(agent.id, null))).toEqual(agent);
    expect(queryClient.getQueryData(agentDetailQueryKey(agent.urlKey, null))).toEqual(agent);

    // Subsequent observers querying by UUID (with or without companyId) and useAgentLifecycleStatus
    // without initialDataUpdatedAt all hit the seeded cache with 0 additional fetches.
    function SecondaryObservers() {
      const byUuidScoped = useQuery({
        queryKey: agentDetailQueryKey(agent.id, companyId),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.id, companyId),
        staleTime: 30_000,
      });
      const byUuidUnscoped = useQuery({
        queryKey: agentDetailQueryKey(agent.id, undefined),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.id, undefined),
        staleTime: 30_000,
      });
      const lifecycle = useAgentLifecycleStatus(agent);
      return (
        <div
          data-scoped={byUuidScoped.data?.name ?? ""}
          data-unscoped={byUuidUnscoped.data?.name ?? ""}
          data-lifecycle={lifecycle.data?.lifecycleState ?? ""}
        />
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SecondaryObservers />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-scoped]")?.getAttribute("data-scoped")).toBe("Codie");
    expect(container.querySelector("[data-unscoped]")?.getAttribute("data-unscoped")).toBe("Codie");
    expect(container.querySelector("[data-lifecycle]")?.getAttribute("data-lifecycle")).toBe("ready");
  });

  it("reuses fresh seeded agentDetailQueryKey in useAgentLifecycleStatus even when lifecycle key was not seeded", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    const agent = makeAgent({ companyId, urlKey: "codie", name: "Codie" });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    queryClient.setQueryData(agentDetailQueryKey(agent.id, null), agent);

    function LifecycleOnly() {
      const lifecycle = useAgentLifecycleStatus(agent);
      return <div data-lifecycle={lifecycle.data?.lifecycleState ?? ""} />;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <LifecycleOnly />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(0);
    expect(container.querySelector("[data-lifecycle]")?.getAttribute("data-lifecycle")).toBe("ready");
  });

  it("forwards AbortSignal options on instructionsBundle, instructionsFile, and instructionCandidates", async () => {
    const [{ agentsApi: realAgentsApi }, { api }] = await Promise.all([
      vi.importActual<typeof import("@/api/agents")>("@/api/agents"),
      vi.importActual<typeof import("@/api/client")>("@/api/client"),
    ]);
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({} as never);
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    try {
      await realAgentsApi.instructionsBundle("agent-1", "company-1", opts);
      await realAgentsApi.instructionsFile("agent-1", "AGENTS.md", "company-1", opts);
      await realAgentsApi.instructionCandidates("agent-1", "company-1", opts);

      expect(getSpy).toHaveBeenNthCalledWith(
        1,
        "/agents/agent-1/instructions-bundle?companyId=company-1",
        opts,
      );
      expect(getSpy).toHaveBeenNthCalledWith(
        2,
        "/agents/agent-1/instructions-bundle/file?path=AGENTS.md&companyId=company-1",
        opts,
      );
      expect(getSpy).toHaveBeenNthCalledWith(
        3,
        "/agents/agent-1/instructions-bundle/candidates?companyId=company-1",
        opts,
      );
    } finally {
      getSpy.mockRestore();
    }
  });

  it("does not coalesce shortname fetches across different companies even when null-scoped cache holds another company's agent", async () => {
    const companyA = "00000000-0000-4000-8000-0000000000a1";
    const companyB = "00000000-0000-4000-8000-0000000000b2";
    const agentA = makeAgent({ id: "00000000-0000-4000-8000-00000000000a", companyId: companyA, urlKey: "codie", name: "Codie A" });
    const agentB = makeAgent({ id: "00000000-0000-4000-8000-00000000000b", companyId: companyB, urlKey: "codie", name: "Codie B" });

    let resolveA!: (value: Agent) => void;
    let resolveB!: (value: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(agentA)
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveA = resolve; }))
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveB = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    // 1. Load company A's codie first (seeds aliases and null-scoped cache).
    await fetchAgentDetailWithAliases(queryClient, "codie", companyA);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    // 2. Company A starts a refresh while user switches to company B's codie.
    const refreshA = fetchAgentDetailWithAliases(queryClient, "codie", companyA);
    const loadB = fetchAgentDetailWithAliases(queryClient, "codie", companyB);

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);
    expect(mockAgentsApi.get).toHaveBeenLastCalledWith("codie", companyB);

    resolveA(agentA);
    resolveB(agentB);
    await expect(refreshA).resolves.toEqual(agentA);
    await expect(loadB).resolves.toEqual(agentB);
  });

  it("defers overview, heartbeat, skills, and metadata queries until /agents/:slug redirects to /agents/:slug/overview with zero aborted requests", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    mockCompanyState.selectedCompanyId = companyId;
    const fry = makeAgent({
      id: "00000000-0000-4000-8000-0000000000f1",
      companyId,
      name: "Fry",
      urlKey: "fry",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: { canCreateAgents: false },
    });

    let resolveAgent!: (value: Agent) => void;
    mockAgentsApi.get.mockImplementationOnce(
      () => new Promise<Agent>((resolve) => { resolveAgent = resolve; }),
    );
    mockAgentsApi.list.mockResolvedValue([fry]);
    mockAgentsApi.runtimeState.mockResolvedValue({ sessionId: null });
    mockAgentsApi.activitySummary.mockResolvedValue({ count: 0, capped: false });
    const skillsSignals: AbortSignal[] = [];
    mockAgentsApi.skills.mockImplementation(
      (_agentId: string, _companyId?: string, options?: { signal?: AbortSignal }) => {
        if (options?.signal) skillsSignals.push(options.signal);
        return Promise.resolve({
          adapterType: "paperclip_runner",
          supported: true,
          mode: "ephemeral",
          desiredSkills: [],
          entries: [],
          warnings: [],
        });
      },
    );
    mockHeartbeatsApi.list.mockResolvedValue([]);
    mockIssuesApi.list.mockResolvedValue([]);
    mockAccessApi.getCurrentBoardAccess.mockResolvedValue({ source: "local_implicit", isInstanceAdmin: true });
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBuiltInAgents: false });
    mockBuiltInAgentsApi.list.mockResolvedValue([]);
    mockResourceMembershipsApi.listMine.mockResolvedValue({
      projectMemberships: {},
      agentMemberships: {},
      starredProjectIds: [],
      starredAgentIds: [],
      starredDocumentIds: [],
    });

    let latestPathname = "";
    function LocationProbe() {
      const loc = useLocation();
      latestPathname = loc.pathname;
      return null;
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/agents/fry"]}>
              <LocationProbe />
              <Routes>
                <Route path="agents/:agentId" element={<AgentDetail />} />
                <Route path="agents/:agentId/:tab" element={<AgentDetail />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(latestPathname).toBe("/agents/fry");
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).toHaveBeenCalledWith("fry", companyId);
    expect(mockAgentsApi.list).toHaveBeenCalledTimes(0);
    expect(mockAgentsApi.runtimeState).toHaveBeenCalledTimes(0);
    expect(mockAgentsApi.skills).toHaveBeenCalledTimes(0);
    expect(mockHeartbeatsApi.list).toHaveBeenCalledTimes(0);
    expect(mockIssuesApi.list).toHaveBeenCalledTimes(0);
    expect(mockAccessApi.getCurrentBoardAccess).toHaveBeenCalledTimes(0);
    expect(mockInstanceSettingsApi.getExperimental).toHaveBeenCalledTimes(0);
    expect(mockResourceMembershipsApi.listMine).toHaveBeenCalledTimes(0);

    await act(async () => {
      resolveAgent(fry);
    });
    await flushReact();

    expect(latestPathname).toBe("/agents/fry/overview");
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.list).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.runtimeState).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.runtimeState).toHaveBeenCalledWith(fry.id, companyId);
    expect(mockAgentsApi.skills).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.skills).toHaveBeenCalledWith(fry.id, companyId, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(skillsSignals).toHaveLength(1);
    expect(skillsSignals[0]?.aborted).toBe(false);
    expect(mockHeartbeatsApi.list).toHaveBeenCalledTimes(1);
    expect(mockHeartbeatsApi.list).toHaveBeenCalledWith(companyId, fry.id, expect.any(Number), { summary: true });
    expect(mockIssuesApi.list).toHaveBeenCalledTimes(1);
    expect(mockIssuesApi.list).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({ participantAgentId: fry.id }),
    );
    expect(mockAccessApi.getCurrentBoardAccess).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsApi.getExperimental).toHaveBeenCalledTimes(1);
    expect(mockResourceMembershipsApi.listMine).toHaveBeenCalledTimes(1);
  });

  it("computes AgentDetail redirect query gates cleanly for bare, overview, non-overview, and run-detail routes", () => {
    expect(resolveAgentDetailQueryGates({ urlTab: undefined, urlRunId: undefined, activeView: "overview" })).toEqual({
      isRedirectingToDefaultTab: true,
      needsOverviewData: false,
      shouldLoadHeartbeats: false,
    });
    expect(resolveAgentDetailQueryGates({ urlTab: "overview", urlRunId: undefined, activeView: "overview" })).toEqual({
      isRedirectingToDefaultTab: false,
      needsOverviewData: true,
      shouldLoadHeartbeats: true,
    });
    expect(resolveAgentDetailQueryGates({ urlTab: "skills", urlRunId: undefined, activeView: "skills" })).toEqual({
      isRedirectingToDefaultTab: false,
      needsOverviewData: false,
      shouldLoadHeartbeats: false,
    });
    expect(resolveAgentDetailQueryGates({ urlTab: undefined, urlRunId: "run-1", activeView: "run-detail" })).toEqual({
      isRedirectingToDefaultTab: false,
      needsOverviewData: false,
      shouldLoadHeartbeats: true,
    });
  });

  it("reads warm view=list company skills cache on AgentDetail overview without fetching", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    mockCompanyState.selectedCompanyId = companyId;
    const fry = makeAgent({
      id: "00000000-0000-4000-8000-0000000000f2",
      companyId,
      name: "Fry",
      urlKey: "fry",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: { canCreateAgents: false },
    });
    mockAgentsApi.get.mockResolvedValue(fry);
    mockAgentsApi.list.mockResolvedValue([fry]);
    mockAgentsApi.runtimeState.mockResolvedValue({ sessionId: null });
    mockAgentsApi.activitySummary.mockResolvedValue({ count: 0, capped: false });
    mockAgentsApi.skills.mockResolvedValue({
      adapterType: "paperclip_runner",
      supported: true,
      mode: "ephemeral",
      desiredSkills: ["org/deploy-tool"],
      entries: [],
      warnings: [],
    });
    mockHeartbeatsApi.list.mockResolvedValue([]);
    mockIssuesApi.list.mockResolvedValue([]);
    mockAccessApi.getCurrentBoardAccess.mockResolvedValue({ source: "local_implicit", isInstanceAdmin: true });
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBuiltInAgents: false });
    mockBuiltInAgentsApi.list.mockResolvedValue([]);
    mockResourceMembershipsApi.listMine.mockResolvedValue({
      projectMemberships: {},
      agentMemberships: {},
      starredProjectIds: [],
      starredAgentIds: [],
      starredDocumentIds: [],
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData([...queryKeys.companySkills.list(companyId), "list"], [
      { key: "org/deploy-tool", name: "Deploy Helper" },
    ]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/agents/fry/overview"]}>
              <Routes>
                <Route path="agents/:agentId/:tab" element={<AgentDetail />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(container.textContent).toContain("Deploy Helper");
    expect(container.textContent).not.toContain("org/deploy-tool");
  });
});
