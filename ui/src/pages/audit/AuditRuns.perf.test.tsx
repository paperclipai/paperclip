// @vitest-environment jsdom

import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, AgentDetail, CompactIssue, HeartbeatRun, RoutineRunSummary } from "@paperclipai/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentsApi } from "@/api/agents";
import { ApiError } from "@/api/client";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { routinesApi } from "@/api/routines";
import { createConnectivityStore } from "@/lib/connectivity";
import { createAppQueryClient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { AuditRuns } from "./AuditRuns";

let mockSearchParams = new URLSearchParams();
const setMockSearchParams = vi.fn((updater: URLSearchParams | ((current: URLSearchParams) => URLSearchParams)) => {
  mockSearchParams = typeof updater === "function" ? updater(mockSearchParams) : updater;
});

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useSearchParams: () => [mockSearchParams, setMockSearchParams] as const,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(),
    get: vi.fn(),
  },
}));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listCompact: vi.fn(),
  },
}));

vi.mock("@/api/routines", () => ({
  routinesApi: {
    listRuns: vi.fn(),
  },
}));

function makeIssueId(index: number): string {
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
}

function makeRun(index: number, overrides: Partial<HeartbeatRun> = {}): HeartbeatRun {
  return {
    id: `run-${String(index).padStart(4, "0")}-uuid`,
    companyId: "company-1",
    agentId: "agent-1",
    issueId: makeIssueId(index),
    invocationSource: "assignment",
    triggerDetail: null,
    status: "succeeded",
    createdAt: new Date(Date.UTC(2026, 6, 1, 12, 0, 0) - index * 1000).toISOString(),
    startedAt: new Date(Date.UTC(2026, 6, 1, 12, 0, 0) - index * 1000).toISOString(),
    finishedAt: new Date(Date.UTC(2026, 6, 1, 12, 0, 5) - index * 1000).toISOString(),
    resultJson: { summary: `Summary ${index}` },
    ...overrides,
  } as unknown as HeartbeatRun;
}

function makeRoutineRun(index: number, labelPrefix = "Trigger"): RoutineRunSummary {
  return {
    id: `routine-run-${labelPrefix}-${index}`,
    status: "succeeded",
    source: "schedule",
    triggeredAt: new Date(Date.UTC(2026, 6, 1, 12, 0, 0) - index * 1000).toISOString(),
    trigger: { label: `${labelPrefix} ${index}` },
    linkedIssue: null,
  } as unknown as RoutineRunSummary;
}

let cleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
  setMockSearchParams.mockClear();
  vi.mocked(agentsApi.list).mockReset();
  vi.mocked(agentsApi.get).mockReset();
  vi.mocked(heartbeatsApi.list).mockReset();
  vi.mocked(issuesApi.listCompact).mockReset();
  vi.mocked(routinesApi.listRuns).mockReset();
  vi.mocked(agentsApi.list).mockResolvedValue([
    { id: "agent-1", name: "Builder" } as Agent,
  ]);
  vi.mocked(issuesApi.listCompact).mockImplementation(async (companyId, params) => {
    const ids = (params?.ids ?? []) as string[];
    return ids.map((id, idx) => ({
      id,
      companyId,
      identifier: `TSK-${idx + 1}`,
      title: `Task ${id.slice(-4)}`,
    })) as CompactIssue[];
  });
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function renderAuditRuns(props: {
  companyId?: string;
  routineId?: string;
  lockedAgentId?: string;
  hideHeader?: boolean;
} = {}) {
  const connectivity = createConnectivityStore({ probe: async () => ({ reachable: true }) });
  const queryClient = createAppQueryClient({ connectivity }, {
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: true,
      },
    },
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => {
      root.unmount();
    });
    connectivity.dispose();
    queryClient.clear();
    container.remove();
  };

  cleanup = async () => {
    await unmount();
    vi.unstubAllGlobals();
  };

  const render = async (nextProps = props) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuditRuns companyId={nextProps.companyId ?? "company-1"} {...nextProps} />
        </QueryClientProvider>,
      );
    });
  };

  await render();
  return { container, queryClient, render, unmount };
}

describe("AuditRuns retired agent filter", () => {
  const id = makeIssueId(100);
  const retired = { id, companyId: "company-1", status: "terminated", name: "Former builder", visibility: "open" } as AgentDetail;

  it.each([403, 404])("uses one authorized name for seven matching runs, then drops it on a %i response", async status => {
    mockSearchParams.set("agentId", id);
    vi.mocked(heartbeatsApi.list).mockResolvedValue(Array.from({ length: 7 }, (_, i) => makeRun(i, { agentId: id })));
    vi.mocked(agentsApi.get).mockResolvedValueOnce(retired).mockRejectedValue(new ApiError("Agent unavailable", status, null));
    const { container, queryClient } = await renderAuditRuns();
    const rows = () => [...container.querySelectorAll('ul[aria-label="Recent runs"] li')];
    const filter = () => container.querySelector('[role="combobox"]')?.textContent;
    await vi.waitFor(() => expect(rows().filter(row => row.textContent?.includes(retired.name))).toHaveLength(7));
    expect(filter()).toBe(retired.name);
    expect(agentsApi.get).toHaveBeenCalledTimes(1);
    expect(agentsApi.get).toHaveBeenCalledWith(id, "company-1", { signal: expect.any(AbortSignal) });
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await vi.waitFor(() => expect(queryClient.getQueryCache().find({ queryKey: queryKeys.agents.detail(id), exact: false })?.state)
      .toMatchObject({ status: "error", fetchStatus: "idle", fetchFailureCount: 1, error: { status } }));
    expect(agentsApi.get).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(rows().filter(row => row.textContent?.includes("Unknown agent"))).toHaveLength(7));
    expect(filter()).toBe("Unknown agent");
    expect(container.textContent).not.toContain(retired.name);
  });

  it("retries a temporary rate limit on tab return without repeating the run list", async () => {
    mockSearchParams.set("agentId", id);
    vi.mocked(heartbeatsApi.list).mockResolvedValue([makeRun(0, { agentId: id })]);
    vi.mocked(agentsApi.get).mockResolvedValueOnce(retired)
      .mockRejectedValueOnce(new ApiError("Rate limited", 429, null))
      .mockResolvedValueOnce({ ...retired, name: "Recovered builder" });
    const { container } = await renderAuditRuns();
    await vi.waitFor(() => expect(container.querySelector("li")?.textContent).toContain(retired.name));
    vi.useFakeTimers();
    try {
      await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
      expect(agentsApi.get).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(agentsApi.get).toHaveBeenCalledTimes(3);
      expect(container.querySelector("li")?.textContent).toContain("Recovered builder");
      expect(heartbeatsApi.list).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps redacted rows anonymous and clears the scoped label on a filter change", async () => {
    mockSearchParams.set("agentId", id);
    vi.mocked(heartbeatsApi.list).mockResolvedValue([makeRun(0, { agentId: id }), makeRun(1, { agentId: id, redacted: true })]);
    vi.mocked(agentsApi.get).mockResolvedValue(retired);
    const { container, render } = await renderAuditRuns();
    const names = () => [...container.querySelectorAll("li")].map(row => row.querySelector("span")?.textContent);
    await vi.waitFor(() => expect(names()).toEqual([retired.name, "Unknown agent"]));
    mockSearchParams.delete("agentId");
    await render();
    await vi.waitFor(() => expect(names()).toEqual(["Unknown agent", "Unknown agent"]));
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe("All agents");
    expect(agentsApi.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    { id: makeIssueId(101) }, { companyId: "other" }, { visibility: "private" }, { status: "idle" },
  ] as const)("keeps the fallback for an ineligible detail response %o", async override => {
    mockSearchParams.set("agentId", id);
    vi.mocked(heartbeatsApi.list).mockResolvedValue([makeRun(0, { agentId: id })]);
    vi.mocked(agentsApi.get).mockResolvedValue({ ...retired, ...override });
    const { container, queryClient } = await renderAuditRuns();
    await vi.waitFor(() => expect(agentsApi.get).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(container.querySelector("li")?.textContent).toContain("Unknown agent");
    expect(container.textContent).not.toContain(retired.name);
  });

  it.each(["unfiltered", "redacted", "mismatched", "on roster"])("does not fetch details for %s history", async mode => {
    if (mode !== "unfiltered") mockSearchParams.set("agentId", id);
    if (mode === "on roster") vi.mocked(agentsApi.list).mockResolvedValue([{ ...retired, name: "Builder", status: "idle" }]);
    vi.mocked(heartbeatsApi.list).mockResolvedValue([makeRun(0, {
      agentId: mode === "mismatched" ? makeIssueId(102) : id, redacted: mode === "redacted",
    })]);
    const { container } = await renderAuditRuns();
    await vi.waitFor(() => expect(container.querySelector("li")?.textContent).toContain(mode === "on roster" ? "Builder" : "Unknown agent"));
    expect(agentsApi.get).not.toHaveBeenCalled();
  });
});

describe("AuditRuns progressive pagination and abort behavior", () => {
  it("loads initial page with limit=50, expands to 200 via Load more, suppresses focus refetches, and supports error retry", async () => {
    const allRuns = Array.from({ length: 200 }, (_, idx) => makeRun(idx));
    let failAt100Once = true;

    vi.mocked(heartbeatsApi.list).mockImplementation(async (_companyId, _agentId, limit) => {
      const requested = limit ?? 50;
      if (requested === 100 && failAt100Once) {
        failAt100Once = false;
        throw new ApiError("Run list changed", 409, null);
      }
      return allRuns.slice(0, requested);
    });

    const { container } = await renderAuditRuns();

    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(50);
    });

    expect(heartbeatsApi.list).toHaveBeenCalledTimes(1);
    expect(heartbeatsApi.list).toHaveBeenCalledWith(
      "company-1",
      undefined,
      50,
      expect.objectContaining({
        summary: true,
        signal: expect.any(AbortSignal),
      }),
    );

    // Window focus should not trigger a refetch.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(heartbeatsApi.list).toHaveBeenCalledTimes(1);

    // First Load more (limit=100) fails and surfaces Retry; clicking Retry recovers.
    const firstLoadMore = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load more"),
    );
    expect(firstLoadMore).toBeDefined();
    await act(async () => {
      firstLoadMore!.click();
    });

    let retryButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      retryButton = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Retry"),
      );
      expect(retryButton).toBeDefined();
    });
    await act(async () => {
      retryButton!.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(100);
    });

    // Step from 100 -> 150 -> 200.
    for (const expectedCount of [150, 200]) {
      let loadMoreButton: HTMLButtonElement | undefined;
      await vi.waitFor(() => {
        loadMoreButton = Array.from(container.querySelectorAll("button")).find((btn) =>
          btn.textContent?.includes("Load more"),
        );
        expect(loadMoreButton).toBeDefined();
      });
      await act(async () => {
        loadMoreButton!.click();
      });
      await vi.waitFor(() => {
        expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(expectedCount);
      });
    }

    expect(heartbeatsApi.list).toHaveBeenLastCalledWith(
      "company-1",
      undefined,
      200,
      expect.objectContaining({
        summary: true,
        signal: expect.any(AbortSignal),
      }),
    );

    const loadMoreAfter = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load more"),
    );
    expect(loadMoreAfter).toBeUndefined();
  });

  it("aborts in-flight heartbeat-runs request on filter change and unmount", async () => {
    const capturedSignals: AbortSignal[] = [];
    vi.mocked(heartbeatsApi.list).mockImplementation(async (_companyId, _agentId, _limit, options) => {
      if (options?.signal) capturedSignals.push(options.signal);
      return new Promise<HeartbeatRun[]>(() => {});
    });

    const { render, unmount } = await renderAuditRuns();

    await vi.waitFor(() => {
      expect(capturedSignals).toHaveLength(1);
    });
    expect(capturedSignals[0]?.aborted).toBe(false);

    // Changing the agent filter swaps the query key and aborts the in-flight request.
    mockSearchParams = new URLSearchParams("agentId=agent-1");
    await render();
    await vi.waitFor(() => {
      expect(capturedSignals).toHaveLength(2);
    });
    expect(capturedSignals[0]?.aborted).toBe(true);
    expect(capturedSignals[1]?.aborted).toBe(false);

    await unmount();
    expect(capturedSignals[1]?.aborted).toBe(true);
  });

  it("renders real AgentScopedRuns up to 200 runs with bounded task batching", async () => {
    const allAgentRuns = Array.from({ length: 200 }, (_, idx) => makeRun(idx, { agentId: "agent-1" }));
    vi.mocked(heartbeatsApi.list).mockImplementation(async (_companyId, _agentId, limit) => {
      return allAgentRuns.slice(0, limit ?? 50);
    });

    const { container } = await renderAuditRuns({ lockedAgentId: "agent-1", hideHeader: true });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(50);
    });
    expect(heartbeatsApi.list).toHaveBeenCalledWith(
      "company-1",
      "agent-1",
      50,
      expect.objectContaining({ summary: true, signal: expect.any(AbortSignal) }),
    );
    expect(issuesApi.listCompact).toHaveBeenCalledTimes(1);

    for (const expectedCount of [100, 150, 200]) {
      let loadMoreButton: HTMLButtonElement | undefined;
      await vi.waitFor(() => {
        loadMoreButton = Array.from(container.querySelectorAll("button")).find((btn) =>
          btn.textContent?.includes("Load more"),
        );
        expect(loadMoreButton).toBeDefined();
      });
      await act(async () => {
        loadMoreButton!.click();
      });
      await vi.waitFor(() => {
        expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(expectedCount);
      });
    }

    // Real AgentScopedRuns batches 200 task IDs into bounded <=100-item requests (no per-row fan-out).
    const batchSizes = vi.mocked(issuesApi.listCompact).mock.calls.map((call) => ((call[1]?.ids ?? []) as string[]).length);
    expect(batchSizes.every((size) => size <= 100)).toBe(true);
  });

  it("forwards signal for routine runs, resets routine limit immediately on switch, and clears previous routine rows", async () => {
    let resolveRoutineTwo: ((rows: RoutineRunSummary[]) => void) | undefined;
    vi.mocked(routinesApi.listRuns).mockImplementation(async (routineId, limit) => {
      if (routineId === "routine-1") {
        return Array.from({ length: limit ?? 50 }, (_, idx) => makeRoutineRun(idx, "Alpha"));
      }
      return new Promise<RoutineRunSummary[]>((resolve) => {
        resolveRoutineTwo = resolve;
      });
    });

    const { container, render } = await renderAuditRuns({ routineId: "routine-1" });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Routine runs"] li')).toHaveLength(50);
    });
    expect(routinesApi.listRuns).toHaveBeenCalledWith(
      "routine-1",
      50,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Expand routine-1 to limit=100.
    const loadMoreRoutine = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load more"),
    );
    expect(loadMoreRoutine).toBeDefined();
    await act(async () => {
      loadMoreRoutine!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Routine runs"] li')).toHaveLength(100);
    });

    // Switching routineId without unmounting must immediately request limit=50 (never 100)
    // and clear routine-1's rows while routine-2 loads.
    await render({ routineId: "routine-2" });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Loading routine runs…");
    });
    expect(container.textContent).not.toContain("Alpha 0");
    expect(routinesApi.listRuns).toHaveBeenLastCalledWith(
      "routine-2",
      50,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await act(async () => {
      resolveRoutineTwo?.([makeRoutineRun(0, "Beta")]);
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Beta 0");
    });
  });

  it("polls while focused and stops polling when unfocused for both runs and routine runs", async () => {
    vi.mocked(heartbeatsApi.list).mockResolvedValue([makeRun(0)]);
    vi.mocked(routinesApi.listRuns).mockResolvedValue([makeRoutineRun(0, "Alpha")]);

    vi.useFakeTimers();
    try {
      focusManager.setFocused(true);
      const { unmount } = await renderAuditRuns();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(heartbeatsApi.list).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(heartbeatsApi.list).toHaveBeenCalledTimes(2);

      await act(async () => {
        focusManager.setFocused(false);
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(heartbeatsApi.list).toHaveBeenCalledTimes(2);
      await unmount();

      focusManager.setFocused(true);
      const routineRender = await renderAuditRuns({ routineId: "routine-1" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(routinesApi.listRuns).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(routinesApi.listRuns).toHaveBeenCalledTimes(2);

      await act(async () => {
        focusManager.setFocused(false);
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(routinesApi.listRuns).toHaveBeenCalledTimes(2);
      await routineRender.unmount();
    } finally {
      focusManager.setFocused(true);
      vi.useRealTimers();
    }
  });

  it("guards Load more while runs are actively refetching", async () => {
    const allRuns = Array.from({ length: 100 }, (_, idx) => makeRun(idx));
    let resolveRefetch: ((rows: HeartbeatRun[]) => void) | undefined;
    let callCount = 0;

    vi.mocked(heartbeatsApi.list).mockImplementation(async (_companyId, _agentId, limit) => {
      callCount += 1;
      if (callCount === 2) {
        return new Promise<HeartbeatRun[]>((resolve) => {
          resolveRefetch = resolve;
        });
      }
      return allRuns.slice(0, limit ?? 50);
    });

    const { container, queryClient } = await renderAuditRuns();
    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(50);
    });

    const runsQuery = queryClient.getQueryCache().find({
      queryKey: [...queryKeys.audit.runs("company-1", null), 50],
    });
    expect(
      (runsQuery?.options as { refetchIntervalInBackground?: boolean } | undefined)
        ?.refetchIntervalInBackground,
    ).toBe(false);

    const findLoadMore = () =>
      Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Load more"),
      );
    expect(findLoadMore()?.disabled).toBe(false);

    let refetchPromise: Promise<void> | undefined;
    await act(async () => {
      refetchPromise = queryClient.refetchQueries({
        queryKey: [...queryKeys.audit.runs("company-1", null), 50],
      });
    });

    await vi.waitFor(() => {
      expect(heartbeatsApi.list).toHaveBeenCalledTimes(2);
      expect(findLoadMore()?.disabled).toBe(true);
    });

    await act(async () => {
      findLoadMore()!.click();
    });
    expect(heartbeatsApi.list).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRefetch?.(allRuns.slice(0, 50));
      await refetchPromise;
    });

    await vi.waitFor(() => {
      expect(findLoadMore()?.disabled).toBe(false);
    });
    await act(async () => {
      findLoadMore()!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(100);
    });
  });

  it("guards Load more while routine runs are actively refetching", async () => {
    const allRoutineRuns = Array.from({ length: 100 }, (_, idx) => makeRoutineRun(idx, "Alpha"));
    let resolveRefetch: ((rows: RoutineRunSummary[]) => void) | undefined;
    let callCount = 0;

    vi.mocked(routinesApi.listRuns).mockImplementation(async (_routineId, limit) => {
      callCount += 1;
      if (callCount === 2) {
        return new Promise<RoutineRunSummary[]>((resolve) => {
          resolveRefetch = resolve;
        });
      }
      return allRoutineRuns.slice(0, limit ?? 50);
    });

    const { container, queryClient } = await renderAuditRuns({ routineId: "routine-1" });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Routine runs"] li')).toHaveLength(50);
    });

    const routineRunsQuery = queryClient.getQueryCache().find({
      queryKey: [...queryKeys.routines.runs("routine-1"), "audit", 50],
    });
    expect(
      (routineRunsQuery?.options as { refetchIntervalInBackground?: boolean } | undefined)
        ?.refetchIntervalInBackground,
    ).toBe(false);

    const findLoadMore = () =>
      Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Load more"),
      );
    expect(findLoadMore()?.disabled).toBe(false);

    let refetchPromise: Promise<void> | undefined;
    await act(async () => {
      refetchPromise = queryClient.refetchQueries({
        queryKey: [...queryKeys.routines.runs("routine-1"), "audit", 50],
      });
    });

    await vi.waitFor(() => {
      expect(routinesApi.listRuns).toHaveBeenCalledTimes(2);
      expect(findLoadMore()?.disabled).toBe(true);
    });

    await act(async () => {
      findLoadMore()!.click();
    });
    expect(routinesApi.listRuns).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRefetch?.(allRoutineRuns.slice(0, 50));
      await refetchPromise;
    });

    await vi.waitFor(() => {
      expect(findLoadMore()?.disabled).toBe(false);
    });
    await act(async () => {
      findLoadMore()!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Routine runs"] li')).toHaveLength(100);
    });
  });
});
