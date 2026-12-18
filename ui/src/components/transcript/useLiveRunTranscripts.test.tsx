// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heartbeatsApi } from "@/api/heartbeats";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { useLiveRunTranscripts, type RunTranscriptSource } from "./useLiveRunTranscripts";

const streamState = { healthy: false, epoch: 0 };

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTranscriptLiveStream: () => ({ healthy: streamState.healthy, epoch: streamState.epoch }),
}));

vi.mock("@/lib/page-visibility", () => ({
  usePageVisibility: () => ({ visible: true }),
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
    streamState.healthy = false;
    streamState.epoch = 0;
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
});
