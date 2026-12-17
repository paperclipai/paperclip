// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, CompactIssue, HeartbeatRun, RoutineRunSummary } from "@paperclipai/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentsApi } from "@/api/agents";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { routinesApi } from "@/api/routines";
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
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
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
  };

  cleanup = async () => {
    await unmount();
    container.remove();
    queryClient.clear();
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

describe("AuditRuns progressive pagination and abort behavior", () => {
  it("loads initial page with limit=50, expands across 250+ runs with overlapping IDs deduplicated, and suppresses focus refetches", async () => {
    // 5 full pages + 1 partial page = 262 fetched rows with 10 overlapping IDs across page boundaries => 252 unique runs.
    const pageOffsets = [0, 50, 100, 150, 200, 250];
    const pagesByOffset = new Map<number, HeartbeatRun[]>([
      [0, Array.from({ length: 50 }, (_, idx) => makeRun(idx))],
      [50, Array.from({ length: 50 }, (_, idx) => makeRun(48 + idx))], // overlaps 48, 49
      [100, Array.from({ length: 50 }, (_, idx) => makeRun(96 + idx))], // overlaps 96, 97
      [150, Array.from({ length: 50 }, (_, idx) => makeRun(144 + idx))], // overlaps 144, 145
      [200, Array.from({ length: 50 }, (_, idx) => makeRun(192 + idx))], // overlaps 192, 193
      [250, Array.from({ length: 12 }, (_, idx) => makeRun(240 + idx))], // overlaps 240, 241
    ]);

    vi.mocked(heartbeatsApi.list).mockImplementation(async (_companyId, _agentId, _limit, options) => {
      return pagesByOffset.get(options?.offset ?? 0) ?? [];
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

    // Click Load more through all remaining pages.
    for (let pageIdx = 1; pageIdx < pageOffsets.length; pageIdx++) {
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
    }

    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(252);
    });

    expect(heartbeatsApi.list).toHaveBeenCalledTimes(pageOffsets.length);
    expect(heartbeatsApi.list).toHaveBeenLastCalledWith(
      "company-1",
      undefined,
      50,
      expect.objectContaining({
        summary: true,
        offset: 250,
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

  it("renders real AgentScopedRuns across multiple pages with bounded task batching", async () => {
    const pagesByOffset = new Map<number, HeartbeatRun[]>([
      [0, Array.from({ length: 50 }, (_, idx) => makeRun(idx, { agentId: "agent-1" }))],
      [50, Array.from({ length: 50 }, (_, idx) => makeRun(50 + idx, { agentId: "agent-1" }))],
      [100, Array.from({ length: 25 }, (_, idx) => makeRun(100 + idx, { agentId: "agent-1" }))],
    ]);
    vi.mocked(heartbeatsApi.list).mockImplementation(async (_companyId, _agentId, _limit, options) => {
      return pagesByOffset.get(options?.offset ?? 0) ?? [];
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

    for (let step = 0; step < 2; step++) {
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
    }

    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(125);
    });
    // Real AgentScopedRuns batches 125 task IDs into 2 bounded 100-item requests (no per-row fan-out).
    const lastBatchSizes = vi.mocked(issuesApi.listCompact).mock.calls.map((call) => ((call[1]?.ids ?? []) as string[]).length);
    expect(lastBatchSizes.every((size) => size <= 100)).toBe(true);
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
});
