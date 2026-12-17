// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, HeartbeatRun, RoutineRunSummary } from "@paperclipai/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentsApi } from "@/api/agents";
import { heartbeatsApi } from "@/api/heartbeats";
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

vi.mock("@/api/routines", () => ({
  routinesApi: {
    listRuns: vi.fn(),
  },
}));

vi.mock("./AgentScopedRuns", () => ({
  AgentScopedRuns: ({ runs }: { runs: HeartbeatRun[] }) => (
    <ul data-testid="agent-scoped-runs">
      {runs.map((run) => (
        <li key={run.id}>{run.id}</li>
      ))}
    </ul>
  ),
}));

function makeRun(index: number, overrides: Partial<HeartbeatRun> = {}): HeartbeatRun {
  return {
    id: `run-${String(index).padStart(3, "0")}-uuid`,
    companyId: "company-1",
    agentId: "agent-1",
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

function makeRoutineRun(index: number): RoutineRunSummary {
  return {
    id: `routine-run-${index}`,
    status: "succeeded",
    source: "schedule",
    triggeredAt: new Date(Date.UTC(2026, 6, 1, 12, 0, 0) - index * 1000).toISOString(),
    trigger: { label: `Trigger ${index}` },
    linkedIssue: null,
  } as unknown as RoutineRunSummary;
}

let cleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
  setMockSearchParams.mockClear();
  vi.mocked(agentsApi.list).mockReset();
  vi.mocked(heartbeatsApi.list).mockReset();
  vi.mocked(routinesApi.listRuns).mockReset();
  vi.mocked(agentsApi.list).mockResolvedValue([
    { id: "agent-1", name: "Builder" } as Agent,
  ]);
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
  it("loads initial page with limit=50, expands via Load more with offset=50, and suppresses focus refetches", async () => {
    const firstPage = Array.from({ length: 50 }, (_, idx) => makeRun(idx));
    const secondPage = Array.from({ length: 12 }, (_, idx) => makeRun(50 + idx));

    vi.mocked(heartbeatsApi.list).mockImplementation(async (_companyId, _agentId, _limit, options) => {
      return options?.offset === 50 ? secondPage : firstPage;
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

    // Load more button fetches next page via offset=50 and disappears once fewer than 50 rows return.
    const loadMoreButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load more"),
    );
    expect(loadMoreButton).toBeDefined();

    await act(async () => {
      loadMoreButton!.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('ul[aria-label="Recent runs"] li')).toHaveLength(62);
    });

    expect(heartbeatsApi.list).toHaveBeenCalledTimes(2);
    expect(heartbeatsApi.list).toHaveBeenLastCalledWith(
      "company-1",
      undefined,
      50,
      expect.objectContaining({
        summary: true,
        offset: 50,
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

  it("supports lockedAgentId progressive loading and forwards signal for routine runs", async () => {
    const agentRuns = Array.from({ length: 50 }, (_, idx) => makeRun(idx, { agentId: "agent-1" }));
    vi.mocked(heartbeatsApi.list).mockResolvedValue(agentRuns);

    const { container, unmount } = await renderAuditRuns({ lockedAgentId: "agent-1", hideHeader: true });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="agent-scoped-runs"] li')).toHaveLength(50);
    });
    expect(heartbeatsApi.list).toHaveBeenCalledWith(
      "company-1",
      "agent-1",
      50,
      expect.objectContaining({ summary: true, signal: expect.any(AbortSignal) }),
    );
    await unmount();

    vi.mocked(routinesApi.listRuns).mockResolvedValue([makeRoutineRun(0)]);
    const routineRender = await renderAuditRuns({ routineId: "routine-1" });
    await vi.waitFor(() => {
      expect(routineRender.container.querySelectorAll('ul[aria-label="Routine runs"] li')).toHaveLength(1);
    });
    expect(routinesApi.listRuns).toHaveBeenCalledWith(
      "routine-1",
      50,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});
