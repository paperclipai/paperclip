// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";

const { pushToast, companySelection, routeSelection } = vi.hoisted(() => ({
  pushToast: vi.fn(),
  companySelection: { id: "company-1" },
  routeSelection: { pathname: "/activity/costs", search: "" },
}));
const { sessionRead, healthRead } = vi.hoisted(() => ({
  sessionRead: vi.fn(),
  healthRead: vi.fn(),
}));
vi.mock("./CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: companySelection.id,
    selectedCompany: { id: companySelection.id },
  }),
}));
vi.mock("./ToastContext", () => ({ useToastActions: () => ({ pushToast }) }));
vi.mock("../lib/router", () => ({ useLocation: () => routeSelection }));
vi.mock("../api/auth", () => ({ authApi: { getSession: sessionRead } }));
vi.mock("../api/health", () => ({ healthApi: { get: healthRead } }));

import {
  LiveUpdatesProvider,
  __liveUpdatesTestUtils,
} from "./LiveUpdatesProvider";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY = "company-1";
const ACTOR = { userId: "viewer", agentId: null };
const COSTS_THROTTLE_MS = 5_000;

class MockSocket {
  static instances: MockSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<{ type: string; revision?: number }> = [];
  constructor() {
    MockSocket.instances.push(this);
  }
  send(encoded: string) {
    this.sent.push(JSON.parse(encoded));
  }
  close() {
    this.readyState = 3;
  }
}

function makeLiveEvent(
  type: LiveEvent["type"],
  payload: Record<string, unknown>,
  companyId = COMPANY,
): LiveEvent {
  return {
    id: Math.floor(Math.random() * 100_000),
    companyId,
    type,
    createdAt: new Date().toISOString(),
    payload,
  };
}

function makeGate() {
  return {
    cooldownHits: new Map<string, number[]>(),
    suppressUntil: 0,
    observedRunOutcomes: new Set<string>(),
  };
}

function isCostsInvalidationCall(call: unknown[]): boolean {
  const filters = call[0] as { queryKey?: readonly unknown[] } | undefined;
  return Array.isArray(filters?.queryKey) && filters.queryKey[0] === "costs";
}

describe("LiveUpdatesProvider costs invalidation throttling", () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    companySelection.id = COMPANY;
    routeSelection.pathname = "/activity/costs";
    routeSelection.search = "";
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    sessionRead.mockReset().mockResolvedValue({
      user: { id: "viewer" },
      session: { id: "session-1", userId: "viewer" },
    });
    healthRead.mockReset().mockResolvedValue({ deploymentMode: "authenticated" });
    MockSocket.instances = [];
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    client.setQueryData(queryKeys.auth.session, {
      user: { id: "viewer" },
      session: { id: "session-1", userId: "viewer" },
    });
    client.setQueryData(queryKeys.health, { deploymentMode: "authenticated" });
  });

  afterEach(() => {
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("does not invalidate costs queries on heartbeat.run.queued or non-terminal heartbeat.run.status events", async () => {
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const gate = makeGate();

    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("heartbeat.run.queued", { runId: "run-1", agentId: "agent-1", status: "queued" }),
      () => null,
      gate,
      ACTOR,
    );

    for (const status of ["queued", "claimed", "running", "scheduled_retry"]) {
      __liveUpdatesTestUtils.handleLiveEvent(
        client,
        COMPANY,
        "/activity/costs",
        makeLiveEvent("heartbeat.run.status", { runId: "run-1", agentId: "agent-1", status }),
        () => null,
        gate,
        ACTOR,
      );
    }

    await vi.advanceTimersByTimeAsync(COSTS_THROTTLE_MS * 2);

    const costsCalls = invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call));
    expect(costsCalls).toHaveLength(0);
  });

  it("never aborts in-flight /costs/* queries and coalesces bursts of cost_event and terminal run statuses with cancelRefetch: false", async () => {
    const abortedSignals: boolean[] = [];
    let resolveSummary!: (value: { total: number }) => void;
    let resolveByAgent!: (value: unknown[]) => void;

    const summaryQueryFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener("abort", () => abortedSignals.push(true));
      if (summaryQueryFn.mock.calls.length === 1) {
        return new Promise<{ total: number }>((resolve) => {
          resolveSummary = resolve;
        });
      }
      return Promise.resolve({ total: 42 });
    });

    const byAgentQueryFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener("abort", () => abortedSignals.push(true));
      if (byAgentQueryFn.mock.calls.length === 1) {
        return new Promise<unknown[]>((resolve) => {
          resolveByAgent = resolve;
        });
      }
      return Promise.resolve([{ agentId: "agent-1", spend: 42 }]);
    });

    const summaryObserver = new QueryObserver(client, {
      queryKey: ["costs", COMPANY, "summary"],
      queryFn: summaryQueryFn,
      staleTime: Infinity,
    });
    const byAgentObserver = new QueryObserver(client, {
      queryKey: ["costs", COMPANY, "by-agent"],
      queryFn: byAgentQueryFn,
      staleTime: Infinity,
    });
    const unsubSummary = summaryObserver.subscribe(() => {});
    const unsubByAgent = byAgentObserver.subscribe(() => {});

    // Initial mount fetches are now in-flight.
    expect(summaryQueryFn).toHaveBeenCalledTimes(1);
    expect(byAgentQueryFn).toHaveBeenCalledTimes(1);

    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const gate = makeGate();

    // Burst of cost_event and terminal heartbeat statuses while mount fetches are in-flight.
    for (let i = 0; i < 4; i += 1) {
      __liveUpdatesTestUtils.handleLiveEvent(
        client,
        COMPANY,
        "/activity/costs",
        makeLiveEvent("activity.logged", { entityType: "cost_event", entityId: `ce-${i}`, action: "cost.recorded" }),
        () => null,
        gate,
        ACTOR,
      );
    }
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("heartbeat.run.status", { runId: "run-1", agentId: "agent-1", status: "succeeded" }),
      () => null,
      gate,
      ACTOR,
    );
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("heartbeat.run.status", { runId: "run-2", agentId: "agent-1", status: "failed" }),
      () => null,
      gate,
      ACTOR,
    );

    // Mount fetches must not have been cancelled or restarted mid-flight.
    expect(abortedSignals).toHaveLength(0);
    expect(summaryQueryFn).toHaveBeenCalledTimes(1);
    expect(byAgentQueryFn).toHaveBeenCalledTimes(1);

    // Complete initial mount fetches.
    resolveSummary({ total: 10 });
    resolveByAgent([{ agentId: "agent-1", spend: 10 }]);
    await Promise.resolve();
    await Promise.resolve();

    // Advance past the throttle window: exactly one coalesced trailing invalidation with cancelRefetch: false.
    await vi.advanceTimersByTimeAsync(COSTS_THROTTLE_MS);

    const costsCalls = invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call));
    expect(costsCalls).toHaveLength(1);
    expect(costsCalls[0]?.[0]).toEqual({ queryKey: ["costs", COMPANY] });
    expect(costsCalls[0]?.[1]).toEqual({ cancelRefetch: false });
    expect(summaryQueryFn).toHaveBeenCalledTimes(2);
    expect(byAgentQueryFn).toHaveBeenCalledTimes(2);

    unsubSummary();
    unsubByAgent();
  });

  it("keeps a pending refresh until a slow in-flight costs request settles past the throttle timer", async () => {
    const abortedSignals: boolean[] = [];
    let resolveSlowRead!: (value: { total: number }) => void;

    const summaryQueryFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener("abort", () => abortedSignals.push(true));
      if (summaryQueryFn.mock.calls.length === 1) {
        return new Promise<{ total: number }>((resolve) => {
          resolveSlowRead = resolve;
        });
      }
      return Promise.resolve({ total: 99 });
    });

    const observer = new QueryObserver(client, {
      queryKey: ["costs", COMPANY, "summary"],
      queryFn: summaryQueryFn,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    expect(summaryQueryFn).toHaveBeenCalledTimes(1);

    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const gate = makeGate();

    // A cost_event arrives while the slow initial read is still in-flight.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("activity.logged", { entityType: "cost_event", entityId: "ce-slow-1", action: "cost.recorded" }),
      () => null,
      gate,
      ACTOR,
    );

    // Advance past the throttle window while the initial request is STILL unresolved.
    await vi.advanceTimersByTimeAsync(COSTS_THROTTLE_MS);
    expect(abortedSignals).toHaveLength(0);
    expect(summaryQueryFn).toHaveBeenCalledTimes(1);
    expect(invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call))).toHaveLength(0);

    // Another cost_event arriving while awaiting settle coalesces into the same post-settle refresh.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("activity.logged", { entityType: "cost_event", entityId: "ce-slow-2", action: "cost.recorded" }),
      () => null,
      gate,
      ACTOR,
    );

    // Now the slow initial read finishes with pre-event data; the deferred refresh must fire once.
    resolveSlowRead({ total: 10 });
    await vi.advanceTimersByTimeAsync(0);

    const costsCalls = invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call));
    expect(costsCalls).toHaveLength(1);
    expect(costsCalls[0]?.[0]).toEqual({ queryKey: ["costs", COMPANY] });
    expect(costsCalls[0]?.[1]).toEqual({ cancelRefetch: false });
    expect(summaryQueryFn).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(["costs", COMPANY, "summary"])).toEqual({ total: 99 });

    unsubscribe();
  });

  it("coalesces rapid terminal run and cost_event bursts into leading + single trailing invalidation per company", async () => {
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const gate = makeGate();

    // Leading edge fires immediately after a quiet window with cancelRefetch: false.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("activity.logged", { entityType: "cost_event", entityId: "ce-1", action: "cost.recorded" }),
      () => null,
      gate,
      ACTOR,
    );
    expect(invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call))).toHaveLength(1);
    expect(invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call))[0]?.[1]).toEqual({
      cancelRefetch: false,
    });

    // Subsequent burst within the throttle window collapses into one trailing flush.
    await vi.advanceTimersByTimeAsync(500);
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("heartbeat.run.status", { runId: "run-1", agentId: "agent-1", status: "succeeded" }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(500);
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("heartbeat.run.status", { runId: "run-2", agentId: "agent-1", status: "timed_out" }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(500);
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/activity/costs",
      makeLiveEvent("activity.logged", { entityType: "cost_event", entityId: "ce-2", action: "cost.recorded" }),
      () => null,
      gate,
      ACTOR,
    );

    // Still only the leading invalidation before the throttle window ends.
    expect(invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call))).toHaveLength(1);

    // Remaining window elapses -> single trailing invalidation.
    await vi.advanceTimersByTimeAsync(COSTS_THROTTLE_MS);
    const costsCalls = invalidateSpy.mock.calls.filter((call) => isCostsInvalidationCall(call));
    expect(costsCalls).toHaveLength(2);
    expect(costsCalls[1]?.[0]).toEqual({ queryKey: ["costs", COMPANY] });
    expect(costsCalls[1]?.[1]).toEqual({ cancelRefetch: false });
  });

  it("keeps live.resync working and cancels pending costs invalidation timers on provider unmount", async () => {
    vi.stubGlobal("WebSocket", MockSocket);
    const container = document.createElement("div");
    const root: Root = createRoot(container);
    const costsRead = vi.fn(async () => ({ total: 100 }));

    function CostsView() {
      const { data } = useQuery({
        queryKey: ["costs", COMPANY, "summary"],
        queryFn: costsRead,
      });
      return <span>{data?.total ?? 0}</span>;
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <LiveUpdatesProvider>
              <CostsView />
            </LiveUpdatesProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => vi.advanceTimersByTimeAsync(1));

      const socket = MockSocket.instances.at(-1)!;
      expect(socket).toBeDefined();

      // Open the socket and complete capabilities/subscribe handshake.
      const deliver = async (type: string, extras: Record<string, unknown> = {}) => {
        await act(async () => {
          socket.onmessage?.({ data: JSON.stringify({ type, version: 1, ...extras }) });
        });
        await act(async () => vi.advanceTimersByTimeAsync(1));
      };
      await act(async () => {
        socket.onopen?.();
        await vi.advanceTimersByTimeAsync(1);
      });
      await deliver("live.capabilities", { capabilities: ["run-interests"] });
      await deliver("live.subscribed", { revision: socket.sent.at(-1)!.revision });
      expect(costsRead).toHaveBeenCalledTimes(1);

      // live.resync still reconciles active costs queries once the replacement revision is ACKed.
      const resyncRevision = socket.sent.at(-1)!.revision;
      await deliver("live.resync", { revision: resyncRevision });
      await deliver("live.subscribed", { revision: socket.sent.at(-1)!.revision });
      expect(costsRead).toHaveBeenCalledTimes(2);

      // Deliver a cost_event right after the fresh read -> schedules a pending trailing timer.
      const invalidateSpy = vi.spyOn(client, "invalidateQueries");
      await act(async () => {
        socket.onmessage?.({
          data: JSON.stringify(
            makeLiveEvent("activity.logged", {
              entityType: "cost_event",
              entityId: "ce-unmount",
              action: "cost.recorded",
            }),
          ),
        });
      });

      // Unmount before the trailing throttle window fires.
      await act(async () => {
        root.unmount();
      });

      invalidateSpy.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(COSTS_THROTTLE_MS * 2);
      });

      const postUnmountCostsCalls = invalidateSpy.mock.calls.filter((call) =>
        isCostsInvalidationCall(call),
      );
      expect(postUnmountCostsCalls).toHaveLength(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
