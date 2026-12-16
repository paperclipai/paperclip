// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { shouldReconcileOnInitialHealthyOpen } from "@/lib/live-invalidation-policy";
import { routineHistoryQueryKey } from "@/pages/RoutineDetail";
import { useAgentLifecycleStatus } from "@/components/AgentLifecycleStatus";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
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
      // Mirrors AgentDetail + AgentContextualSidebar sharing the exact same key
      const detail = useQuery({
        queryKey: [...queryKeys.agents.detail(agent.urlKey), companyId],
        queryFn: async () => {
          const data = await mockAgentsApi.get(agent.urlKey, companyId);
          queryClient.setQueryData([...queryKeys.agents.detail(data.id), companyId], data);
          return data;
        },
      });
      const sidebar = useQuery({
        queryKey: [...queryKeys.agents.detail(agent.urlKey), companyId],
        queryFn: () => mockAgentsApi.get(agent.urlKey, companyId),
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
});
