// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeartbeatRun } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { markRunObservedLive } from "@/lib/heartbeat-run-cache";
import { LogViewer } from "./LogViewer";

const listEventsMock = vi.hoisted(() => vi.fn());
const readLogMock = vi.hoisted(() => vi.fn());
const workspaceOperationsMock = vi.hoisted(() => vi.fn());
const getGeneralSettingsMock = vi.hoisted(() => vi.fn());
const getCurrentBoardAccessMock = vi.hoisted(() => vi.fn());
const getRunDecisionLookupMock = vi.hoisted(() => vi.fn());
const streamState = vi.hoisted(() => ({ healthy: true, epoch: 0 }));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: {
    events: (...args: unknown[]) => listEventsMock(...args),
    log: (...args: unknown[]) => readLogMock(...args),
    workspaceOperations: (...args: unknown[]) => workspaceOperationsMock(...args),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getGeneral: () => getGeneralSettingsMock(),
  },
}));

vi.mock("@/api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/access")>();
  return {
    ...actual,
    accessApi: {
      getCurrentBoardAccess: () => getCurrentBoardAccessMock(),
    },
  };
});

vi.mock("@/api/tools", () => ({
  toolsApi: {
    getRunDecisionLookup: (...args: unknown[]) => getRunDecisionLookupMock(...args),
  },
}));

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTranscriptLiveStream: () => ({ healthy: streamState.healthy, epoch: streamState.epoch }),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

function makeRun(overrides: Partial<HeartbeatRun> = {}): HeartbeatRun {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "run-1",
    companyId: "company-1",
    agentId: "agent-1",
    invocationSource: "on_demand",
    triggerDetail: null,
    status: "running",
    startedAt: now,
    finishedAt: null,
    error: null,
    wakeupRequestId: null,
    exitCode: null,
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
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as unknown as HeartbeatRun;
}

describe("LogViewer persisted log polling", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ConnectivityStore;
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    streamState.healthy = true;
    streamState.epoch = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    listEventsMock.mockResolvedValue([]);
    workspaceOperationsMock.mockResolvedValue([]);
    getGeneralSettingsMock.mockResolvedValue({ censorUsernameInLogs: false });
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [],
    });
    getRunDecisionLookupMock.mockResolvedValue({ decisions: [] });
    readLogMock.mockRejectedValue(new ApiError("Run log not found", 404, { error: "Run log not found" }));
    store = createConnectivityStore({
      probe: async () => ({ reachable: true, retryAfterMs: null }),
      browserOnline: true,
    });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    flushSync(() => root?.unmount());
    container.remove();
    store?.dispose();
    vi.clearAllMocks();
  });

  async function renderViewer(node: ReactNode) {
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <QueryClientProvider client={client}>{node}</QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
  }

  it("does not request /log while live stream is healthy and run.logRef is null", async () => {
    await renderViewer(<LogViewer run={makeRun({ status: "running", logRef: null })} adapterType="process" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });

    expect(readLogMock).not.toHaveBeenCalled();
  });

  it("probes /log once when stream is unhealthy without logRef, stops on 404, and resumes when logRef arrives", async () => {
    streamState.healthy = false;
    await renderViewer(<LogViewer run={makeRun({ status: "running", logRef: null })} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(1);

    // Should NOT keep hammering /log every 2s after receiving 404 without a logRef.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(readLogMock).toHaveBeenCalledTimes(1);

    // Once run.logRef becomes truthy, persisted log fetching resumes.
    readLogMock.mockResolvedValueOnce({
      runId: "run-1",
      store: "local_file",
      logRef: "runs/run-1.ndjson",
      content: `${JSON.stringify({ ts: "2026-01-01T00:00:01.000Z", stream: "stdout", chunk: "hello world\n" })}\n`,
      nextOffset: undefined,
    });
    await renderViewer(<LogViewer run={makeRun({ status: "running", logRef: "runs/run-1.ndjson" })} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(2);
  });

  it("keeps polling fallback shell logs when stream is unhealthy and /log returns 200", async () => {
    streamState.healthy = false;
    readLogMock.mockResolvedValue({
      runId: "run-1",
      store: "local_file",
      logRef: "runs/run-1.ndjson",
      content: "",
      nextOffset: 0,
    });

    await renderViewer(<LogViewer run={makeRun({ status: "running", logRef: null })} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(readLogMock).toHaveBeenCalledTimes(2);
  });

  it("polls workspace operations at 10s cadence on live runs instead of 2s, and stops on completed runs", async () => {
    await renderViewer(<LogViewer run={makeRun({ status: "running", logRef: null })} adapterType="process" />);
    expect(workspaceOperationsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(workspaceOperationsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500);
    });
    expect(workspaceOperationsMock).toHaveBeenCalledTimes(2);

    workspaceOperationsMock.mockClear();
    await renderViewer(<LogViewer run={makeRun({ id: "run-2", status: "succeeded", logRef: null })} adapterType="process" />);
    expect(workspaceOperationsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(workspaceOperationsMock).toHaveBeenCalledTimes(1);
  });

  it("caches terminal run log pages across warm unmount/remount revisits including paginated load-more", async () => {
    const line0 = `${JSON.stringify({ ts: "2026-01-01T00:00:01.000Z", stream: "stdout", chunk: "page-zero-line\n" })}\n`;
    const line1 = `${JSON.stringify({ ts: "2026-01-01T00:00:02.000Z", stream: "stdout", chunk: "page-one-line\n" })}\n`;
    readLogMock.mockImplementation(async (_runId: string, offset: number) => {
      if (offset === 0) {
        return {
          runId: "run-term-1",
          store: "local_file",
          logRef: "runs/run-term-1.ndjson",
          content: line0,
          nextOffset: 2048,
        };
      }
      return {
        runId: "run-term-1",
        store: "local_file",
        logRef: "runs/run-term-1.ndjson",
        content: line1,
        nextOffset: undefined,
      };
    });

    const terminalRun = makeRun({
      id: "run-term-1",
      status: "succeeded",
      logRef: "runs/run-term-1.ndjson",
      logBytes: 4096,
    });

    await renderViewer(<LogViewer run={terminalRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("page-zero-line");

    const loadMoreButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load more log"),
    );
    expect(loadMoreButton).toBeTruthy();
    await act(async () => {
      loadMoreButton?.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(readLogMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("page-one-line");

    // Warm revisit: unmount and remount the same terminal run -> 0 repeat /log calls.
    await renderViewer(<div />);
    await renderViewer(<LogViewer run={terminalRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("page-zero-line");

    // Paginated offset also hits cache on warm revisit.
    const loadMoreButtonAgain = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load more log"),
    );
    expect(loadMoreButtonAgain).toBeTruthy();
    await act(async () => {
      loadMoreButtonAgain?.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(readLogMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("page-one-line");

    // Failed terminal runs are also cached on warm revisit.
    readLogMock.mockClear();
    const failedRun = makeRun({
      id: "run-term-failed",
      status: "failed",
      logRef: "runs/run-term-failed.ndjson",
      logBytes: 512,
    });
    await renderViewer(<LogViewer run={failedRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(1);
    await renderViewer(<div />);
    await renderViewer(<LogViewer run={failedRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(1);
  });

  it("refetches terminal log pages when logBytes changes or after live observation, and keeps live transitions uncached", async () => {
    const initialLine = `${JSON.stringify({ ts: "2026-01-01T00:00:01.000Z", stream: "stdout", chunk: "initial-bytes\n" })}\n`;
    const flushedLine = `${JSON.stringify({ ts: "2026-01-01T00:00:02.000Z", stream: "stdout", chunk: "flushed-bytes\n" })}\n`;
    const refreshedLine = `${JSON.stringify({ ts: "2026-01-01T00:00:03.000Z", stream: "stdout", chunk: "refreshed-after-live\n" })}\n`;

    readLogMock
      .mockResolvedValueOnce({
        runId: "run-flush",
        store: "local_file",
        logRef: "runs/run-flush.ndjson",
        content: initialLine,
        nextOffset: undefined,
      })
      .mockResolvedValueOnce({
        runId: "run-flush",
        store: "local_file",
        logRef: "runs/run-flush.ndjson",
        content: flushedLine,
        nextOffset: undefined,
      })
      .mockResolvedValueOnce({
        runId: "run-flush",
        store: "local_file",
        logRef: "runs/run-flush.ndjson",
        content: refreshedLine,
        nextOffset: undefined,
      });

    // 1. Initial terminal fetch at logBytes=1024
    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-flush", status: "succeeded", logRef: "runs/run-flush.ndjson", logBytes: 1024 })}
        adapterType="process"
      />,
    );
    expect(readLogMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("initial-bytes");

    // 2. Final log flush updates logBytes -> cache miss, fetches fresh bytes
    await renderViewer(<div />);
    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-flush", status: "succeeded", logRef: "runs/run-flush.ndjson", logBytes: 2048 })}
        adapterType="process"
      />,
    );
    expect(readLogMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("flushed-bytes");

    // 3. Revisit after run was observed live -> invalidates cached pages once, then caches
    await renderViewer(<div />);
    markRunObservedLive(client, "log-viewer", "run-flush");
    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-flush", status: "succeeded", logRef: "runs/run-flush.ndjson", logBytes: 2048 })}
        adapterType="process"
      />,
    );
    expect(readLogMock).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("refreshed-after-live");

    // Subsequent warm revisit hits the refreshed cache (0 new calls)
    await renderViewer(<div />);
    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-flush", status: "succeeded", logRef: "runs/run-flush.ndjson", logBytes: 2048 })}
        adapterType="process"
      />,
    );
    expect(readLogMock).toHaveBeenCalledTimes(3);

    // 4. In-session live -> terminal transition fetches fresh uncached log bytes
    readLogMock.mockClear();
    readLogMock.mockResolvedValue({
      runId: "run-live-transition",
      store: "local_file",
      logRef: "runs/run-live-transition.ndjson",
      content: initialLine,
      nextOffset: undefined,
    });
    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-live-transition", status: "running", logRef: "runs/run-live-transition.ndjson", logBytes: 128 })}
        adapterType="process"
      />,
    );
    expect(readLogMock).toHaveBeenCalledTimes(1);

    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-live-transition", status: "succeeded", logRef: "runs/run-live-transition.ndjson", logBytes: 256 })}
        adapterType="process"
      />,
    );
    expect(readLogMock).toHaveBeenCalledTimes(2);
  });

  it("never caches log pages for live running runs and aborts in-flight cached terminal reads on unmount", async () => {
    const liveLine = `${JSON.stringify({ ts: "2026-01-01T00:00:01.000Z", stream: "stdout", chunk: "live-line\n" })}\n`;
    readLogMock.mockResolvedValue({
      runId: "run-live-uncached",
      store: "local_file",
      logRef: "runs/run-live-uncached.ndjson",
      content: liveLine,
      nextOffset: undefined,
    });

    const liveRun = makeRun({
      id: "run-live-uncached",
      status: "running",
      logRef: "runs/run-live-uncached.ndjson",
      logBytes: 256,
    });
    await renderViewer(<LogViewer run={liveRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(1);

    await renderViewer(<div />);
    await renderViewer(<LogViewer run={liveRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(2);

    // Terminal runs whose final logBytes is unknown (null) stay uncached
    readLogMock.mockClear();
    const unfinalizedTerminalRun = makeRun({
      id: "run-term-null-bytes",
      status: "succeeded",
      logRef: "runs/run-term-null-bytes.ndjson",
      logBytes: null,
    });
    await renderViewer(<LogViewer run={unfinalizedTerminalRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(1);

    await renderViewer(<div />);
    await renderViewer(<LogViewer run={unfinalizedTerminalRun} adapterType="process" />);
    expect(readLogMock).toHaveBeenCalledTimes(2);

    // Abort forwarding on unmount for in-flight cached terminal log page read
    let capturedSignal: AbortSignal | undefined;
    readLogMock.mockImplementationOnce((_runId: string, _offset: number, _limit: number, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return new Promise(() => {});
    });

    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-term-abort", status: "succeeded", logRef: "runs/run-term-abort.ndjson", logBytes: 1024 })}
        adapterType="process"
      />,
    );
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    await renderViewer(<div />);
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("does not nest React Query retries inside fetchCachedTerminalRunRead when QueryClient has retries enabled", async () => {
    const retryingClient = new QueryClient({
      defaultOptions: { queries: { retry: 3, retryDelay: 0 } },
    });
    client = retryingClient;

    readLogMock.mockRejectedValue(new ApiError("Service unavailable", 503, { error: "Service unavailable" }));

    await renderViewer(
      <LogViewer
        run={makeRun({ id: "run-term-no-nested-retry", status: "succeeded", logRef: "runs/run-term-no-nested-retry.ndjson", logBytes: 1024 })}
        adapterType="process"
      />,
    );

    // First attempt from useResilientFetch should invoke heartbeatsApi.log only once (not 4x via nested QueryClient retries).
    expect(readLogMock).toHaveBeenCalledTimes(1);
  });
});
