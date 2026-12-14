// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNativeRunTranscripts } from "./useNativeRunTranscripts";
import { TRANSCRIPT_REQUEST_TIMEOUT_MS } from "./read-transcript-request";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const eventsMock = vi.hoisted(() => vi.fn());
const conversationEventsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: { events: eventsMock, conversationEvents: conversationEventsMock },
}));

function Probe() {
  const { errorsByRun } = useNativeRunTranscripts([
    { id: "native-run", status: "succeeded", runtimeMode: "native" },
  ]);
  return (
    <div data-testid="errors">
      {[...errorsByRun.keys()].join(",")}
    </div>
  );
}

function MultiRunProbe() {
  useNativeRunTranscripts([
    { id: "failed-run", status: "succeeded", runtimeMode: "native" },
    { id: "healthy-run", status: "succeeded", runtimeMode: "native" },
  ]);
  return null;
}

describe("useNativeRunTranscripts", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    eventsMock.mockReset();
    conversationEventsMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("shows ACPX totals only when the linked run's saved accounting is a ready per-run receipt", async () => {
    let state: ReturnType<typeof useNativeRunTranscripts>;
    const usageEvent = (runId: string) => ({
      id: `${runId}-usage`, runId, companyId: "company", seq: 1, eventType: "usage.reported", createdAt: new Date().toISOString(),
      payload: { prpEvent: { schema: "paperclip.prp.event.v1", eventType: "usage.reported", runId, schemaVersion: 1,
        emittedAt: new Date().toISOString(), payload: { provider: "acpx", runDeltaAvailable: true, runDelta: { inputTokens: 100, outputTokens: 10 } } } },
    });
    eventsMock.mockImplementation((id: string) => Promise.resolve([usageEvent(id)]));
    const linkedRunUsage = { inputTokens: 120, input_tokens: 120, outputTokens: 12, output_tokens: 12,
      cachedInputTokens: 40, cached_input_tokens: 40, cache_read_input_tokens: 40,
      costUsd: 0.05, cost_usd: 0.05, total_cost_usd: 0.05, usageSource: "per_run", accountingReceiptReady: true, costStatus: "reported" };
    function Runs() {
      state = useNativeRunTranscripts([
        { id: "ready", status: "succeeded", runtimeMode: "native", usageJson: linkedRunUsage },
        { id: "pending", status: "succeeded", runtimeMode: "native", usageJson: { ...linkedRunUsage, accountingReceiptReady: false } },
      ]);
      return null;
    }
    await act(async () => { root.render(<Runs />); });
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(state!.transcriptByRun.get("ready")).toContainEqual(expect.objectContaining({
      kind: "result", inputTokens: 120, cachedTokens: 40, outputTokens: 12, costUsd: 0.05 }));
    expect(state!.transcriptByRun.get("pending")?.some((entry) => entry.kind === "result")).toBe(false);
    expect(state!.transcriptByRun.get("pending")).toContainEqual(expect.objectContaining({ title: "Token usage unknown" }));
  });

  it("expands from sequence zero without duplicating the preview or withholding new runs", async () => {
    let state: ReturnType<typeof useNativeRunTranscripts>;
    const event = (seq: number, text: string) => ({
      id: `event-${seq}`, runId: "old", companyId: "company", seq, eventType: "item.completed", createdAt: new Date().toISOString(),
      payload: { prpEvent: { schema: "paperclip.prp.event.v1", eventType: "item.completed", runId: "old", schemaVersion: 1, emittedAt: new Date().toISOString(), itemId: `item-${seq}`, payload: { kind: "agentMessage", text } } },
    });
    conversationEventsMock.mockResolvedValue([event(3, "Latest answer")]);
    eventsMock.mockImplementation((id) => Promise.resolve(id === "old" ? [event(1, "Earlier answer"), event(3, "Latest answer")] : []));
    function Window({ compact }: { compact: boolean }) {
      state = useNativeRunTranscripts([
        { id: "old", runtimeMode: "native", status: "succeeded", conversationOnly: compact },
        { id: "new", runtimeMode: "native", status: "succeeded" },
      ]);
      return null;
    }
    await act(async () => { root.render(<Window compact />); });
    expect(conversationEventsMock).toHaveBeenCalledWith("old", 0, 1000, expect.any(Object));
    expect(eventsMock).toHaveBeenCalledWith("new", 0, 1000, expect.any(Object));
    await act(async () => { root.render(<Window compact={false} />); });
    expect(eventsMock).toHaveBeenCalledWith("old", 0, 1000, expect.any(Object));
    expect(state!.transcriptByRun.get("old")?.filter((entry) => entry.kind === "assistant").map((entry) => entry.text)).toEqual(["Earlier answer", "Latest answer"]);
  });

  it("reopens saved terminal history immediately and catches up without duplicating saved events", async () => {
    const client = new QueryClient();
    let latest!: ReturnType<typeof useNativeRunTranscripts>;
    const row = (seq: number) => ({ id: `event-${seq}`, runId: "saved", companyId: "company", createdAt: new Date().toISOString(), seq, eventType: "item.completed", payload: { prpEvent: {
      schema: "paperclip.prp.event.v1", schemaVersion: 1, eventType: "item.completed", runId: "saved",
      emittedAt: new Date().toISOString(), itemId: `answer-${seq}`, payload: { kind: "agentMessage", text: `Answer ${seq}` },
    } } });
    function Saved({ companyId = "company", compact = true, status = "succeeded", extra = false }) {
      latest = useNativeRunTranscripts([
        { id: "saved", status, runtimeMode: "native", conversationOnly: compact },
        ...(extra ? [{ id: "earlier", status, runtimeMode: "native" as const, conversationOnly: compact }] : []),
      ], { companyId });
      return null;
    }
    async function mount(props = {}) {
      await act(async () => root.render(<QueryClientProvider client={client}><Saved {...props} /></QueryClientProvider>));
    }
    async function leave() {
      await act(async () => root.render(null));
    }
    conversationEventsMock.mockResolvedValueOnce([row(1)]);
    await mount();
    expect(latest.hydratedRunIds.has("saved")).toBe(true);
    await leave();
    let finish!: (rows: ReturnType<typeof row>[]) => void;
    conversationEventsMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await mount();
    expect(latest.isInitialHydrating).toBe(false);
    expect(latest.transcriptByRun.has("saved")).toBe(true);
    expect(conversationEventsMock.mock.calls.at(-1)?.[1]).toBe(1);
    await act(async () => finish([row(2)]));
    expect(latest.transcriptByRun.get("saved")?.filter(entry => entry.kind === "assistant").map(entry => entry.text)).toEqual(["Answer 1", "Answer 2"]);
    await leave();
    conversationEventsMock.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(conversationEventsMock.mock.calls.at(-1)?.[1]).toBe(2);
    expect(latest.isInitialHydrating).toBe(false);
    expect(latest.transcriptByRun.get("saved")?.filter(entry => entry.kind === "assistant").map(entry => entry.text)).toEqual(["Answer 1", "Answer 2"]);
    await leave();
    conversationEventsMock.mockResolvedValue([]);
    await mount();
    client.removeQueries({ queryKey: ["native-run-transcript"] });
    await mount({ extra: true });
    expect(latest.transcriptByRun.get("saved")?.filter(entry => entry.kind === "assistant").map(entry => entry.text)).toEqual(["Answer 1", "Answer 2"]);
    conversationEventsMock.mockImplementation(() => new Promise(() => {}));
    for (const props of [{ companyId: "other" }, { compact: false }, { status: "running" }]) {
      await leave();
      eventsMock.mockImplementation(() => new Promise(() => {}));
      await mount(props);
      expect(latest.isInitialHydrating).toBe(true);
      expect(latest.transcriptByRun.has("saved")).toBe(false);
    }
    await leave();
    client.clear();
    await mount();
    expect(latest.isInitialHydrating).toBe(true);
    expect(latest.transcriptByRun.has("saved")).toBe(false);
    await leave();
    client.clear();
    eventsMock.mockResolvedValueOnce([row(1), row(2)]);
    await mount({ compact: false });
    conversationEventsMock.mockResolvedValueOnce([row(2)]);
    await mount();
    await leave();
    conversationEventsMock.mockResolvedValueOnce([row(3)]);
    await mount();
    expect(latest.transcriptByRun.get("saved")?.filter(entry => entry.kind === "assistant").map(entry => entry.text)).toEqual(["Answer 2", "Answer 3"]);
    eventsMock.mockResolvedValueOnce([row(3)]);
    await mount({ compact: false });
    expect(latest.transcriptByRun.get("saved")?.filter(entry => entry.kind === "assistant").map(entry => entry.text)).toEqual(["Answer 1", "Answer 2", "Answer 3"]);
    await leave();
    client.clear();
  });

  it("reuses a 300-run saved window without rescanning its cache on unchanged renders", async () => {
    const client = new QueryClient();
    const runs = Array.from({ length: 300 }, (_, index) => ({
      id: `saved-${index}`, status: "succeeded", runtimeMode: "native" as const, conversationOnly: true,
    }));
    for (const run of runs) {
      client.setQueryData(["native-run-transcript", "company", run.id, true, run.status], { events: [], cursor: 0 });
    }
    const originalRead = client.getQueryData.bind(client);
    let reads = 0;
    vi.spyOn(client, "getQueryData").mockImplementation(((key) => {
      if (key[0] === "native-run-transcript" && ++reads > runs.length) throw new Error("Saved history was rescanned");
      return originalRead(key);
    }) as typeof client.getQueryData);
    conversationEventsMock.mockImplementation(() => new Promise(() => {}));
    let state!: ReturnType<typeof useNativeRunTranscripts>;
    function Window({ tick }: { tick: number }) {
      state = useNativeRunTranscripts(runs, { companyId: "company" });
      return <span>{tick}</span>;
    }
    for (let tick = 0; tick < 3; tick++) {
      await act(async () => root.render(<QueryClientProvider client={client}><Window tick={tick} /></QueryClientProvider>));
      expect(state.isInitialHydrating).toBe(false);
      expect(state.transcriptByRun.size).toBe(300);
    }
    expect(reads).toBe(300);
    await act(async () => root.render(null));
    client.clear();
    vi.restoreAllMocks();
  });

  it("exposes event transport failures and retries terminal runs until recovery", async () => {
    eventsMock
      .mockRejectedValueOnce(new Error("event endpoint unavailable"))
      .mockResolvedValue([]);

    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
    });
    expect(container.textContent).toBe("native-run");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(eventsMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("");
  });

  it("retries only terminal runs whose event request failed", async () => {
    eventsMock.mockImplementation((runId: string) => (
      runId === "failed-run"
        ? Promise.reject(new Error("event endpoint unavailable"))
        : Promise.resolve([])
    ));

    await act(async () => {
      root.render(<MultiRunProbe />);
      await Promise.resolve();
    });
    expect(eventsMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(eventsMock).toHaveBeenCalledTimes(3);
    expect(eventsMock.mock.calls.at(-1)?.[0]).toBe("failed-run");
  });
});

// Initial readiness is separate from an empty transcript: the task shell must
// not reveal empty history while the first durable page is still in flight.
describe("native history readiness and stable projection", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useNativeRunTranscripts>;
  function StateProbe({
    runs = [{ id: "one", status: "running", runtimeMode: "native" as const }],
    enabled = true,
  }: {
    runs?: Array<{ id: string; status: string; runtimeMode: "native"; conversationOnly?: boolean }>;
    enabled?: boolean;
  }) {
    latest = useNativeRunTranscripts(runs, { enabled });
    return null;
  }
  beforeEach(() => {
    vi.useFakeTimers();
    eventsMock.mockReset();
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("distinguishes pending, loaded-empty and failed, and supports explicit retry", async () => {
    let resolve!: (rows: never[]) => void;
    eventsMock.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await act(async () => { root.render(<StateProbe />); });
    expect(latest.isInitialHydrating).toBe(true);
    await act(async () => { resolve([]); });
    expect(latest.isInitialHydrating).toBe(false);
    expect(latest.hydratedRunIds.has("one")).toBe(true);
    eventsMock.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(latest.errorsByRun.has("one")).toBe(true);
    expect(latest.isInitialHydrating).toBe(false);
    eventsMock.mockResolvedValue([]);
    await act(async () => { latest.retry(); });
    expect(latest.errorsByRun.size).toBe(0);
  });

  it("loads newly revealed terminal runs without rereading settled siblings, and still refreshes on retry", async () => {
    eventsMock.mockResolvedValue([]);
    const one = { id: "one", status: "succeeded", runtimeMode: "native" as const };
    const two = { ...one, id: "two" };
    await act(async () => { root.render(<StateProbe runs={[one]} />); });
    await act(async () => { root.render(<StateProbe runs={[one, two]} />); });
    expect(eventsMock.mock.calls.map(([id]) => id)).toEqual(["one", "two"]);
    await act(async () => { latest.retry(); });
    expect(eventsMock.mock.calls.map(([id]) => id)).toEqual(["one", "two", "one", "two"]);
  });

  it("keeps an in-flight explicit refresh alive when history membership changes, and restarts reads interrupted by disabling", async () => {
    eventsMock.mockResolvedValueOnce([]).mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue([]);
    const one = { id: "one", status: "succeeded", runtimeMode: "native" as const };
    await act(async () => { root.render(<StateProbe runs={[one]} />); });
    await act(async () => { latest.retry(); });
    const inFlightSignal = eventsMock.mock.calls[1][3].signal;
    await act(async () => { root.render(<StateProbe runs={[one, { ...one, id: "two" }]} />); });
    expect(inFlightSignal.aborted).toBe(false);
    expect(eventsMock.mock.calls.map(([id]) => id)).toEqual(["one", "one", "two"]);
    await act(async () => { root.render(<StateProbe runs={[one, { ...one, id: "two" }]} enabled={false} />); });
    expect(inFlightSignal.aborted).toBe(true);
    await act(async () => { root.render(<StateProbe runs={[one, { ...one, id: "two" }]} />); });
    expect(eventsMock.mock.calls.map(([id]) => id)).toEqual(["one", "one", "two", "one", "two"]);
  });

  it("revalidates settled history after a disabled view resumes", async () => {
    eventsMock.mockResolvedValue([]);
    const runs = [{ id: "one", status: "succeeded", runtimeMode: "native" as const }];
    await act(async () => { root.render(<StateProbe runs={runs} />); });
    await act(async () => { root.render(<StateProbe runs={runs} enabled={false} />); });
    expect(eventsMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.render(<StateProbe runs={runs} />); });
    expect(eventsMock).toHaveBeenCalledTimes(2);
  });

  it("does not rebuild unchanged history on empty polls", async () => {
    eventsMock.mockResolvedValueOnce([{ seq: 1, payload: {}, eventType: "log" }]).mockResolvedValue([]);
    await act(async () => { root.render(<StateProbe />); });
    const projection = latest.transcriptByRun;
    const rows = projection.get("one");
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(latest.transcriptByRun).toBe(projection);
    expect(latest.transcriptByRun.get("one")).toBe(rows);
  });

  it("waits for every page of a successful terminal refresh before allowing a fallback", async () => {
    eventsMock.mockResolvedValueOnce([{ seq: 1, payload: {}, eventType: "log" }]);
    await act(async () => { root.render(<StateProbe />); });
    expect(latest.terminalHydratedRunIds.has("one")).toBe(false);

    let resolvePage!: (rows: unknown[]) => void;
    eventsMock.mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }));
    await act(async () => { root.render(<StateProbe runs={[{ id: "one", status: "succeeded", runtimeMode: "native" }]} />); });
    expect(latest.terminalHydratedRunIds.has("one")).toBe(false);

    let resolveLastPage!: (rows: unknown[]) => void;
    eventsMock.mockImplementationOnce(() => new Promise(resolve => { resolveLastPage = resolve; }));
    await act(async () => {
      resolvePage(Array.from({ length: 1_000 }, (_, index) => ({ seq: index + 2, payload: {}, eventType: "log" })));
    });
    expect(latest.terminalHydratedRunIds.has("one")).toBe(false);
    expect(eventsMock.mock.calls.at(-1)?.[1]).toBe(1_001);
    await act(async () => { resolveLastPage([]); });
    expect(latest.terminalHydratedRunIds.has("one")).toBe(true);
  });

  it("keeps the fallback pending after a failed terminal refresh until retry succeeds", async () => {
    eventsMock.mockResolvedValueOnce([]);
    await act(async () => { root.render(<StateProbe />); });
    eventsMock.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { root.render(<StateProbe runs={[{ id: "one", status: "succeeded", runtimeMode: "native" }]} />); });
    expect(latest.terminalHydratedRunIds.has("one")).toBe(false);
    eventsMock.mockResolvedValueOnce([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(latest.terminalHydratedRunIds.has("one")).toBe(true);
  });

  it("times out stalled history, aborts its request, and ignores a late response before retry", async () => {
    let resolveLate!: (rows: never[]) => void;
    eventsMock.mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }));
    await act(async () => { root.render(<StateProbe />); });
    const signal = eventsMock.mock.calls[0][3].signal as AbortSignal;
    expect(latest.isInitialHydrating).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(TRANSCRIPT_REQUEST_TIMEOUT_MS); });
    expect(signal.aborted).toBe(true);
    expect(latest.isInitialHydrating).toBe(false);
    expect(latest.errorsByRun.get("one")?.message).toContain("too long");
    await act(async () => { resolveLate([]); });
    expect(latest.errorsByRun.has("one")).toBe(true);
    eventsMock.mockResolvedValue([]);
    await act(async () => { latest.retry(); });
    expect(latest.errorsByRun.size).toBe(0);
    expect(eventsMock.mock.calls[1][3].signal.aborted).toBe(false);
  });

  it("commits a resolved run independently of a stalled sibling and retains its cursor", async () => {
    const rows = [{ seq: 7, payload: {}, eventType: "log" }];
    eventsMock.mockImplementation((id) => id === "slow" ? new Promise(() => {}) : Promise.resolve(rows));
    const one = { id: "one", status: "succeeded", runtimeMode: "native" as const };
    await act(async () => { root.render(<StateProbe runs={[one, { ...one, id: "slow" }]} />); });
    expect(latest.hydratedRunIds.has("one")).toBe(true);
    expect(latest.hydratedRunIds.has("slow")).toBe(false);
    expect(latest.transcriptByRun.has("one")).toBe(true);
    await act(async () => { root.render(<StateProbe runs={[one]} />); });
    expect(eventsMock.mock.calls.filter(([id]) => id === "one").map(([, cursor]) => cursor)).toEqual([0]);
    await act(async () => { latest.retry(); });
    expect(eventsMock.mock.calls.filter(([id]) => id === "one").map(([, cursor]) => cursor)).toEqual([0, 7]);
    expect(latest.isInitialHydrating).toBe(false);
  });

  it("restarts with full events immediately when conversationOnly toggles off during an in-flight read", async () => {
    conversationEventsMock.mockImplementation(() => new Promise(() => {}));
    eventsMock.mockResolvedValue([{ seq: 3, payload: {}, eventType: "log" }]);
    const compactRun = { id: "expand-run", status: "succeeded", runtimeMode: "native" as const, conversationOnly: true };
    await act(async () => { root.render(<StateProbe runs={[compactRun]} />); });
    expect(conversationEventsMock).toHaveBeenCalledTimes(1);
    const compactSignal = conversationEventsMock.mock.calls[0][3].signal as AbortSignal;
    expect(compactSignal.aborted).toBe(false);
    expect(eventsMock).not.toHaveBeenCalled();

    await act(async () => { root.render(<StateProbe runs={[{ ...compactRun, conversationOnly: false }]} />); });
    expect(compactSignal.aborted).toBe(true);
    expect(eventsMock).toHaveBeenCalledTimes(1);
    expect(eventsMock.mock.calls[0][0]).toBe("expand-run");
    expect(latest.hydratedRunIds.has("expand-run")).toBe(true);
    expect(latest.transcriptByRun.has("expand-run")).toBe(true);
  });

  it("finishes terminal hydration and stops polling when a live run succeeds during an in-flight poll", async () => {
    vi.useFakeTimers();
    try {
      let resolveFirstRead!: (rows: Array<{ seq: number; payload: Record<string, unknown>; eventType: string }>) => void;
      eventsMock
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstRead = resolve; }))
        .mockResolvedValueOnce([{ seq: 2, payload: {}, eventType: "log" }]);

      const liveRun = { id: "finishing-run", status: "running", runtimeMode: "native" as const };
      await act(async () => { root.render(<StateProbe runs={[liveRun]} />); });
      expect(eventsMock).toHaveBeenCalledTimes(1);

      // Run completes before the in-flight poll resolves.
      await act(async () => { root.render(<StateProbe runs={[{ ...liveRun, status: "succeeded" }]} />); });
      expect(eventsMock).toHaveBeenCalledTimes(1);

      // Resolving the first read must trigger one final terminal catchup read and then stop polling.
      await act(async () => {
        resolveFirstRead([{ seq: 1, payload: {}, eventType: "log" }]);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(eventsMock).toHaveBeenCalledTimes(2);
      expect(eventsMock.mock.calls[1][1]).toBe(1);
      expect(latest.terminalHydratedRunIds.has("finishing-run")).toBe(true);

      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(eventsMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
