// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, HeartbeatRun, RoutineRunSummary } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { AuditRuns } from "./AuditRuns";

const state = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listHeartbeats: vi.fn(),
  listRoutineRuns: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => state.listAgents(...args),
  },
}));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: {
    list: (...args: unknown[]) => state.listHeartbeats(...args),
  },
}));

vi.mock("@/api/routines", () => ({
  routinesApi: {
    listRuns: (...args: unknown[]) => state.listRoutineRuns(...args),
  },
}));

vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useSearchParams: () => [new URLSearchParams(), vi.fn()] as const,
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

describe("AuditRuns page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let connectivity: ConnectivityStore;

  beforeEach(() => {
    state.listAgents.mockReset();
    state.listHeartbeats.mockReset();
    state.listRoutineRuns.mockReset();
    state.usePageContentReady.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    connectivity = createConnectivityStore({
      probe: async () => ({ reachable: true }),
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    connectivity.dispose();
    queryClient.clear();
    container.remove();
  });

  async function renderNode(node: ReactNode) {
    await act(async () => {
      root.render(
        <ConnectivityProvider store={connectivity}>
          <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
  }

  async function flush() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
    }
  }

  it("marks ready once heartbeat runs settle without waiting for slow agents roster", async () => {
    const runsDeferred = deferred<HeartbeatRun[]>();
    const agentsDeferred = deferred<Agent[]>();
    state.listHeartbeats.mockReturnValue(runsDeferred.promise);
    state.listAgents.mockReturnValue(agentsDeferred.promise);

    await renderNode(<AuditRuns companyId="company-1" />);
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    runsDeferred.resolve([]);
    await flush();

    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
  });

  it("stays unready while offline reconnecting without data and marks ready on non-transient error", async () => {
    state.listAgents.mockResolvedValue([]);
    state.listHeartbeats.mockRejectedValueOnce(new ApiError("Service unavailable", 503, null));
    connectivity.setBrowserOnline(false);

    await renderNode(<AuditRuns companyId="company-1" />);
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    connectivity.setBrowserOnline(true);
    connectivity.reportSuccess();
    state.listHeartbeats.mockRejectedValueOnce(new ApiError("Internal error", 500, null));
    await queryClient.resetQueries({ queryKey: ["audit"] });
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
  });

  it("tracks routine runs readiness when routineId is provided and disables gate when empty", async () => {
    const routineDeferred = deferred<RoutineRunSummary[]>();
    state.listRoutineRuns.mockReturnValue(routineDeferred.promise);

    await renderNode(<AuditRuns companyId="company-1" routineId="routine-1" />);
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    routineDeferred.resolve([]);
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);

    await renderNode(<AuditRuns companyId="" />);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: false });
  });
});
