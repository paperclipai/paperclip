// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeartbeatRun } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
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
});
