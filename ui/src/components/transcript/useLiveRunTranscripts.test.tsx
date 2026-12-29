// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heartbeatsApi } from "@/api/heartbeats";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { resolveIssueChatTranscriptRuns } from "@/lib/issueChatTranscriptRuns";
import {
  setLiveRunTranscriptsAdaptersLoaderForTest,
  useLiveRunTranscripts,
  type RunTranscriptSource,
} from "./useLiveRunTranscripts";

const streamState = { healthy: false, epoch: 0 };
const visibilityState = { visible: true };

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTranscriptLiveStream: () => ({ healthy: streamState.healthy, epoch: streamState.epoch }),
}));

vi.mock("@/lib/page-visibility", () => ({
  usePageVisibility: () => ({ visible: visibilityState.visible }),
}));

function TranscriptHarness({ runs, enableRealtimeUpdates = false }: { runs: RunTranscriptSource[]; enableRealtimeUpdates?: boolean }) {
  useLiveRunTranscripts({
    runs,
    companyId: "company-1",
    enableRealtimeUpdates,
  });
  return null;
}

describe("useLiveRunTranscripts abort lifecycle", () => {
  afterEach(() => {
    setLiveRunTranscriptsAdaptersLoaderForTest(null);
    streamState.healthy = false;
    streamState.epoch = 0;
    visibilityState.visible = true;
    vi.restoreAllMocks();
  });

  it("aborts in-flight run log requests when unmounted", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    const signalsByRunId = new Map<string, AbortSignal | undefined>();
    vi.spyOn(heartbeatsApi, "log").mockImplementation((runId, _offset, _limit, options) => {
      signalsByRunId.set(runId, options?.signal);
      return new Promise(() => {});
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const runs: RunTranscriptSource[] = [
      { id: "run-1", status: "running", adapterType: "codex_local" },
      { id: "run-2", status: "succeeded", adapterType: "codex_local" },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TranscriptHarness runs={runs} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(heartbeatsApi.log).toHaveBeenCalledTimes(2);
    });
    expect(signalsByRunId.get("run-1")).toBeDefined();
    expect(signalsByRunId.get("run-1")?.aborted).toBe(false);
    expect(signalsByRunId.get("run-2")).toBeDefined();
    expect(signalsByRunId.get("run-2")?.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    expect(signalsByRunId.get("run-1")?.aborted).toBe(true);
    expect(signalsByRunId.get("run-2")?.aborted).toBe(true);

    container.remove();
    queryClient.clear();
  });

  it("does not abort or duplicate initial log reads when live stream connects", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    const signalsByRunId = new Map<string, AbortSignal | undefined>();
    const resolvers = new Map<string, (value: Awaited<ReturnType<typeof heartbeatsApi.log>>) => void>();
    vi.spyOn(heartbeatsApi, "log").mockImplementation((runId, _offset, _limit, options) => {
      signalsByRunId.set(runId, options?.signal);
      return new Promise((resolve) => {
        resolvers.set(runId, resolve);
      });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const runs: RunTranscriptSource[] = [
      { id: "run-live", status: "running", adapterType: "codex_local" },
      { id: "run-done", status: "succeeded", adapterType: "codex_local" },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TranscriptHarness runs={runs} enableRealtimeUpdates />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(heartbeatsApi.log).toHaveBeenCalledTimes(2);
    });

    streamState.healthy = true;
    streamState.epoch = 1;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TranscriptHarness runs={runs} enableRealtimeUpdates />
        </QueryClientProvider>,
      );
    });

    expect(signalsByRunId.get("run-live")?.aborted).toBe(false);
    expect(signalsByRunId.get("run-done")?.aborted).toBe(false);
    expect(heartbeatsApi.log).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers.get("run-live")?.({ runId: "run-live", store: "local_file", logRef: "live.log", content: "" });
      resolvers.get("run-done")?.({ runId: "run-done", store: "local_file", logRef: "done.log", content: "" });
    });

    streamState.epoch = 2;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TranscriptHarness runs={runs} enableRealtimeUpdates />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(heartbeatsApi.log).toHaveBeenCalledTimes(3);
    });
    expect(heartbeatsApi.log).toHaveBeenLastCalledWith("run-live", 0, 256_000, expect.any(Object));

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("defers reconnect catch-up until stream.healthy is true and queues a follow-up when a read is in flight", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    const logCalls: Array<{
      runId: string;
      offset: number;
      signal: AbortSignal | undefined;
      resolve: (value: Awaited<ReturnType<typeof heartbeatsApi.log>>) => void;
    }> = [];
    vi.spyOn(heartbeatsApi, "log").mockImplementation((runId, offset = 0, _limit, options) => {
      return new Promise((resolve) => {
        logCalls.push({ runId, offset, signal: options?.signal, resolve });
      });
    });

    streamState.healthy = true;
    streamState.epoch = 1;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const runs: RunTranscriptSource[] = [
      { id: "run-live", status: "running", adapterType: "codex_local" },
      { id: "run-done", status: "succeeded", adapterType: "codex_local" },
    ];

    const renderHarness = () =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TranscriptHarness runs={runs} enableRealtimeUpdates />
          </QueryClientProvider>,
        );
      });

    await renderHarness();
    await vi.waitFor(() => {
      expect(logCalls).toHaveLength(2);
    });

    await act(async () => {
      logCalls[1]!.resolve({ runId: "run-done", store: "local_file", logRef: "done.log", content: "" });
    });

    streamState.healthy = false;
    streamState.epoch = 2;
    await renderHarness();

    expect(logCalls[0]!.signal?.aborted).toBe(false);
    expect(logCalls).toHaveLength(2);

    streamState.healthy = true;
    await renderHarness();

    expect(logCalls[0]!.signal?.aborted).toBe(false);
    expect(logCalls).toHaveLength(2);

    await act(async () => {
      logCalls[0]!.resolve({
        runId: "run-live",
        store: "local_file",
        logRef: "live.log",
        content: "",
        nextOffset: 128,
      });
    });

    await vi.waitFor(() => {
      expect(logCalls).toHaveLength(3);
    });
    expect(logCalls[2]!.runId).toBe("run-live");
    expect(logCalls[2]!.offset).toBe(128);
    expect(logCalls.filter((call) => call.runId === "run-done")).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("retries failed terminal run reads when stream.healthy recovers without refetching succeeded terminal runs", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    let failedRunAttempts = 0;
    let okRunAttempts = 0;
    vi.spyOn(heartbeatsApi, "log").mockImplementation(async (runId) => {
      if (runId === "run-done-failed") {
        failedRunAttempts += 1;
        if (failedRunAttempts === 1) {
          throw new Error("temporary failure");
        }
        return { runId, store: "local_file", logRef: "failed.log", content: "" };
      }
      okRunAttempts += 1;
      return { runId, store: "local_file", logRef: "ok.log", content: "" };
    });

    streamState.healthy = false;
    streamState.epoch = 0;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const runs: RunTranscriptSource[] = [
      { id: "run-done-failed", status: "succeeded", adapterType: "codex_local" },
      { id: "run-done-ok", status: "succeeded", adapterType: "codex_local" },
    ];

    const renderHarness = () =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TranscriptHarness runs={runs} enableRealtimeUpdates />
          </QueryClientProvider>,
        );
      });

    await renderHarness();
    await vi.waitFor(() => {
      expect(failedRunAttempts).toBe(1);
      expect(okRunAttempts).toBe(1);
    });

    streamState.healthy = true;
    streamState.epoch = 1;
    await renderHarness();

    await vi.waitFor(() => {
      expect(failedRunAttempts).toBe(2);
    });
    expect(okRunAttempts).toBe(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("issues only one log read on tab resume when visibility transitions through disconnected stream state", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    const logSpy = vi.spyOn(heartbeatsApi, "log").mockResolvedValue({
      runId: "run-live",
      store: "local_file",
      logRef: "live.log",
      content: "",
    });

    streamState.healthy = true;
    streamState.epoch = 1;
    visibilityState.visible = true;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const runs: RunTranscriptSource[] = [
      { id: "run-live", status: "running", adapterType: "codex_local" },
    ];

    const renderHarness = () =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TranscriptHarness runs={runs} enableRealtimeUpdates />
          </QueryClientProvider>,
        );
      });

    await renderHarness();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(1);
    });

    visibilityState.visible = false;
    streamState.healthy = false;
    streamState.epoch = 0;
    await renderHarness();
    expect(logSpy).toHaveBeenCalledTimes(1);

    visibilityState.visible = true;
    streamState.healthy = false;
    streamState.epoch = 2;
    await renderHarness();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(2);
    });

    streamState.healthy = true;
    await renderHarness();
    expect(logSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("does not duplicate reads on same-epoch interest re-ack but still catches up on active epoch advance", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    const logSpy = vi.spyOn(heartbeatsApi, "log").mockImplementation(async (runId) => ({
      runId,
      store: "local_file",
      logRef: `${runId}.log`,
      content: "",
    }));

    streamState.healthy = true;
    streamState.epoch = 1;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const initialRuns: RunTranscriptSource[] = [
      { id: "run-1", status: "running", adapterType: "codex_local" },
    ];
    const expandedRuns: RunTranscriptSource[] = [
      { id: "run-1", status: "running", adapterType: "codex_local" },
      { id: "run-2", status: "running", adapterType: "codex_local" },
    ];

    const renderWithRuns = (runs: RunTranscriptSource[]) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TranscriptHarness runs={runs} enableRealtimeUpdates />
          </QueryClientProvider>,
        );
      });

    await renderWithRuns(initialRuns);
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(1);
    });

    streamState.healthy = false;
    await renderWithRuns(expandedRuns);
    await vi.waitFor(() => {
      expect(logSpy.mock.calls.filter(([id]) => id === "run-2")).toHaveLength(1);
    });

    const callsBeforeReAck = logSpy.mock.calls.length;
    streamState.healthy = true;
    await renderWithRuns(expandedRuns);
    expect(logSpy).toHaveBeenCalledTimes(callsBeforeReAck);
    expect(logSpy.mock.calls.filter(([id]) => id === "run-2")).toHaveLength(1);

    streamState.healthy = false;
    streamState.epoch = 2;
    await renderWithRuns(expandedRuns);
    expect(logSpy).toHaveBeenCalledTimes(callsBeforeReAck);

    streamState.healthy = true;
    await renderWithRuns(expandedRuns);
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(callsBeforeReAck + 2);
    });

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("catches up incrementally at nextOffset when an initial running-run log read finishes before first live subscription", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    const logSpy = vi.spyOn(heartbeatsApi, "log").mockImplementation(async (runId, offset = 0) => {
      if (runId === "run-live" && offset === 0) {
        return {
          runId,
          store: "local_file",
          logRef: `${runId}.log`,
          content: "initial-bytes\n",
        };
      }
      return {
        runId,
        store: "local_file",
        logRef: `${runId}.log`,
        content: "",
      };
    });

    streamState.healthy = false;
    streamState.epoch = 0;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const runs: RunTranscriptSource[] = [
      { id: "run-live", status: "running", adapterType: "codex_local" },
      { id: "run-done", status: "succeeded", adapterType: "codex_local" },
    ];

    const renderHarness = () =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TranscriptHarness runs={runs} enableRealtimeUpdates />
          </QueryClientProvider>,
        );
      });

    await renderHarness();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(2);
    });
    expect(logSpy.mock.calls.filter(([id]) => id === "run-live").map(([, offset]) => offset)).toEqual([0]);
    expect(logSpy.mock.calls.filter(([id]) => id === "run-done")).toHaveLength(1);

    streamState.healthy = true;
    streamState.epoch = 1;
    await renderHarness();

    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(3);
    });
    expect(logSpy).toHaveBeenLastCalledWith("run-live", 14, 256_000, expect.any(Object));
    expect(logSpy.mock.calls.filter(([id]) => id === "run-done")).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("still arms first-subscription catch-up when a tab mounts hidden before becoming visible", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    const logSpy = vi.spyOn(heartbeatsApi, "log").mockImplementation(async (runId, offset = 0) => ({
      runId,
      store: "local_file",
      logRef: `${runId}.log`,
      content: offset === 0 ? "initial-bytes\n" : "",
    }));

    visibilityState.visible = false;
    streamState.healthy = false;
    streamState.epoch = 0;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    const runs: RunTranscriptSource[] = [
      { id: "run-live", status: "running", adapterType: "codex_local" },
    ];

    const renderHarness = () =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TranscriptHarness runs={runs} enableRealtimeUpdates />
          </QueryClientProvider>,
        );
      });

    await renderHarness();
    expect(logSpy).not.toHaveBeenCalled();

    visibilityState.visible = true;
    await renderHarness();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(1);
    });
    expect(logSpy).toHaveBeenLastCalledWith("run-live", 0, 256_000, expect.any(Object));

    streamState.healthy = true;
    streamState.epoch = 1;
    await renderHarness();

    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledTimes(2);
    });
    expect(logSpy).toHaveBeenLastCalledWith("run-live", 14, 256_000, expect.any(Object));

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("keeps runs hydrating until the lazy adapters chunk resolves after the log request", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    vi.spyOn(heartbeatsApi, "log").mockResolvedValue({
      runId: "run-cold",
      store: "local_file",
      logRef: "run-cold.log",
      content: `${JSON.stringify({ ts: "2026-04-06T12:00:00.000Z", stream: "stdout", chunk: "hello from cold run\n" })}\n`,
    });

    let resolveAdapters!: (mod: typeof import("../../adapters")) => void;
    const adaptersPromise = new Promise<typeof import("../../adapters")>((resolve) => {
      resolveAdapters = resolve;
    });
    setLiveRunTranscriptsAdaptersLoaderForTest(() => adaptersPromise);

    let latestState: ReturnType<typeof useLiveRunTranscripts> | null = null;
    function Probe({ runs }: { runs: RunTranscriptSource[] }) {
      latestState = useLiveRunTranscripts({ runs, companyId: "company-1" });
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const runs: RunTranscriptSource[] = [
      { id: "run-cold", status: "succeeded", adapterType: "process" },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe runs={runs} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Log fetch finished, but adapters chunk is still pending: run must NOT be marked hydrated yet.
    expect(latestState!.hydratedRunIds.has("run-cold")).toBe(false);
    expect(latestState!.isInitialHydrating).toBe(true);
    expect(latestState!.errorsByRun.size).toBe(0);

    const realAdapters = await import("../../adapters");
    await act(async () => {
      resolveAdapters(realAdapters);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latestState!.hydratedRunIds.has("run-cold")).toBe(true);
    expect(latestState!.isInitialHydrating).toBe(false);
    expect(latestState!.transcriptByRun.get("run-cold")?.length).toBeGreaterThan(0);

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("surfaces adapter chunk load errors and recovers on retry", async () => {
    vi.spyOn(instanceSettingsApi, "getGeneral").mockResolvedValue({
      censorUsernameInLogs: false,
    } as Awaited<ReturnType<typeof instanceSettingsApi.getGeneral>>);

    vi.spyOn(heartbeatsApi, "log").mockResolvedValue({
      runId: "run-err",
      store: "local_file",
      logRef: "run-err.log",
      content: `${JSON.stringify({ ts: "2026-04-06T12:00:00.000Z", stream: "stdout", chunk: "recovered output\n" })}\n`,
    });

    let attempt = 0;
    setLiveRunTranscriptsAdaptersLoaderForTest(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("chunk load failed");
      }
      return import("../../adapters");
    });

    let latestState: ReturnType<typeof useLiveRunTranscripts> | null = null;
    function Probe({ runs }: { runs: RunTranscriptSource[] }) {
      latestState = useLiveRunTranscripts({ runs, companyId: "company-1" });
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const runs: RunTranscriptSource[] = [
      { id: "run-err", status: "succeeded", adapterType: "process" },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe runs={runs} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(latestState!.errorsByRun.get("run-err")?.message).toBe("chunk load failed");
    });
    expect(latestState!.isInitialHydrating).toBe(false);

    await act(async () => {
      latestState!.retry();
    });

    await vi.waitFor(() => {
      expect(latestState!.errorsByRun.size).toBe(0);
      expect(latestState!.hydratedRunIds.has("run-err")).toBe(true);
      expect(latestState!.transcriptByRun.get("run-err")?.length).toBeGreaterThan(0);
    });

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("skips persisted /log fetches for pre-start failed task-thread runs while fetching readable runs", async () => {
    const logSpy = vi.spyOn(heartbeatsApi, "log").mockImplementation(async (runId) => ({
      runId,
      store: "local_file",
      logRef: `${runId}.ndjson`,
      content: "",
      nextOffset: 0,
    }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const runs = resolveIssueChatTranscriptRuns({
      linkedRuns: [
        {
          runId: "run-failed-prestart",
          status: "failed",
          agentId: "agent-1",
          adapterType: "paperclip_runner",
          createdAt: "2026-12-28T10:00:00Z",
          startedAt: null,
          hasStoredOutput: false,
          hasLog: false,
          logBytes: null,
        },
        {
          runId: "run-stalled-bytes",
          status: "failed",
          agentId: "agent-1",
          adapterType: "paperclip_runner",
          createdAt: "2026-12-28T09:58:00Z",
          startedAt: "2026-12-28T09:58:01Z",
          hasStoredOutput: false,
          hasLog: true,
          logBytes: null,
        },
        {
          runId: "run-with-log",
          status: "succeeded",
          agentId: "agent-1",
          adapterType: "paperclip_runner",
          createdAt: "2026-12-28T09:55:00Z",
          startedAt: "2026-12-28T09:55:01Z",
          hasStoredOutput: true,
          hasLog: true,
          logBytes: 128,
        },
      ],
    });

    function Probe({ probeRuns }: { probeRuns: RunTranscriptSource[] }) {
      useLiveRunTranscripts({ runs: probeRuns, companyId: "company-1" });
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe probeRuns={runs} />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(logSpy).toHaveBeenCalledWith("run-with-log", expect.any(Number), expect.any(Number), expect.anything());
    expect(logSpy).toHaveBeenCalledWith("run-stalled-bytes", expect.any(Number), expect.any(Number), expect.anything());
    expect(logSpy).not.toHaveBeenCalledWith("run-failed-prestart", expect.anything(), expect.anything(), expect.anything());

    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });
});
