// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";

const { pushToast, companySelection, routeSelection } = vi.hoisted(() => ({
  pushToast: vi.fn(),
  companySelection: { id: "company-1" },
  routeSelection: { pathname: "/tasks", search: "" },
}));
const { sessionRead, healthRead } = vi.hoisted(() => ({ sessionRead: vi.fn(), healthRead: vi.fn() }));
vi.mock("./CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: companySelection.id, selectedCompany: { id: companySelection.id } }),
}));
vi.mock("./ToastContext", () => ({ useToastActions: () => ({ pushToast }) }));
vi.mock("../lib/router", () => ({ useLocation: () => routeSelection }));
vi.mock("../api/auth", () => ({
  authApi: { getSession: sessionRead },
}));
vi.mock("../api/health", () => ({ healthApi: { get: healthRead } }));
import { LiveUpdatesProvider, useHasCompanyLiveConnection, useTaskRunLiveUpdates, useTranscriptLiveStream } from "./LiveUpdatesProvider";
import { CONNECTED_ACTIVE_RUN_REFETCH_MS, liveRunRefetchInterval } from "../lib/live-runs-cache";
import { taskBrowsersQueryKey } from "../lib/task-browsers-refresh";
import { taskBrowsersRefetchInterval } from "../hooks/useTaskBrowsers";
import { useRunnerSubmission } from "../hooks/useRunnerSubmission";
import { resolveInterruptibleIssueRun } from "../hooks/useStopStartingRun";
import type { Issue } from "@paperclipai/shared";
import type { LiveRunForIssue } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import { recentIssueRunWindowQueryKey } from "../lib/issue-chat-history-queries";
import { readFromIssueChatBootstrap, startIssueChatBootstrap } from "../lib/issue-chat-bootstrap";
import { createAppQueryClient } from "../lib/query-client";
import { createConnectivityStore } from "../lib/connectivity";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Socket {
  static instances: Socket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<{ type: string; revision?: number }> = [];
  constructor() { Socket.instances.push(this); }
  send(encoded: string) { this.sent.push(JSON.parse(encoded)); }
  close() { this.readyState = 3; }
}

describe("LiveUpdatesProvider connection recovery", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const read = vi.fn(async () => "current task data");
  const pollRead = vi.fn<() => Promise<unknown>>();

  beforeEach(() => {
    vi.useFakeTimers();
    companySelection.id = "company-1";
    routeSelection.pathname = "/tasks";
    routeSelection.search = "";
    pollRead.mockReset().mockResolvedValue([]);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    read.mockReset();
    read.mockResolvedValue("current task data");
    sessionRead.mockReset().mockResolvedValue({ user: { id: "viewer" }, session: { id: "session", userId: "viewer" } });
    healthRead.mockReset().mockResolvedValue({ deploymentMode: "authenticated" });
    Socket.instances = [];
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" }, session: { id: "session", userId: "viewer" } });
    client.setQueryData(queryKeys.health, { deploymentMode: "authenticated" });
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function render() {
    function Tasks() {
      const { data } = useQuery({ queryKey: ["company-1", "tasks"], queryFn: read });
      return <span>{data}</span>;
    }
    await act(async () => root.render(
      <QueryClientProvider client={client}><LiveUpdatesProvider><Tasks /></LiveUpdatesProvider></QueryClientProvider>,
    ));
    await act(async () => vi.advanceTimersByTimeAsync(1));
  }

  function IdleRuns({ companyId }: { companyId: string }) {
    const connected = useHasCompanyLiveConnection(companyId);
    useQuery({
      queryKey: [companyId, "idle-run-fixture"],
      queryFn: pollRead,
      refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 1000),
    });
    return <span>{connected ? "connected" : "fallback"}</span>;
  }

  async function renderPolling(companyId = companySelection.id, withProvider = true) {
    const child = <IdleRuns companyId={companyId} />;
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        {withProvider ? <LiveUpdatesProvider>{child}</LiveUpdatesProvider> : child}
      </QueryClientProvider>,
    ));
    await act(async () => vi.advanceTimersByTimeAsync(1));
  }

  async function advancePolls(count: number) {
    for (let i = 0; i < count; i += 1) {
      await act(async () => vi.advanceTimersByTimeAsync(1001));
    }
  }

  it.each([
    { pending: false, withInterests: false },
    { pending: false, withInterests: true },
    { pending: true, withInterests: false },
    { pending: true, withInterests: true },
  ])("reconciles once after live.resync acknowledgement (older read pending=$pending, interests=$withInterests)", async ({ pending, withInterests }) => {
    vi.stubGlobal("WebSocket", Socket);
    const noop = () => {};
    function ResyncFixture() {
      useTranscriptLiveStream(withInterests ? ["run-1"] : [], { companyId: "company-1", enabled: withInterests }, noop);
      return <IdleRuns companyId="company-1" />;
    }
    await act(async () => root.render(
      <QueryClientProvider client={client}><LiveUpdatesProvider><ResyncFixture /></LiveUpdatesProvider></QueryClientProvider>,
    ));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const socket = Socket.instances[0];
    const deliver = async (type: string, extras: Record<string, unknown> = {}) => {
      await act(async () => socket.onmessage?.({ data: JSON.stringify({ type, version: 1, ...extras }) }));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    };
    await act(async () => socket.onopen?.());
    await deliver("live.capabilities", { capabilities: ["run-interests"] });
    await deliver("live.subscribed", { revision: socket.sent.at(-1)!.revision });
    pollRead.mockClear();
    let release!: (value: unknown) => void;
    if (pending) {
      pollRead.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await act(async () => { void client.invalidateQueries({ queryKey: ["company-1", "idle-run-fixture"] }); });
      expect(pollRead).toHaveBeenCalledTimes(1);
    }
    const resyncRevision = socket.sent.at(-1)!.revision;
    await deliver("live.resync", { revision: resyncRevision });
    // Resync defers query invalidation until live.subscribed ACKs the replacement revision.
    expect(pollRead).toHaveBeenCalledTimes(pending ? 1 : 0);
    // Duplicate/stale live.resync for the same revision triggers no extra refetch.
    await deliver("live.resync", { revision: resyncRevision });
    expect(pollRead).toHaveBeenCalledTimes(pending ? 1 : 0);

    const next = [{ id: "new-run", status: "running" }];
    pollRead.mockResolvedValue(next);
    await deliver("live.subscribed", { revision: socket.sent.at(-1)!.revision });
    if (pending) {
      expect(pollRead).toHaveBeenCalledTimes(1);
      await act(async () => release([]));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    }
    expect(pollRead).toHaveBeenCalledTimes(pending ? 2 : 1);
    expect(client.getQueryData(["company-1", "idle-run-fixture"])).toEqual(next);
  });

  it.each(["unmount", "disconnect", "company", "session", "hidden"])("discards a queued resync-ack refresh after %s", async change => {
    vi.stubGlobal("WebSocket", Socket);
    await renderPolling();
    const socket = Socket.instances[0];
    const deliver = async (type: string, extras: Record<string, unknown> = {}) => {
      await act(async () => socket.onmessage?.({ data: JSON.stringify({ type, version: 1, ...extras }) }));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    };
    await act(async () => socket.onopen?.());
    await deliver("live.capabilities", { capabilities: ["run-interests"] });
    await deliver("live.subscribed", { revision: socket.sent.at(-1)!.revision });
    let release!: (value: unknown) => void;
    pollRead.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await act(async () => { void client.invalidateQueries({ queryKey: ["company-1", "idle-run-fixture"] }); });
    await deliver("live.resync", { revision: socket.sent.at(-1)!.revision });
    await deliver("live.subscribed", { revision: socket.sent.at(-1)!.revision });
    if (change === "unmount") await act(async () => root.unmount());
    if (change === "disconnect") await act(async () => socket.onerror?.());
    if (change === "company") { companySelection.id = "company-2"; await renderPolling(); }
    if (change === "session") {
      const next = { user: { id: "viewer" }, session: { id: "replacement", userId: "viewer" } };
      sessionRead.mockResolvedValue(next);
      await act(async () => client.setQueryData(queryKeys.auth.session, next));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    }
    if (change === "hidden") await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const reads = pollRead.mock.calls.length;
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => release([]));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(pollRead).toHaveBeenCalledTimes(reads);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it.each([null, []])("keeps setup polling, then stops known-empty polling after connection for %j", async (data) => {
    vi.stubGlobal("WebSocket", Socket);
    pollRead.mockResolvedValue(data);
    await renderPolling();
    expect(container.textContent).toBe("fallback");
    pollRead.mockClear();
    await advancePolls(3);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(3);
    await act(async () => Socket.instances[0].onopen?.());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(container.textContent).toBe("connected");
    const readsAfterOpen = pollRead.mock.calls.length;
    await advancePolls(10);
    expect(pollRead).toHaveBeenCalledTimes(readsAfterOpen);
  });

  it.each([
    ["a run list", [{ id: "run-1", status: "running" }]],
    ["a single run", { id: "run-1", status: "running" }],
  ])("slows active work polling to the safety interval while connected for %s", async (_label, data) => {
    vi.stubGlobal("WebSocket", Socket);
    pollRead.mockResolvedValue(data);
    await renderPolling();
    await act(async () => Socket.instances[0].onopen?.());
    await advancePolls(1);
    pollRead.mockClear();
    // Lifecycle events refresh active runs while connected; no one-second reads.
    await advancePolls(5);
    expect(pollRead).not.toHaveBeenCalled();
    await advancePolls(Math.ceil(CONNECTED_ACTIVE_RUN_REFETCH_MS / 1000));
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("reads task browsers again when the connection opens during an older empty read", async () => {
    vi.stubGlobal("WebSocket", Socket);
    const started = [{ id: "browser-1", status: "running" }];
    let release!: (value: unknown) => void;
    const browsersRead = vi.fn<() => Promise<unknown>>().mockResolvedValue(started);
    function Browsers() {
      const connected = useHasCompanyLiveConnection("company-1");
      useQuery({
        queryKey: taskBrowsersQueryKey("task-1"), queryFn: browsersRead,
        refetchInterval: (query) => taskBrowsersRefetchInterval(connected, query.state as Parameters<typeof taskBrowsersRefetchInterval>[1]),
      });
      return null;
    }
    browsersRead.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await act(async () => root.render(
      <QueryClientProvider client={client}><LiveUpdatesProvider><Browsers /></LiveUpdatesProvider></QueryClientProvider>,
    ));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(browsersRead).toHaveBeenCalledTimes(1);
    // The browser starts while the socket is closed; its activity is not replayed.
    await act(async () => Socket.instances[0].onopen?.());
    await act(async () => release([]));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(browsersRead).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(taskBrowsersQueryKey("task-1"))).toEqual(started);
  });

  it("reads an idle task browser list once when the connection opens", async () => {
    vi.stubGlobal("WebSocket", Socket);
    const browsersRead = vi.fn<() => Promise<unknown>>().mockResolvedValue([]);
    function Browsers() {
      const connected = useHasCompanyLiveConnection("company-1");
      useQuery({
        queryKey: taskBrowsersQueryKey("task-1"), queryFn: browsersRead,
        refetchInterval: (query) => taskBrowsersRefetchInterval(connected, query.state as Parameters<typeof taskBrowsersRefetchInterval>[1]),
      });
      return null;
    }
    await act(async () => root.render(
      <QueryClientProvider client={client}><LiveUpdatesProvider><Browsers /></LiveUpdatesProvider></QueryClientProvider>,
    ));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    browsersRead.mockClear();
    await act(async () => Socket.instances[0].onopen?.());
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    // The open reconcile reads it once; it is not followed up as an older read.
    expect(browsersRead).toHaveBeenCalledTimes(1);
  });

  it("keeps one-second polling for active work after the connection closes", async () => {
    vi.stubGlobal("WebSocket", Socket);
    pollRead.mockResolvedValue([{ id: "run-1", status: "running" }]);
    await renderPolling();
    await act(async () => Socket.instances[0].onopen?.());
    await act(async () => Socket.instances[0].onclose?.());
    pollRead.mockClear();
    await advancePolls(3);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps fallback polling for an unrecognized active result while connected", async () => {
    vi.stubGlobal("WebSocket", Socket);
    pollRead.mockResolvedValue({ id: "run-1" });
    await renderPolling();
    await act(async () => Socket.instances[0].onopen?.());
    pollRead.mockClear();
    await advancePolls(3);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps polling a failed query with previously empty data until it recovers", async () => {
    vi.stubGlobal("WebSocket", Socket);
    await renderPolling();
    await act(async () => Socket.instances[0].onopen?.());
    pollRead.mockRejectedValue(new Error("Read unavailable"));
    await act(async () => { await client.invalidateQueries({ queryKey: ["company-1", "idle-run-fixture"] }); });
    expect(client.getQueryState(["company-1", "idle-run-fixture"])?.status).toBe("error");
    pollRead.mockClear();
    await advancePolls(3);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(3);
    pollRead.mockResolvedValue([]);
    await advancePolls(1);
    expect(client.getQueryState(["company-1", "idle-run-fixture"])?.status).toBe("success");
    const afterRecovery = pollRead.mock.calls.length;
    await advancePolls(5);
    expect(pollRead).toHaveBeenCalledTimes(afterRecovery);
  });

  it("retains an initial pending read until it resolves after the connection opens", async () => {
    vi.stubGlobal("WebSocket", Socket);
    let resolveRead!: (value: unknown) => void;
    pollRead.mockImplementation(() => new Promise((resolve) => { resolveRead = resolve; }));
    await renderPolling();
    await act(async () => Socket.instances[0].onopen?.());
    expect(container.textContent).toBe("connected");
    expect(client.getQueryState(["company-1", "idle-run-fixture"])?.status).toBe("pending");
    expect(pollRead).toHaveBeenCalledTimes(1);
    await act(async () => resolveRead([]));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(client.getQueryData(["company-1", "idle-run-fixture"])).toEqual([]);
    await advancePolls(5);
    expect(pollRead).toHaveBeenCalledTimes(1);
  });

  it("resumes local polling on error before close, and stops it after recovery", async () => {
    vi.stubGlobal("WebSocket", Socket);
    await renderPolling();
    const first = Socket.instances[0];
    await act(async () => first.onopen?.());
    await act(async () => first.onerror?.());
    expect(container.textContent).toBe("fallback");
    pollRead.mockClear();
    await advancePolls(3);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(3);
    await act(async () => first.onclose?.());
    await advancePolls(2);
    expect(Socket.instances.length).toBeGreaterThan(1);
    await act(async () => Socket.instances.at(-1)?.onopen?.());
    expect(container.textContent).toBe("connected");
    const afterRecovery = pollRead.mock.calls.length;
    await advancePolls(10);
    expect(pollRead).toHaveBeenCalledTimes(afterRecovery);
  });

  it.each(["company", "session"])("requires a new connection after a %s change and ignores stale callbacks", async (scope) => {
    vi.stubGlobal("WebSocket", Socket);
    await renderPolling();
    const first = Socket.instances[0];
    await act(async () => first.onopen?.());
    const oldOpen = first.onopen, oldClose = first.onclose, oldError = first.onerror;
    if (scope === "company") {
      companySelection.id = "company-2";
      await renderPolling();
    } else {
      const nextSession = { user: { id: "viewer" }, session: { id: "replacement-session", userId: "viewer" } };
      sessionRead.mockResolvedValue(nextSession);
      await act(async () => client.setQueryData(queryKeys.auth.session, nextSession));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    }
    expect(container.textContent).toBe("fallback");
    await act(async () => oldOpen?.());
    expect(container.textContent).toBe("fallback");
    pollRead.mockClear();
    await advancePolls(2);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(2);
    await act(async () => Socket.instances.at(-1)?.onopen?.());
    expect(container.textContent).toBe("connected");
    await act(async () => { oldClose?.(); oldError?.(); });
    expect(container.textContent).toBe("connected");
    const afterOpen = pollRead.mock.calls.length;
    await advancePolls(5);
    expect(pollRead).toHaveBeenCalledTimes(afterOpen);
  });

  // A session restored from the saved query cache has no session id. Its first
  // verified read is the same sign-in, so the socket stays open and nothing is
  // refetched. Before, the new id reconnected the socket, and that open
  // refreshed every active query, session and health included.
  it("keeps the socket when the restored session is verified for the same user", async () => {
    vi.stubGlobal("WebSocket", Socket);
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" }, session: { userId: "viewer" } });
    await renderPolling();
    expect(Socket.instances).toHaveLength(1);
    await act(async () => Socket.instances[0].onopen?.());
    expect(container.textContent).toBe("connected");
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" }, session: { id: "session", userId: "viewer" } }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(Socket.instances).toHaveLength(1);
    expect(container.textContent).toBe("connected");
    expect(invalidate).not.toHaveBeenCalled();
    // A later replacement session still needs a new connection.
    await act(async () => client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" }, session: { id: "replacement", userId: "viewer" } }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(Socket.instances).toHaveLength(2);
  });

  it("reconnects when the verified session belongs to another user", async () => {
    vi.stubGlobal("WebSocket", Socket);
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" }, session: { userId: "viewer" } });
    await renderPolling();
    await act(async () => Socket.instances[0].onopen?.());
    await act(async () => client.setQueryData(queryKeys.auth.session, { user: { id: "other" }, session: { id: "other-session", userId: "other" } }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(Socket.instances).toHaveLength(2);
    expect(container.textContent).toBe("fallback");
  });

  it.each(["DEMO-1", "issue-1"])("discovers and finishes runs with cache key %s on an unfocused non-task route", async queryRef => {
    vi.stubGlobal("WebSocket", Socket);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const runRead = vi.fn<() => Promise<unknown>>().mockResolvedValue([]);
    const activeRead = vi.fn<() => Promise<unknown>>().mockResolvedValue(null);
    function TaskRuns() {
      const connected = useTaskRunLiveUpdates({ companyId: "company-1", issueId: "issue-1", issueQueryRef: queryRef, assigneeAgentId: "agent-1" });
      const runs = useQuery({ queryKey: queryKeys.issues.liveRuns(queryRef), queryFn: runRead,
        refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 1000) });
      useQuery({ queryKey: queryKeys.issues.activeRun(queryRef), queryFn: activeRead,
        refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 1000) });
      return <span>{JSON.stringify(runs.data)}</span>;
    }
    await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><TaskRuns /></LiveUpdatesProvider></QueryClientProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const socket = Socket.instances[0];
    await act(async () => socket.onopen?.());
    runRead.mockClear(); activeRead.mockClear();
    await advancePolls(5);
    expect(runRead).not.toHaveBeenCalled();
    expect(activeRead).not.toHaveBeenCalled();
    const deliver = async (companyId: string, payload: Record<string, unknown>, type = "heartbeat.run.queued") => {
      await act(async () => socket.onmessage?.({ data: JSON.stringify({ id: 1, companyId,
        type, createdAt: "2020-01-01T00:00:00Z", payload }) }));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    };
    await deliver("company-2", { issueId: "issue-1", agentId: "agent-1", runId: "foreign" });
    await deliver("company-1", { issueId: "other-issue", agentId: "agent-1", runId: "other" });
    expect(runRead).not.toHaveBeenCalled();
    expect(activeRead).not.toHaveBeenCalled();
    runRead.mockResolvedValue([{ id: "new-run", status: "running" }]);
    activeRead.mockResolvedValue({ id: "new-run", status: "running" });
    await deliver("company-1", { issueId: "issue-1", agentId: "new-agent", runId: "new-run" });
    expect(runRead).toHaveBeenCalledTimes(1);
    expect(activeRead).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("new-run");
    await deliver("company-1", { agentId: "reviewer-agent", runId: "reviewer-run-without-task-id" });
    expect(runRead).toHaveBeenCalledTimes(2);
    expect(activeRead).toHaveBeenCalledTimes(2);
    runRead.mockResolvedValue([]);
    activeRead.mockResolvedValue(null);
    await deliver("company-1", { issueId: "issue-1", agentId: "agent-1", runId: "new-run", status: "succeeded" }, "heartbeat.run.status");
    expect(client.getQueryData(queryKeys.issues.liveRuns(queryRef))).toEqual([]);
    expect(container.textContent).not.toContain("new-run");
  });

  it.each(["initial", "background", "connection setup"])("refetches after an older empty %s read settles when run events arrive during it", async (phase) => {
    vi.stubGlobal("WebSocket", Socket);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const queryKey = queryKeys.issues.liveRuns("DEMO-1");
    const runRead = vi.fn<() => Promise<unknown>>().mockResolvedValue([]);
    let resolveOlder!: (value: unknown) => void;
    const older = new Promise((resolve) => { resolveOlder = resolve; });
    if (phase !== "background") runRead.mockImplementationOnce(() => older);
    function TaskRuns() {
      const connected = useTaskRunLiveUpdates({ companyId: "company-1", issueId: "issue-1", issueQueryRef: "DEMO-1", assigneeAgentId: "agent-1" });
      const { data } = useQuery({ queryKey, queryFn: runRead,
        refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 1000) });
      return <span>{JSON.stringify(data)}</span>;
    }
    await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><TaskRuns /></LiveUpdatesProvider></QueryClientProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const socket = Socket.instances[0];
    await act(async () => socket.onopen?.());
    if (phase === "background") {
      runRead.mockClear();
      runRead.mockImplementationOnce(() => older);
      await act(async () => { void client.invalidateQueries({ queryKey }); });
    }
    runRead.mockResolvedValue([{ id: "new-run", status: "running" }]);
    expect(runRead).toHaveBeenCalledTimes(1);
    await act(async () => {
      for (let id = 1; phase !== "connection setup" && id <= 3; id += 1) socket.onmessage?.({ data: JSON.stringify({ id,
        companyId: "company-1", type: "heartbeat.run.queued", createdAt: "2020-01-01T00:00:00Z",
        payload: { issueId: "issue-1", agentId: "agent-1", runId: "new-run" } }) });
    });
    expect(runRead).toHaveBeenCalledTimes(1);
    await act(async () => resolveOlder([]));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(runRead).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(queryKey)).toEqual([{ id: "new-run", status: "running" }]);
    expect(container.textContent).toContain("new-run");
  });

  it.each(["unmount", "disconnect", "company", "session", "task"])("discards the old follow-up refresh after %s during an older read", async (change) => {
    vi.stubGlobal("WebSocket", Socket);
    let resolveOlder!: (value: unknown) => void;
    const older = new Promise((resolve) => { resolveOlder = resolve; });
    const runRead = vi.fn<() => Promise<unknown>>().mockResolvedValue([]).mockImplementationOnce(() => older);
    function TaskRuns({ task = "1" }: { task?: string }) {
      const queryRef = `DEMO-${task}`;
      const connected = useTaskRunLiveUpdates({ companyId: "company-1", issueId: `issue-${task}`, issueQueryRef: queryRef, assigneeAgentId: "agent-1" });
      useQuery({ queryKey: queryKeys.issues.liveRuns(queryRef), queryFn: runRead,
        refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 1000) });
      return null;
    }
    const render = async (task = "1") => {
      await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><TaskRuns task={task} /></LiveUpdatesProvider></QueryClientProvider>));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    };
    await render();
    const socket = Socket.instances[0];
    await act(async () => socket.onopen?.());
    await act(async () => socket.onmessage?.({ data: JSON.stringify({ id: 1, companyId: "company-1",
      type: "heartbeat.run.queued", createdAt: "2020-01-01T00:00:00Z",
      payload: { issueId: "issue-1", agentId: "agent-1", runId: "new-run" } }) }));
    if (change === "unmount") await act(async () => root.unmount());
    if (change === "disconnect") await act(async () => socket.onerror?.());
    if (change === "company") { companySelection.id = "company-2"; await render(); }
    if (change === "task") await render("2");
    if (change === "session") {
      const nextSession = { user: { id: "viewer" }, session: { id: "replacement-session", userId: "viewer" } };
      sessionRead.mockResolvedValue(nextSession);
      await act(async () => client.setQueryData(queryKeys.auth.session, nextSession));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    }
    const readsAfterChange = runRead.mock.calls.length;
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => resolveOlder([]));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(runRead).toHaveBeenCalledTimes(readsAfterChange);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it.each(["focused", "unfocused"])("refreshes once for a start event with two run observers on a %s task view", async focus => {
    vi.stubGlobal("WebSocket", Socket);
    vi.spyOn(document, "hasFocus").mockReturnValue(focus === "focused");
    routeSelection.pathname = "/DEMO/issues/DEMO-1";
    const queryRef = "DEMO-1";
    client.setQueryData(queryKeys.issues.detail(queryRef), { id: "issue-1", companyId: "company-1", assigneeAgentId: "agent-1" });
    const runRead = vi.fn<() => Promise<unknown>>().mockResolvedValue([]);
    const activeRead = vi.fn<() => Promise<unknown>>().mockResolvedValue(null);
    function Reads({ connected, interval }: { connected: boolean; interval: number }) {
      useQuery({ queryKey: queryKeys.issues.liveRuns(queryRef), queryFn: runRead,
        refetchInterval: query => liveRunRefetchInterval(connected, query.state, interval) });
      useQuery({ queryKey: queryKeys.issues.activeRun(queryRef), queryFn: activeRead,
        refetchInterval: query => liveRunRefetchInterval(connected, query.state, interval) });
      return null;
    }
    function TaskRuns() {
      const connected = useTaskRunLiveUpdates({ companyId: "company-1", issueId: "issue-1", issueQueryRef: queryRef, assigneeAgentId: "agent-1" });
      return <><Reads connected={connected} interval={1000} /><Reads connected={connected} interval={3000} /></>;
    }
    await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><TaskRuns /></LiveUpdatesProvider></QueryClientProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const socket = Socket.instances[0];
    await act(async () => socket.onopen?.());
    await act(async () => vi.advanceTimersByTimeAsync(301));
    runRead.mockClear(); activeRead.mockClear();
    await act(async () => socket.onmessage?.({ data: JSON.stringify({ id: 1, companyId: "company-1",
      type: "heartbeat.run.queued", createdAt: "2020-01-01T00:00:00Z",
      payload: { agentId: "agent-1", runId: "new-run" } }) }));
    await act(async () => vi.advanceTimersByTimeAsync(301));
    expect(runRead).toHaveBeenCalledTimes(1);
    expect(activeRead).toHaveBeenCalledTimes(1);
  });

  it.each([
    { focused: true, issueId: "chat-1" },
    { focused: false, issueId: "chat-1" },
    { focused: false, issueId: undefined },
  ])("settles a failed turn in a visible chat without a local submission (focused=$focused, issue=$issueId)", async ({ focused, issueId }) => {
    vi.stubGlobal("WebSocket", Socket);
    vi.spyOn(document, "hasFocus").mockReturnValue(focused);
    routeSelection.pathname = "/DEMO/chats/agent-1";
    const connectivity = createConnectivityStore({ browserOnline: true });
    client = createAppQueryClient({ connectivity }, { defaultOptions: { queries: { staleTime: 30_000 } } });
    const chat = { id: "chat-1", companyId: "company-1", assigneeAgentId: "agent-1", conversationAgentId: "agent-1" };
    client.setQueryData(queryKeys.companies.list("viewer"), { companies: [{ id: chat.companyId, issuePrefix: "DEMO" }] });
    client.setQueryData(queryKeys.agents.list(chat.companyId), [{ id: chat.assigneeAgentId }]);
    client.setQueryData(queryKeys.agentChats.detail(chat.companyId, "viewer", chat.assigneeAgentId), chat);
    const run = { runId: "run-1", agentId: chat.assigneeAgentId, createdAt: new Date(), startedAt: null };
    let status = "queued";
    const readHistory = vi.fn(async () => ({ runs: [{ ...run, status }], hasEarlierRuns: false }));
    const readDetail = vi.fn(async () => ({ ...chat, interruption: {
      state: "working" as const, responsibility: "system" as const, nextRetryAt: null, userAction: null,
      canRetry: false, intentId: null, observedRunId: run.runId, observedRunStatus: status, sourceRunIds: [run.runId],
      recheckAfterMs: status === "failed" ? 90_000 : undefined,
    } }));
    function Chat() {
      const connected = useTaskRunLiveUpdates({ ...chat, issueId: chat.id, issueQueryRef: chat.id });
      const { data: live } = useQuery({ queryKey: queryKeys.issues.liveRuns(chat.id),
        queryFn: async () => status === "failed" ? [] : [{ id: run.runId, status }],
        refetchInterval: query => liveRunRefetchInterval(connected, query.state, 1000) });
      const { data: history } = useQuery({ queryKey: recentIssueRunWindowQueryKey(chat.id), queryFn: readHistory,
        refetchInterval: live?.length ? CONNECTED_ACTIVE_RUN_REFETCH_MS : false });
      const { data: detail } = useQuery({ queryKey: queryKeys.issues.detail(chat.id), queryFn: readDetail });
      const submission = useRunnerSubmission({ issueId: chat.id, agentId: run.agentId, comments: [], issueStatus: "blocked",
        runId: live?.[0]?.id ?? null, linkedRuns: history?.runs, interruption: detail?.interruption });
      return <span>{live?.[0]?.status ?? (submission.preparing ? "preparing" : history?.runs[0]?.status)}</span>;
    }
    try {
      await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><Chat /></LiveUpdatesProvider></QueryClientProvider>));
      await act(async () => vi.advanceTimersByTimeAsync(5));
      const socket = Socket.instances[0];
      await act(async () => socket.onopen?.());
      const deliver = async (issueId: string | undefined, next: string, runId = run.runId) => {
        await act(async () => socket.onmessage?.({ data: JSON.stringify({ id: 1, companyId: chat.companyId,
          type: "heartbeat.run.status", createdAt: new Date(), payload: { issueId, agentId: run.agentId, runId, status: next } }) }));
        await act(async () => vi.advanceTimersByTimeAsync(305));
      };
      expect(container.textContent).toBe("queued");
      status = "running";
      await deliver(chat.id, status);
      expect(container.textContent).toBe("running");
      await act(async () => vi.advanceTimersByTimeAsync(CONNECTED_ACTIVE_RUN_REFETCH_MS));
      expect(client.getQueryData(recentIssueRunWindowQueryKey(chat.id))).toMatchObject({ runs: [{ status }] });
      expect(readHistory).toHaveBeenCalled();
      expect(readDetail).toHaveBeenCalled();
      readHistory.mockClear();
      readDetail.mockClear();
      await deliver("other-chat", "failed", "other-run");
      if (!focused) await deliver(undefined, "failed", "other-run");
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      await deliver(issueId, "failed");
      visibility.mockReturnValue("visible");
      expect(readHistory).not.toHaveBeenCalled();
      expect(readDetail).not.toHaveBeenCalled();
      status = "failed";
      await deliver(issueId, status);
      expect(container.textContent).toBe("failed");
      expect(readHistory).toHaveBeenCalledOnce();
      expect(readDetail).toHaveBeenCalledOnce();
    } finally {
      connectivity.dispose();
    }
  });

  it.each(["present", "empty", "missing", "newer run", "pending bootstrap"] as const)(
    "clears a finished run in an unfocused chat before an older read settles (live cache %s)",
    async liveCache => {
      vi.stubGlobal("WebSocket", Socket);
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      routeSelection.pathname = "/DEMO/chats/agent-1";
      const chat = { id: liveCache === "pending bootstrap" ? "chat-bootstrap" : "chat-1", companyId: "company-1", assigneeAgentId: "agent-1", conversationAgentId: "agent-1" };
      const run: LiveRunForIssue = {
        id: "run-1", issueId: chat.id, agentId: chat.assigneeAgentId, agentName: "Dot",
        adapterType: "paperclip_runner", runtimeMode: "native", status: "running",
        invocationSource: "on_demand", triggerDetail: null, startedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(), finishedAt: null,
      };
      const runKeys = { live: queryKeys.issues.liveRuns(chat.id), active: queryKeys.issues.activeRun(chat.id),
        detail: queryKeys.issues.detail(chat.id) };
      client.setQueryData(queryKeys.companies.list("viewer"), { companies: [{ id: chat.companyId, issuePrefix: "DEMO" }] });
      client.setQueryData(queryKeys.agents.list(chat.companyId), [{ id: chat.assigneeAgentId }]);
      client.setQueryData(queryKeys.agentChats.detail(chat.companyId, "viewer", chat.assigneeAgentId), chat);
      client.setQueryData(runKeys.detail, { ...chat, executionRunId: liveCache === "present" ? run.id : null });
      const bootstrapPending = liveCache === "pending bootstrap";
      if (liveCache !== "missing" && !bootstrapPending) {
        client.setQueryData(runKeys.live, liveCache === "present" ? [run] : []);
      }
      client.setQueryData(runKeys.active, run);
      let resolveOldRead!: (value: LiveRunForIssue[]) => void;
      const oldRead = new Promise<LiveRunForIssue[]>(resolve => { resolveOldRead = resolve; });
      let resolveFreshRead!: (value: LiveRunForIssue[]) => void;
      const freshRead = new Promise<LiveRunForIssue[]>(resolve => { resolveFreshRead = resolve; });
      const liveRead = vi.fn<(options?: { signal?: AbortSignal }) => Promise<LiveRunForIssue[]>>()
        .mockImplementation(() => new Promise(() => {}));
      type BootstrapResponse = Awaited<ReturnType<typeof issuesApi.chatBootstrap>>;
      let resolveBootstrap!: (value: BootstrapResponse) => void;
      const bootstrap = new Promise<BootstrapResponse>(resolve => { resolveBootstrap = resolve; });
      if (bootstrapPending) {
        vi.spyOn(issuesApi, "chatBootstrap").mockReturnValueOnce(bootstrap);
        void startIssueChatBootstrap(client, chat.companyId, chat.id);
      } else {
        liveRead.mockReturnValueOnce(oldRead);
      }
      liveRead.mockReturnValueOnce(freshRead);
      const activeRead = vi.fn<() => Promise<LiveRunForIssue | null>>().mockImplementation(() => new Promise(() => {}));
      function Chat() {
        useTaskRunLiveUpdates({ ...chat, issueId: chat.id, issueQueryRef: chat.id });
        const { data: live } = useQuery({
          queryKey: runKeys.live,
          queryFn: ({ signal }) => readFromIssueChatBootstrap(client, runKeys.live, chat.id, item => item.liveRuns, liveRead, { signal }),
        });
        const { data: active } = useQuery({
          queryKey: runKeys.active,
          queryFn: ({ signal }) => readFromIssueChatBootstrap(client, runKeys.active, chat.id, item => item.activeRun, activeRead, { signal }),
        });
        const selected = resolveInterruptibleIssueRun(active, live);
        return selected ? <span>Working <button data-testid="stop" data-run={selected.id}>Stop</button></span> : <span>Idle</span>;
      }
      await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><Chat /></LiveUpdatesProvider></QueryClientProvider>));
      await act(async () => vi.advanceTimersByTimeAsync(5));
      const socket = Socket.instances[0];
      await act(async () => socket.onopen?.());
      await act(async () => vi.advanceTimersByTimeAsync(305));
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(run.id);
      await act(async () => {
        void client.invalidateQueries({ queryKey: runKeys.live, exact: true }, { cancelRefetch: false });
        await vi.advanceTimersByTimeAsync(5);
      });
      expect(liveRead).toHaveBeenCalledTimes(bootstrapPending ? 0 : 1);
      const nextRun = { ...run, id: "run-2" };
      const nextRunInCache = liveCache === "newer run";
      if (nextRunInCache) {
        await act(async () => client.setQueryData(runKeys.live, [nextRun]));
      }
      const displayedRunId = () => container.querySelector('[data-testid="stop"]')?.getAttribute("data-run") ?? null;
      let eventId = 0;
      const deliverTerminal = async (runId: string) => {
        await act(async () => socket.onmessage?.({ data: JSON.stringify({ id: ++eventId, companyId: chat.companyId,
          type: "heartbeat.run.status", createdAt: new Date().toISOString(),
          payload: { issueId: chat.id, agentId: run.agentId, runId, status: "succeeded" } }) }));
        await act(async () => vi.advanceTimersByTimeAsync(5));
      };
      await deliverTerminal("other-run");
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(run.id);
      await deliverTerminal(run.id);
      expect(displayedRunId()).toBe(nextRunInCache ? nextRun.id : null);
      expect(client.getQueryData(runKeys.detail)).toMatchObject({ executionRunId: null });
      expect(Object.values(runKeys).map(key => client.getQueryState(key)?.error ?? null)).toEqual([null, null, null]);

      await act(async () => {
        if (bootstrapPending) {
          resolveBootstrap({ items: [{
            ref: chat.id,
            issue: chat as Issue,
            recentComments: { comments: [], hasMore: false, latestCommentId: null },
            commentInputFacts: [],
            recentActivity: [],
            recentRuns: [],
            interactions: [],
            attachments: [],
            liveRuns: [run],
            activeRun: run,
          }] });
        } else {
          resolveOldRead([run]);
        }
      });
      await act(async () => vi.advanceTimersByTimeAsync(5));
      expect(displayedRunId()).toBe(nextRunInCache ? nextRun.id : null);

      expect(liveRead).toHaveBeenCalledTimes(bootstrapPending ? 1 : 2);
      if (!bootstrapPending) expect(liveRead.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
      await act(async () => resolveFreshRead([nextRun]));
      await act(async () => vi.advanceTimersByTimeAsync(5));
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(nextRun.id);
      await deliverTerminal(run.id);
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(nextRun.id);
    },
  );

  it.each(["focused", "unfocused"])("loads the saved answer when a run ends on a %s task view", async focus => {
    vi.stubGlobal("WebSocket", Socket);
    vi.spyOn(document, "hasFocus").mockReturnValue(focus === "focused");
    routeSelection.pathname = "/DEMO/issues/DEMO-1";
    client.setQueryData(queryKeys.issues.detail("DEMO-1"), { id: "issue-1", companyId: "company-1", identifier: "DEMO-1", assigneeAgentId: "agent-1" });
    const commentsRead = vi.fn<() => Promise<string[]>>().mockResolvedValue(["question"]);
    function Comments() {
      const { data } = useQuery({ queryKey: [...queryKeys.issues.comments("DEMO-1"), "recent"], queryFn: commentsRead, staleTime: 30_000 });
      return <span>{data?.join(" ")}</span>;
    }
    await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><Comments /></LiveUpdatesProvider></QueryClientProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const socket = Socket.instances[0];
    await act(async () => socket.onopen?.());
    await act(async () => vi.advanceTimersByTimeAsync(301));
    commentsRead.mockResolvedValue(["question", "answer"]);
    await act(async () => socket.onmessage?.({ data: JSON.stringify({ id: 1, companyId: "company-1",
      type: "heartbeat.run.status", createdAt: "2020-01-01T00:00:00Z",
      payload: { issueId: "issue-1", agentId: "agent-1", runId: "run-1", status: "succeeded" } }) }));
    await act(async () => vi.advanceTimersByTimeAsync(301));
    expect(container.textContent).toContain("question answer");
  });

  it("does not queue a duplicate live-runs fetch on mount when the websocket is already connected and a read is in flight", async () => {
    vi.stubGlobal("WebSocket", Socket);
    let resolveInFlight!: (value: unknown) => void;
    const inFlight = new Promise((resolve) => { resolveInFlight = resolve; });
    const runRead = vi.fn<() => Promise<unknown>>().mockImplementationOnce(() => inFlight).mockResolvedValue([]);
    const queryKey = queryKeys.issues.liveRuns("DEMO-9");
    function Wrapper({ showTask }: { showTask: boolean }) {
      return (
        <QueryClientProvider client={client}>
          <LiveUpdatesProvider>
            {showTask ? <TaskRuns /> : null}
          </LiveUpdatesProvider>
        </QueryClientProvider>
      );
    }
    function TaskRuns() {
      const connected = useTaskRunLiveUpdates({ companyId: "company-1", issueId: "issue-9", issueQueryRef: "DEMO-9", assigneeAgentId: "agent-1" });
      useQuery({ queryKey, queryFn: runRead, staleTime: 30_000,
        refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 1000) });
      return null;
    }
    await act(async () => root.render(<Wrapper showTask={false} />));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await act(async () => Socket.instances[0].onopen?.());
    await act(async () => root.render(<Wrapper showTask={true} />));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(runRead).toHaveBeenCalledTimes(1);
    await act(async () => resolveInFlight([]));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(runRead).toHaveBeenCalledTimes(1);
  });

  it("keeps polling unassigned tasks even with a healthy shared connection", async () => {
    vi.stubGlobal("WebSocket", Socket);
    function UnassignedTask() {
      const connected = useTaskRunLiveUpdates({ companyId: "company-1", issueId: "issue-1", issueQueryRef: "issue-1", assigneeAgentId: null });
      useQuery({ queryKey: queryKeys.issues.liveRuns("issue-1"), queryFn: pollRead,
        refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, 1000) });
      return <span>{connected ? "connected" : "fallback"}</span>;
    }
    await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><UnassignedTask /></LiveUpdatesProvider></QueryClientProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await act(async () => Socket.instances[0].onopen?.());
    expect(container.textContent).toBe("fallback");
    pollRead.mockClear();
    await advancePolls(2);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("retains polling for another company and outside the provider", async () => {
    vi.stubGlobal("WebSocket", Socket);
    await renderPolling("company-2");
    await act(async () => Socket.instances[0].onopen?.());
    expect(container.textContent).toBe("fallback");
    pollRead.mockClear();
    await advancePolls(2);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(2);
    await renderPolling("company-2", false);
    expect(container.textContent).toBe("fallback");
    pollRead.mockClear();
    await advancePolls(2);
    expect(pollRead.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("drops readiness while hidden and does not poll or retry after unmount", async () => {
    vi.stubGlobal("WebSocket", Socket);
    await renderPolling();
    await act(async () => Socket.instances[0].onopen?.());
    const visibility = vi.spyOn(document, "visibilityState", "get");
    await act(async () => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("fallback");
    pollRead.mockClear();
    const count = Socket.instances.length;
    await advancePolls(5);
    expect(pollRead).not.toHaveBeenCalled();
    expect(Socket.instances).toHaveLength(count);
    await act(async () => root.unmount());
    await advancePolls(5);
    expect(pollRead).not.toHaveBeenCalled();
    expect(Socket.instances).toHaveLength(count);
  });

  it("reconciles updates between the initial query and the first socket connection", async () => {
    vi.stubGlobal("WebSocket", Socket);
    await render();
    expect(container.textContent).toBe("current task data");
    expect(Socket.instances).toHaveLength(1);

    // The server saves a reply after the page read but before it subscribes.
    // There is no event replay and this is not a reconnect.
    read.mockResolvedValue("reply saved during connection setup");
    await act(async () => Socket.instances[0].onopen?.());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(container.textContent).toBe("reply saved during connection setup");
    expect(sessionRead).not.toHaveBeenCalled();
    expect(healthRead).not.toHaveBeenCalled();
    const readsAfterConnect = read.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(read).toHaveBeenCalledTimes(readsAfterConnect);
    await act(async () => Socket.instances[0].onclose?.());
    await act(async () => vi.advanceTimersByTimeAsync(1_001));
    await act(async () => Socket.instances.at(-1)?.onopen?.());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(sessionRead).toHaveBeenCalled();
    expect(healthRead).toHaveBeenCalled();
  });

  it.each(["missing", "throws"])("polls visible data and resumes realtime when the constructor %s", async (failure) => {
    vi.stubGlobal("WebSocket", failure === "missing" ? undefined : class {
      constructor() { throw new DOMException("Blocked", "SecurityError"); }
    });
    await render();
    expect(container.textContent).toBe("current task data");
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(read).toHaveBeenCalledTimes(2);

    vi.stubGlobal("WebSocket", Socket);
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(Socket.instances).toHaveLength(1);
    await act(async () => Socket.instances[0].onopen?.());
    const readsAfterRecovery = read.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(read).toHaveBeenCalledTimes(readsAfterRecovery);
    expect(Socket.instances).toHaveLength(1);

    // An ordinary disconnect must re-enable the same fallback.
    await act(async () => Socket.instances[0].onclose?.());
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(read.mock.calls.length).toBeGreaterThan(readsAfterRecovery);
  });

  it("stops fallback reads and connection retries while hidden and after unmount", async () => {
    const construct = vi.fn();
    vi.stubGlobal("WebSocket", class {
      constructor() { construct(); throw new Error("Unavailable"); }
    });
    await render();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    await act(async () => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const attempts = construct.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(read).toHaveBeenCalledTimes(1);
    expect(construct).toHaveBeenCalledTimes(attempts);
    await act(async () => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => vi.advanceTimersByTimeAsync(15_001));
    expect(read.mock.calls.length).toBeGreaterThan(1);
    await act(async () => root.unmount());
    const readsAtUnmount = read.mock.calls.length;
    const attemptsAtUnmount = construct.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(read).toHaveBeenCalledTimes(readsAtUnmount);
    expect(construct).toHaveBeenCalledTimes(attemptsAtUnmount);
  });

  it("skips the 1s duplicate refetch wave (including bootstrap queries) on fresh initial socket open, calms background attention/inbox noise, and still reconciles direct actions and genuine reconnects", async () => {
    vi.stubGlobal("WebSocket", Socket);
    routeSelection.pathname = "/DEMO/issues";
    routeSelection.search = "?view=mine";

    const mineContextKey = [...queryKeys.issues.list("company-1"), "mine-context", "viewer"] as const;
    const inboxMineRead = vi.fn(async () => {
      const snapshot = { userId: "viewer", issues: [], contextIssues: [], failureRuns: [], failureIssueIds: [] };
      client.setQueryData(mineContextKey, snapshot);
      return snapshot.issues;
    });
    const summariesRead = vi.fn(async () => []);
    const agentsRead = vi.fn(async () => [{ id: "agent-1", name: "Agent 1", status: "running" }]);
    const liveRunsRead = vi.fn(async () => [{ id: "run-1", status: "running", agentId: "agent-1", issueId: "task-1" }]);
    const attentionSummaryRead = vi.fn(async () => ({ deskBadgeCount: 0 }));
    const boardAccessRead = vi.fn(async () => ({ userId: "viewer", isInstanceAdmin: false, companyIds: ["company-1"] }));
    const companiesRead = vi.fn(async () => ({ companies: [{ id: "company-1" }], unauthorized: false }));
    const primaryAgentRead = vi.fn(async () => ({ primaryAgentId: "agent-1", initialized: true }));
    const cloudInferenceRead = vi.fn(async () => ({ status: "active" }));
    const detailRead = vi.fn(async () => ({ id: "task-1", title: "Task 1" }));

    function WarmReloadPage() {
      useQuery({ queryKey: [...queryKeys.issues.listMineByMe("company-1"), "index", "with-routine-executions", "live-descendant-summary", 100, "viewer"], queryFn: inboxMineRead });
      useQuery({ queryKey: queryKeys.issues.summaryBatch("company-1", "viewer", ["task-1"]), queryFn: summariesRead });
      useQuery({ queryKey: queryKeys.agents.list("company-1"), queryFn: agentsRead });
      useQuery({ queryKey: queryKeys.liveRuns("company-1"), queryFn: liveRunsRead });
      useQuery({ queryKey: [...queryKeys.attention("company-1"), "viewer", "summary"], queryFn: attentionSummaryRead });
      useQuery({ queryKey: [...queryKeys.access.currentBoardAccess, "viewer"], queryFn: boardAccessRead });
      useQuery({ queryKey: queryKeys.companies.list("viewer"), queryFn: companiesRead });
      useQuery({ queryKey: queryKeys.primaryAgent.mine("company-1", "viewer"), queryFn: primaryAgentRead });
      useQuery({ queryKey: queryKeys.cloudInference.status("company-1"), queryFn: cloudInferenceRead });
      useQuery({ queryKey: queryKeys.issues.detail("task-1"), queryFn: detailRead });
      return <span>mounted</span>;
    }

    await act(async () => root.render(
      <QueryClientProvider client={client}><LiveUpdatesProvider><WarmReloadPage /></LiveUpdatesProvider></QueryClientProvider>,
    ));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(inboxMineRead).toHaveBeenCalledTimes(1);
    expect(summariesRead).toHaveBeenCalledTimes(1);
    expect(agentsRead).toHaveBeenCalledTimes(1);
    expect(liveRunsRead).toHaveBeenCalledTimes(1);
    expect(attentionSummaryRead).toHaveBeenCalledTimes(1);
    expect(boardAccessRead).toHaveBeenCalledTimes(1);
    expect(companiesRead).toHaveBeenCalledTimes(1);
    expect(primaryAgentRead).toHaveBeenCalledTimes(1);
    expect(cloudInferenceRead).toHaveBeenCalledTimes(1);
    expect(detailRead).toHaveBeenCalledTimes(1);

    // 500ms later, initial healthy socket opens and receives background company events right away.
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await act(async () => Socket.instances[0].onopen?.());
    const sendWs = async (event: Record<string, unknown>) => {
      await act(async () => Socket.instances[0].onmessage?.({ data: JSON.stringify(event) }));
    };
    await sendWs({
      id: 1,
      companyId: "company-1",
      type: "activity.logged",
      createdAt: new Date().toISOString(),
      toastEligible: false,
      payload: { entityType: "issue", entityId: "other-1", action: "issue.updated", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] },
    });
    await sendWs({
      id: 2,
      companyId: "company-1",
      type: "activity.logged",
      createdAt: new Date().toISOString(),
      toastEligible: false,
      payload: { entityType: "issue", entityId: "other-2", action: "issue.status_decision_recorded", actorType: "system", actorId: "native-status-committer", recentSubtaskParentIds: [] },
    });
    await sendWs({
      id: 3,
      companyId: "company-1",
      type: "activity.logged",
      createdAt: new Date().toISOString(),
      toastEligible: false,
      payload: { entityType: "issue", entityId: "other-3", action: "issue.thread_interaction_created", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] },
    });
    await sendWs({
      id: 4,
      companyId: "company-1",
      type: "activity.logged",
      createdAt: new Date().toISOString(),
      payload: { entityType: "approval", entityId: "app-1", action: "approval.created", actorType: "agent", actorId: "agent-1" },
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    // Zero duplicate wave on freshly booted company lists, bootstrap metadata, and off-surface attention summary.
    expect(inboxMineRead).toHaveBeenCalledTimes(1);
    expect(summariesRead).toHaveBeenCalledTimes(1);
    expect(agentsRead).toHaveBeenCalledTimes(1);
    expect(liveRunsRead).toHaveBeenCalledTimes(1);
    expect(attentionSummaryRead).toHaveBeenCalledTimes(1);
    expect(boardAccessRead).toHaveBeenCalledTimes(1);
    expect(companiesRead).toHaveBeenCalledTimes(1);
    expect(primaryAgentRead).toHaveBeenCalledTimes(1);
    expect(cloudInferenceRead).toHaveBeenCalledTimes(1);
    // Per-entity detail query still reconciles on initial healthy open.
    expect(detailRead).toHaveBeenCalledTimes(2);

    // 30s of unrelated comment/update chatter does not fire 10s inbox/mine refetches or burst attention/summary.
    for (let i = 0; i < 6; i += 1) {
      await sendWs({
        id: 10 + i,
        companyId: "company-1",
        type: "activity.logged",
        createdAt: new Date().toISOString(),
        toastEligible: false,
        payload: { entityType: "issue", entityId: `unrelated-${i}`, action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] },
      });
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
    }
    expect(inboxMineRead).toHaveBeenCalledTimes(1);
    expect(attentionSummaryRead).toHaveBeenCalledTimes(1);

    // Direct user attention mutation refreshes attention/summary immediately (300ms fast lane).
    await sendWs({
      id: 20,
      companyId: "company-1",
      type: "activity.logged",
      createdAt: new Date().toISOString(),
      payload: { entityType: "company", action: "inbox.dismissed" },
    });
    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(attentionSummaryRead).toHaveBeenCalledTimes(2);

    // Viewer-relevant task mention refreshes inbox/mine promptly (300ms leading edge once quiet >=10s).
    await sendWs({
      id: 21,
      companyId: "company-1",
      type: "activity.logged",
      createdAt: new Date().toISOString(),
      toastEligible: true,
      payload: { entityType: "issue", entityId: "mentioned-1", action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] },
    });
    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(inboxMineRead).toHaveBeenCalledTimes(2);

    // Genuine disconnect + reconnect still reconciles every active query (including bootstrap reads).
    await act(async () => Socket.instances[0].onclose?.());
    await act(async () => vi.advanceTimersByTimeAsync(1_001));
    await act(async () => Socket.instances.at(-1)?.onopen?.());
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(inboxMineRead).toHaveBeenCalledTimes(3);
    expect(summariesRead).toHaveBeenCalledTimes(2);
    expect(agentsRead).toHaveBeenCalledTimes(2);
    expect(liveRunsRead).toHaveBeenCalledTimes(2);
    expect(attentionSummaryRead).toHaveBeenCalledTimes(3);
    expect(boardAccessRead).toHaveBeenCalledTimes(2);
    expect(companiesRead).toHaveBeenCalledTimes(2);
    expect(primaryAgentRead).toHaveBeenCalledTimes(2);
    expect(cloudInferenceRead).toHaveBeenCalledTimes(2);
  });
});
