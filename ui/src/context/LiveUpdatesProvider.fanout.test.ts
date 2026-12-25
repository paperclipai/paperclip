// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver, type QueryObserverOptions } from "@tanstack/react-query";
import type { TaskBrowser } from "@paperclipai/shared";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";
import { createCoalescingQueryClient } from "../lib/query-invalidation-batcher";
import { liveRunRefetchInterval } from "../lib/live-runs-cache";
import { taskBrowsersQueryKey, taskBrowsersRefetchInterval } from "../hooks/useTaskBrowsers";
import { queryKeys } from "../lib/queryKeys";
import { issueCommentInputFactsQueryKey, recentIssueActivityQueryKey } from "../lib/issue-chat-history-queries";

const COMPANY = "company-1";
const TASK_UUID = "11111111-1111-4111-8111-111111111111";
const TASK_REF = "DEMO-1";
const ACTOR = { userId: "viewer", agentId: null };
// The staging capture that motivated this test observed one task for 17 seconds.
const WINDOW_MS = 17_000;

type Counter = ReturnType<typeof vi.fn>;

const liveRun = {
  id: "run-open", status: "running", invocationSource: "assignment", triggerDetail: null,
  startedAt: "2026-11-09T00:00:00.000Z", finishedAt: null, createdAt: "2026-11-09T00:00:00.000Z",
  agentId: "agent-1", agentName: "Agent One", adapterType: "claude_local", issueId: TASK_UUID,
};

function observe<T>(client: QueryClient, options: QueryObserverOptions<T, Error, T, T, readonly unknown[]>) {
  const observer = new QueryObserver(client, options);
  return observer.subscribe(() => {});
}

/**
 * Mount the reads an open, running task keeps active: the sidebar's recent-task
 * summaries and agent list, the company run list, the task's child lists, its
 * run list (two observers at the task view's two intervals), and its browsers.
 */
function mountOpenTask(client: QueryClient, connected: boolean) {
  const counters: Record<string, Counter> = {};
  const read = <T,>(name: string, data: T) => {
    counters[name] ??= vi.fn(async () => data);
    return counters[name] as unknown as () => Promise<T>;
  };
  const stale = { staleTime: 30_000 };
  const unsubscribes = [
    observe(client, { queryKey: queryKeys.issues.summaryBatch(COMPANY, "viewer", ["a", "b"]), queryFn: read("summaries", []), ...stale }),
    observe(client, { queryKey: queryKeys.agents.list(COMPANY), queryFn: read("agents", []), ...stale }),
    observe(client, { queryKey: queryKeys.liveRuns(COMPANY), queryFn: read("companyLiveRuns", [liveRun]), ...stale }),
    observe(client, { queryKey: queryKeys.issues.listByParent(COMPANY, TASK_UUID), queryFn: read("parentList", []), ...stale }),
    observe(client, { queryKey: queryKeys.issues.listCreatedFromIssue(COMPANY, TASK_UUID), queryFn: read("createdFromList", []), ...stale }),
    observe(client, { queryKey: queryKeys.issues.listByDescendantRoot(COMPANY, TASK_UUID), queryFn: read("descendantList", []), ...stale }),
    ...[1000, 3000].map((fallback) => observe<unknown[]>(client, {
      queryKey: queryKeys.issues.liveRuns(TASK_REF), queryFn: read("taskLiveRuns", [liveRun]), ...stale,
      refetchInterval: (query) => liveRunRefetchInterval(connected, query.state, fallback),
    })),
    observe<TaskBrowser[]>(client, {
      queryKey: taskBrowsersQueryKey(TASK_UUID), queryFn: read("taskBrowsers", [] as TaskBrowser[]), ...stale,
      refetchInterval: (query) => taskBrowsersRefetchInterval(connected, query.state),
    }),
  ];
  return { counters, unmount: () => unsubscribes.forEach((unsubscribe) => unsubscribe()) };
}

/**
 * A busy company: other agents' runs change state about once a second and
 * other tasks log activity a little more often. None of it is about the open task.
 */
function deliverBusyCompanyStream(client: QueryClient) {
  const gate = { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() };
  let id = 0;
  const deliver = (type: string, payload: Record<string, unknown>) =>
    __liveUpdatesTestUtils.handleLiveEvent(client, COMPANY, `/DEMO/issues/${TASK_REF}`, {
      id: ++id, companyId: COMPANY, type, createdAt: new Date().toISOString(), payload,
    } as Parameters<typeof __liveUpdatesTestUtils.handleLiveEvent>[3], () => null, gate, ACTOR);
  const timers = [
    setInterval(() => deliver("heartbeat.run.status", {
      runId: `run-other-${id % 4}`, agentId: `agent-${id % 4}`, issueId: `other-${id % 4}`, status: "running",
    }), 1000),
    setInterval(() => deliver("activity.logged", {
      entityType: "issue", entityId: `other-${id % 5}`, action: "issue.comment_added", actorType: "agent", actorId: "agent-2",
    }), 700),
  ];
  return () => timers.forEach((timer) => clearInterval(timer));
}

async function countRequests(connected: boolean, wire: (client: QueryClient) => { client: QueryClient; dispose: () => void }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const live = wire(client);
  const task = mountOpenTask(client, connected);
  await vi.advanceTimersByTimeAsync(0);
  const stop = connected ? deliverBusyCompanyStream(live.client) : () => {};
  await vi.advanceTimersByTimeAsync(WINDOW_MS);
  stop();
  task.unmount();
  live.dispose();
  client.clear();
  return Object.fromEntries(Object.entries(task.counters).map(([name, fn]) => [name, fn.mock.calls.length]));
}

const liveWiring = (client: QueryClient) => {
  const batcher = __liveUpdatesTestUtils.createLiveInvalidationBatcher(client, COMPANY);
  return { client: createCoalescingQueryClient(client, batcher), dispose: batcher.dispose };
};

describe("open-task request fan-out", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-09T12:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it.each([false, true])("replays completed-run assessments with mounted chat history and task panels (hint=%s)", async withHint => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const live = liveWiring(client);
    const panels = vi.fn(async (_kind: string) => []);
    const inputs = vi.fn(async () => []);
    const history = vi.fn(async () => []);
    const kinds = ["chat-handoffs", "pending-questions", "decision-receipts"];
    const stops = [
      ...kinds.map(kind => observe(client, { queryKey: ["issues", kind, TASK_UUID, ACTOR.userId],
        initialData: [], queryFn: () => panels(kind) })),
      observe(client, { queryKey: recentIssueActivityQueryKey(TASK_UUID), initialData: [], queryFn: history }),
      ...Array.from({ length: 20 }, (_, i) => observe(client, {
        queryKey: [...issueCommentInputFactsQueryKey(TASK_UUID), "batch", [`comment-${i}`]],
        initialData: [], queryFn: inputs,
      })),
    ];
    const gate = { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() };
    let id = 0;
    const event = (payload: Record<string, unknown>) => __liveUpdatesTestUtils.handleLiveEvent(live.client, COMPANY,
      `/DEMO/issues/${TASK_UUID}`, { id: ++id, companyId: COMPANY, type: "activity.logged", createdAt: new Date().toISOString(), payload },
      () => null, gate, ACTOR);
    try {
      event({ entityType: "issue", entityId: TASK_UUID, action: "issue.updated", actorType: "system",
        actorId: "conversation", chatTaskPanelsUnchanged: true });
      for (let i = 0; i < 13; i++) {
        // Give each audit entry its own normal flush window. Signed-in events omit the old run IDs.
        await vi.advanceTimersByTimeAsync(500);
        event({ entityType: "issue", entityId: TASK_UUID, action: "issue.status_decision_recorded", actorType: "system",
          actorId: "native-status-committer", ...(withHint ? { chatTaskPanelsUnchanged: true } : {}) });
      }
      event({ entityType: "environment_lease", entityId: "lease", action: "environment.lease_acquired" });
      await vi.advanceTimersByTimeAsync(500);
      for (const kind of kinds) expect(panels.mock.calls.filter(([value]) => value === kind)).toHaveLength(withHint ? 0 : 13);
      expect(history).toHaveBeenCalledTimes(14);
      expect(inputs).not.toHaveBeenCalled();
    } finally {
      stops.forEach(stop => stop());
      live.dispose();
      client.clear();
    }
  });

  it("bounds company-wide refetches and connected run and browser polling during a busy 17-second visit", async () => {
    const counts = await countRequests(true, liveWiring);
    // Printed for the before/after comparison in the pull request.
    console.info("open-task fan-out (connected, busy company)", JSON.stringify(counts));
    // Ambient lists: the first mount plus at most one refresh per spacing window.
    for (const name of ["summaries", "agents", "parentList", "createdFromList", "descendantList"]) {
      expect(counts[name], name).toBeLessThanOrEqual(1 + Math.ceil(WINDOW_MS / 5_000));
      expect(counts[name], name).toBeGreaterThan(1);
    }
    // The task's run list waits for its own lifecycle events plus a slow safety read.
    expect(counts.taskLiveRuns).toBeLessThanOrEqual(1 + Math.floor(WINDOW_MS / 15_000));
    // No browsers and an open connection: one read; browser activity refreshes it.
    expect(counts.taskBrowsers).toBe(1);
  });

  it("keeps the polling fallback while the live connection is closed", async () => {
    const counts = await countRequests(false, (client) => ({ client, dispose: () => {} }));
    expect(counts.taskLiveRuns).toBeGreaterThanOrEqual(WINDOW_MS / 1000);
    expect(counts.taskBrowsers).toBeGreaterThanOrEqual(WINDOW_MS / 3000);
  });

  it("refreshes ambient lists after one normal batch when the company is quiet", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const live = liveWiring(client);
    const task = mountOpenTask(client, true);
    await vi.advanceTimersByTimeAsync(0);
    __liveUpdatesTestUtils.invalidateActivityQueries(live.client, COMPANY,
      { entityType: "issue", entityId: "other-1", action: "issue.updated", actorType: "agent", actorId: "agent-2" }, ACTOR);
    await vi.advanceTimersByTimeAsync(400);
    expect(task.counters.summaries).toHaveBeenCalledTimes(2);
    expect(task.counters.descendantList).toHaveBeenCalledTimes(2);
    task.unmount();
    live.dispose();
    client.clear();
  });
});

describe("onboarding live refresh", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("refreshes onboarding completion while an unrelated company read is still running", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const live = liveWiring(client);
    const onboardingKey = queryKeys.issues.onboardingFirstTask(COMPANY);
    const onboarding = { id: TASK_UUID, originKind: "onboarding_first_task", status: "todo" };
    const readOnboarding = vi.fn(async () => [{ ...onboarding, status: "done" }]);
    let completeDashboard!: (value: Record<string, never>) => void;
    const dashboardRequest = new Promise<Record<string, never>>(resolve => { completeDashboard = resolve; });
    const readDashboard = vi.fn(() => dashboardRequest);
    const stopDashboard = observe(client, {
      queryKey: queryKeys.dashboard(COMPANY), initialData: {}, queryFn: readDashboard,
    });
    const stopOnboarding = observe(client, {
      queryKey: onboardingKey, initialData: [onboarding], queryFn: readOnboarding,
    });
    try {
      void live.client.invalidateQueries({ queryKey: queryKeys.dashboard(COMPANY) });
      await vi.advanceTimersByTimeAsync(400);
      expect(readDashboard).toHaveBeenCalledOnce();
      expect(client.isFetching({ queryKey: queryKeys.dashboard(COMPANY) })).toBe(1);

      const completeTask = (entityId: string) => __liveUpdatesTestUtils.invalidateActivityQueries(live.client, COMPANY, {
        entityType: "issue", entityId, action: "issue.updated", actorType: "user",
        actorId: ACTOR.userId, details: { status: "done" },
      }, ACTOR);
      completeTask("another-task");
      await vi.advanceTimersByTimeAsync(400);
      expect(readOnboarding).not.toHaveBeenCalled();

      completeTask(TASK_UUID);
      await vi.advanceTimersByTimeAsync(400);
      expect(readOnboarding).toHaveBeenCalledOnce();
      expect(client.getQueryData(onboardingKey)).toEqual([{ ...onboarding, status: "done" }]);
      expect(client.isFetching({ queryKey: queryKeys.dashboard(COMPANY) })).toBe(1);

      completeTask(TASK_UUID);
      await vi.advanceTimersByTimeAsync(400);
      expect(readOnboarding).toHaveBeenCalledOnce();
    } finally {
      completeDashboard({});
      stopDashboard();
      stopOnboarding();
      live.dispose();
      client.clear();
    }
  });
});

describe("task browser refresh", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("refreshes the open task's browsers on its browser activity only", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const live = liveWiring(client);
    const task = mountOpenTask(client, true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task.counters.taskBrowsers).toHaveBeenCalledTimes(1);
    const activity = (entityId: string, action: string) => __liveUpdatesTestUtils.invalidateActivityQueries(live.client, COMPANY,
      { entityType: "issue", entityId, action, actorType: "system", actorId: "browser-use-cloud" }, ACTOR);
    activity(TASK_UUID, "browser.started");
    await vi.advanceTimersByTimeAsync(400);
    expect(task.counters.taskBrowsers).toHaveBeenCalledTimes(2);
    activity("other-1", "browser.started");
    activity(TASK_UUID, "issue.comment_added");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task.counters.taskBrowsers).toHaveBeenCalledTimes(2);
    task.unmount();
    live.dispose();
    client.clear();
  });
});

describe("ambient invalidation lane", () => {
  const { isAmbientCompanyQueryKey } = __liveUpdatesTestUtils;

  it.each([
    queryKeys.issues.list(COMPANY),
    queryKeys.issues.summaryBatch(COMPANY, "viewer", ["a"]),
    queryKeys.issues.listByDescendantRoot(COMPANY, TASK_UUID),
    queryKeys.agents.list(COMPANY),
    queryKeys.liveRuns(COMPANY),
    queryKeys.heartbeats(COMPANY),
    queryKeys.sidebarBadges(COMPANY),
    queryKeys.dashboard(COMPANY),
    queryKeys.activity(COMPANY),
  ].map((key) => [key]))("spaces the company-wide key %j", (queryKey) => {
    expect(isAmbientCompanyQueryKey(COMPANY, queryKey)).toBe(true);
  });

  it.each([
    queryKeys.issues.detail(TASK_REF),
    queryKeys.issues.comments(TASK_UUID),
    queryKeys.issues.liveRuns(TASK_REF),
    queryKeys.issues.activeRun(TASK_UUID),
    queryKeys.agents.detail("agent-1"),
    taskBrowsersQueryKey(TASK_UUID),
    queryKeys.attention(COMPANY),
    queryKeys.issues.list("company-2"),
  ].map((key) => [key]))("keeps %j on the fast lane", (queryKey) => {
    expect(isAmbientCompanyQueryKey(COMPANY, queryKey)).toBe(false);
  });

  it("uses no ambient lane without a live company", () => {
    expect(isAmbientCompanyQueryKey(null, queryKeys.issues.list(COMPANY))).toBe(false);
  });
});

describe("issues?view=mine 60-second busy-company fan-out", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-09T12:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("keeps static/derived reads at 1 request and bounds ambient refetches across a 60s active-runs visit", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const live = liveWiring(client);
    const counters: Record<string, Counter> = {};
    const read = <T,>(name: string, data: T) => {
      counters[name] ??= vi.fn(async () => data);
      return counters[name] as unknown as () => Promise<T>;
    };
    const stale = { staleTime: 30_000 };
    const agentsFixture = [
      { id: "agent-0", name: "Agent 0", status: "idle" },
      { id: "agent-1", name: "Agent 1", status: "idle" },
      { id: "agent-2", name: "Agent 2", status: "idle" },
      { id: "agent-3", name: "Agent 3", status: "idle" },
    ];
    const unsubscribes = [
      observe(client, { queryKey: [...queryKeys.issues.listMineByMe(COMPANY), "index", 100, "viewer"], queryFn: read("inboxMine", []), ...stale }),
      observe(client, { queryKey: queryKeys.issues.summaryBatch(COMPANY, "viewer", ["live-0", "live-1", "live-2", "live-3"]), queryFn: read("summaries", []), ...stale }),
      observe(client, { queryKey: queryKeys.agents.list(COMPANY), queryFn: read("agents", agentsFixture), ...stale }),
      observe(client, { queryKey: queryKeys.issues.labels(COMPANY), queryFn: read("labels", [{ id: "l1", name: "bug" }]), ...stale }),
      observe(client, { queryKey: queryKeys.issues.onboardingFirstTask(COMPANY), queryFn: read("onboardingFirstTask", []), staleTime: 5 * 60_000 }),
      observe(client, { queryKey: [...queryKeys.issues.list(COMPANY), "visible-row-details", ["live-0", "live-1", "live-2", "live-3"]], queryFn: read("visibleRowDetails", []), ...stale }),
      observe(client, { queryKey: queryKeys.cloud.stacks, queryFn: read("cloudStacks", { stacks: [] }), staleTime: 5 * 60_000 }),
      observe(client, { queryKey: queryKeys.access.companyUserDirectory(COMPANY), queryFn: read("userDirectory", { users: [] }), ...stale }),
    ];
    await vi.advanceTimersByTimeAsync(0);

    // Simulate initial healthy socket open reconciliation 300ms after mount.
    await vi.advanceTimersByTimeAsync(300);
    await client.invalidateQueries({
      type: "active",
      predicate: (query) => __liveUpdatesTestUtils.shouldReconcileOnInitialHealthyOpen(COMPANY, query),
    }, { cancelRefetch: false });

    // Deliver 60 seconds of 4 active live tasks emitting run ticks, agent.status, and comments.
    const gate = { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() };
    let seq = 0;
    const deliver = (type: string, payload: Record<string, unknown>) =>
      __liveUpdatesTestUtils.handleLiveEvent(live.client, COMPANY, "/issues?view=mine", {
        id: ++seq, companyId: COMPANY, type, createdAt: new Date().toISOString(), payload,
      } as Parameters<typeof __liveUpdatesTestUtils.handleLiveEvent>[3], () => null, gate, ACTOR);

    const timers = [
      setInterval(() => deliver("heartbeat.run.status", {
        runId: `run-${seq % 4}`, agentId: `agent-${seq % 4}`, issueId: `live-${seq % 4}`, status: "running",
      }), 1_500),
      setInterval(() => deliver("agent.status", {
        agentId: `agent-${seq % 4}`, status: seq % 2 === 0 ? "running" : "idle",
      }), 2_000),
      setInterval(() => deliver("activity.logged", {
        entityType: "issue", entityId: `live-${seq % 4}`, action: "issue.comment_added", actorType: "agent", actorId: `agent-${seq % 4}`,
      }), 1_200),
    ];

    await vi.advanceTimersByTimeAsync(60_000);
    timers.forEach((timer) => clearInterval(timer));
    unsubscribes.forEach((unsubscribe) => unsubscribe());
    live.dispose();
    client.clear();

    const counts = Object.fromEntries(Object.entries(counters).map(([name, fn]) => [name, fn.mock.calls.length]));
    console.info("issues?view=mine 60s fan-out (connected, 4 live tasks)", JSON.stringify(counts));

    // Static / derived reads never refetch during steady-state live activity.
    expect(counts.labels).toBe(1);
    expect(counts.onboardingFirstTask).toBe(1);
    expect(counts.visibleRowDetails).toBe(1);
    expect(counts.cloudStacks).toBe(1);
    expect(counts.userDirectory).toBe(1);
    // Ambient company lists: mount + initial healthy open + at most 1 per 10s window (~7-8 max).
    expect(counts.inboxMine).toBeLessThanOrEqual(8);
    expect(counts.summaries).toBeLessThanOrEqual(8);
    expect(counts.agents).toBeLessThanOrEqual(8);
  });

  it("eliminates the 1s post-reload duplicate wave and calms 90s /issues?view=mine background refetches while keeping direct user attention & /decisions immediate", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let pathname = "/DEMO/issues";
    let search = "?view=mine";
    const batcher = __liveUpdatesTestUtils.createLiveInvalidationBatcher(client, COMPANY);
    const counters: Record<string, Counter> = {};
    const read = <T,>(name: string, data: T) => {
      counters[name] ??= vi.fn(async () => data);
      return counters[name] as unknown as () => Promise<T>;
    };
    const agentsFixture = [
      { id: "agent-1", name: "Agent 1", status: "running" },
      { id: "agent-2", name: "Agent 2", status: "running" },
    ];
    const liveRunsFixture = [
      { ...liveRun, id: "run-1", agentId: "agent-1", issueId: "live-1", status: "running" },
      { ...liveRun, id: "run-2", agentId: "agent-2", issueId: "live-2", status: "running" },
    ];
    const mineSnapshot = {
      userId: "viewer",
      issues: [{ id: "live-1", interruption: null }, { id: "live-2", interruption: null }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };

    const mineContextKey = [...queryKeys.issues.list(COMPANY), "mine-context", "viewer"] as const;
    const mineQueryKey = [...queryKeys.issues.listMineByMe(COMPANY), "index", "with-routine-executions", "live-descendant-summary", 100, "viewer"] as const;
    const inboxMineRead = vi.fn(async () => {
      client.setQueryData(mineContextKey, mineSnapshot);
      return mineSnapshot.issues;
    });
    counters.inboxMine = inboxMineRead;

    const unsubscribes = [
      observe(client, { queryKey: mineQueryKey, queryFn: inboxMineRead, staleTime: 30_000 }),
      observe(client, { queryKey: queryKeys.issues.summaryBatch(COMPANY, "viewer", ["live-1", "live-2"]), queryFn: read("summaries", []), staleTime: 30_000 }),
      observe(client, { queryKey: queryKeys.agents.list(COMPANY), queryFn: read("agents", agentsFixture), staleTime: 30_000 }),
      observe(client, { queryKey: queryKeys.liveRuns(COMPANY), queryFn: read("liveRuns", liveRunsFixture), staleTime: 30_000 }),
      observe(client, { queryKey: [...queryKeys.attention(COMPANY), "viewer", "summary"], queryFn: read("attentionSummary", { deskBadgeCount: 1 }), staleTime: 45_000 }),
    ];
    // Mount fetches complete at t=500ms.
    await vi.advanceTimersByTimeAsync(500);
    expect(counters.inboxMine).toHaveBeenCalledTimes(1);
    expect(counters.summaries).toHaveBeenCalledTimes(1);
    expect(counters.agents).toHaveBeenCalledTimes(1);
    expect(counters.liveRuns).toHaveBeenCalledTimes(1);
    expect(counters.attentionSummary).toHaveBeenCalledTimes(1);

    // 1 second after mount: initial healthy socket open + immediate live tick.
    await vi.advanceTimersByTimeAsync(500);
    const openAt = Date.now();
    batcher.markBaseline(openAt);
    await client.invalidateQueries({
      type: "active",
      predicate: (query) => __liveUpdatesTestUtils.shouldReconcileOnInitialHealthyOpen(COMPANY, query, {
        now: openAt,
        isRestoredSavedRead: false,
        onAttentionSurface: __liveUpdatesTestUtils.isAttentionSurfaceLocation(pathname, search),
      }),
    }, { cancelRefetch: false });

    const gate = { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() };
    let seq = 0;
    const deliver = (type: string, payload: Record<string, unknown>, extra?: { toastEligible?: boolean }) => {
      const event = {
        id: ++seq,
        companyId: COMPANY,
        type,
        createdAt: new Date().toISOString(),
        payload,
        ...(extra?.toastEligible !== undefined ? { toastEligible: extra.toastEligible } : {}),
      };
      const useCalmAttention =
        !__liveUpdatesTestUtils.isAttentionSurfaceLocation(pathname, search) &&
        !__liveUpdatesTestUtils.isDirectAttentionLiveEvent(event, ACTOR);
      const inboxMineUrgency = __liveUpdatesTestUtils.resolveInboxMineEventUrgency(
        client,
        COMPANY,
        event as Parameters<typeof __liveUpdatesTestUtils.resolveInboxMineEventUrgency>[2],
        ACTOR,
      );
      const eventClient = batcher.clientForEvent({
        useCalmAttention,
        useCalmInboxMine: inboxMineUrgency === "calm",
      });
      __liveUpdatesTestUtils.handleLiveEvent(
        eventClient,
        COMPANY,
        pathname,
        event as Parameters<typeof __liveUpdatesTestUtils.handleLiveEvent>[3],
        () => null,
        gate,
        ACTOR,
        { calmAttention: useCalmAttention, inboxMineUrgency },
      );
    };

    // Immediate post-open tick at t=1.2s must NOT trigger a 1s double-refetch wave.
    await vi.advanceTimersByTimeAsync(200);
    deliver("heartbeat.run.queued", { runId: "run-1", agentId: "agent-1" });
    deliver("heartbeat.run.status", { runId: "run-1", agentId: "agent-1", issueId: "live-1", status: "running", recentSubtaskParentIds: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    const postReloadCounts = Object.fromEntries(Object.entries(counters).map(([name, fn]) => [name, fn.mock.calls.length]));
    console.info("issues?view=mine post-reload (t=2.2s)", JSON.stringify(postReloadCounts));
    expect(postReloadCounts).toEqual({
      inboxMine: 1,
      summaries: 1,
      agents: 1,
      liveRuns: 1,
      attentionSummary: 1,
    });

    // 45 seconds of pure heartbeat activity (2 live tasks emitting coalesced queued ticks,
    // unchanged running heartbeats, and agent.status updates — no issue mutations):
    // ALL FIVE endpoints stay at 1 request!
    const heartbeatTimers = [
      setInterval(() => deliver("heartbeat.run.queued", { runId: seq % 2 === 0 ? "run-1" : "run-2", agentId: seq % 2 === 0 ? "agent-1" : "agent-2" }), 2_500),
      setInterval(() => deliver("heartbeat.run.status", { runId: seq % 2 === 0 ? "run-1" : "run-2", agentId: seq % 2 === 0 ? "agent-1" : "agent-2", issueId: seq % 2 === 0 ? "live-1" : "live-2", status: "running", recentSubtaskParentIds: [] }), 3_000),
      setInterval(() => deliver("agent.status", { agentId: seq % 2 === 0 ? "agent-1" : "agent-2", status: "running" }), 4_000),
    ];
    await vi.advanceTimersByTimeAsync(45_000);
    const heartbeatOnlyCounts = Object.fromEntries(Object.entries(counters).map(([name, fn]) => [name, fn.mock.calls.length]));
    console.info("issues?view=mine 45s heartbeat-only (2 live tasks)", JSON.stringify(heartbeatOnlyCounts));
    expect(heartbeatOnlyCounts).toEqual({
      inboxMine: 1,
      summaries: 1,
      agents: 1,
      liveRuns: 1,
      attentionSummary: 1,
    });

    // Next 43 seconds include periodic unrelated issue updates every 5s (toastEligible: false)
    // plus background agent approvals/status decisions while browsing /DEMO/issues?view=mine:
    // inbox/mine stays at 1, agents/live-runs/summaries stay at 1, attention/summary stays calm (<=2 across 90s).
    const issueUpdateTimer = setInterval(
      () => deliver("activity.logged", { entityType: "issue", entityId: `unrelated-${seq % 3}`, action: "issue.updated", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] }, { toastEligible: false }),
      5_000,
    );
    await vi.advanceTimersByTimeAsync(43_000);
    heartbeatTimers.forEach((timer) => clearInterval(timer));
    clearInterval(issueUpdateTimer);

    const ninetySecCounts = Object.fromEntries(Object.entries(counters).map(([name, fn]) => [name, fn.mock.calls.length]));
    console.info("issues?view=mine 90s steady-state (2 live tasks + issue updates)", JSON.stringify(ninetySecCounts));

    // Off-surface attention/summary calms from ~10x to <=2 across 90s (mount + at most 1 per 45s window).
    expect(ninetySecCounts.attentionSummary).toBeLessThanOrEqual(2);
    // Unrelated background updates with toastEligible: false do not refetch inbox/mine every 10s.
    expect(ninetySecCounts.inboxMine).toBe(1);
    // Agents, live-runs, and summaries stay at 1 (no heartbeat churn on known agents/runs/non-task queued ticks).
    expect(ninetySecCounts.agents).toBe(1);
    expect(ninetySecCounts.liveRuns).toBe(1);
    expect(ninetySecCounts.summaries).toBe(1);

    // Current user's own attention mutation (e.g. claiming/dismissing from another tab) still refreshes
    // attention/summary within 300ms AND supersedes any queued off-surface calmAttention timer.
    const attentionBeforeDirect = counters.attentionSummary.mock.calls.length;
    deliver("activity.logged", { entityType: "issue", entityId: "unrelated-1", action: "issue.updated", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] }, { toastEligible: false });
    deliver("activity.logged", { entityType: "issue", entityId: "live-1", action: "attention.claimed", actorType: "user", actorId: "viewer", recentSubtaskParentIds: [] });
    await vi.advanceTimersByTimeAsync(350);
    expect(counters.attentionSummary).toHaveBeenCalledTimes(attentionBeforeDirect + 1);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(counters.attentionSummary).toHaveBeenCalledTimes(attentionBeforeDirect + 1);

    // On /decisions, generic run/issue events flush attention immediately (300ms fast lane).
    pathname = "/DEMO/decisions";
    search = "";
    const attentionOnDecisions = counters.attentionSummary.mock.calls.length;
    deliver("activity.logged", { entityType: "issue", entityId: "live-1", action: "issue.updated", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] });
    await vi.advanceTimersByTimeAsync(350);
    expect(counters.attentionSummary).toHaveBeenCalledTimes(attentionOnDecisions + 1);

    unsubscribes.forEach((unsubscribe) => unsubscribe());
    batcher.dispose();
    client.clear();
  });

  it("prevents off-surface attention/summary bursts/aborts and 10s inbox/mine polling during a 60s idle dwell with background company storms", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pathname = "/DEMO/issues";
    const search = "?view=mine";
    const batcher = __liveUpdatesTestUtils.createLiveInvalidationBatcher(client, COMPANY);

    const mineContextKey = [...queryKeys.issues.list(COMPANY), "mine-context", "viewer"] as const;
    const mineQueryKey = [...queryKeys.issues.listMineByMe(COMPANY), "index", "with-routine-executions", "live-descendant-summary", 100, "viewer"] as const;
    const attentionSummaryKey = [...queryKeys.attention(COMPANY), "viewer", "coordinator", "summary"] as const;

    let currentMineIssues: Array<{ id: string; interruption: null }> = [];
    let attentionAborts = 0;
    let inboxMineAborts = 0;

    const inboxMineRead = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<typeof currentMineIssues>((resolve, reject) => {
      const timer = setTimeout(() => {
        client.setQueryData(mineContextKey, {
          userId: "viewer",
          issues: currentMineIssues,
          contextIssues: [],
          failureRuns: [],
          failureIssueIds: [],
        });
        resolve(currentMineIssues);
      }, 200);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        inboxMineAborts += 1;
        reject(signal.reason);
      }, { once: true });
    }));

    // Simulate slow 3-second attention/summary responses to catch overlapping aborts.
    const attentionSummaryRead = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<{ deskBadgeCount: number }>((resolve, reject) => {
      const timer = setTimeout(() => resolve({ deskBadgeCount: 2 }), 3_000);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        attentionAborts += 1;
        reject(signal.reason);
      }, { once: true });
    }));

    const unsubscribes = [
      observe(client, { queryKey: mineQueryKey, queryFn: inboxMineRead, staleTime: 30_000 }),
      observe(client, { queryKey: attentionSummaryKey, queryFn: attentionSummaryRead, staleTime: 45_000 }),
    ];

    // Mount reads settle by t=3.1s; socket opens at t=500ms while reads are in flight.
    await vi.advanceTimersByTimeAsync(500);
    batcher.markBaseline(Date.now());
    await vi.advanceTimersByTimeAsync(2_600);
    expect(inboxMineRead).toHaveBeenCalledTimes(1);
    expect(attentionSummaryRead).toHaveBeenCalledTimes(1);

    const gate = { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() };
    let seq = 0;
    const deliver = (type: string, payload: Record<string, unknown>, extra?: { toastEligible?: boolean }) => {
      const event = {
        id: ++seq,
        companyId: COMPANY,
        type,
        createdAt: new Date().toISOString(),
        payload,
        ...(extra?.toastEligible !== undefined ? { toastEligible: extra.toastEligible } : {}),
      };
      const useCalmAttention =
        !__liveUpdatesTestUtils.isAttentionSurfaceLocation(pathname, search) &&
        !__liveUpdatesTestUtils.isDirectAttentionLiveEvent(event, ACTOR);
      const inboxMineUrgency = __liveUpdatesTestUtils.resolveInboxMineEventUrgency(
        client,
        COMPANY,
        event as Parameters<typeof __liveUpdatesTestUtils.resolveInboxMineEventUrgency>[2],
        ACTOR,
      );
      const eventClient = batcher.clientForEvent({
        useCalmAttention,
        useCalmInboxMine: inboxMineUrgency === "calm",
      });
      __liveUpdatesTestUtils.handleLiveEvent(
        eventClient,
        COMPANY,
        pathname,
        event as Parameters<typeof __liveUpdatesTestUtils.handleLiveEvent>[3],
        () => null,
        gate,
        ACTOR,
        { calmAttention: useCalmAttention, inboxMineUrgency },
      );
    };

    // 60 seconds of heavy background company activity while viewer has 0 Live tasks:
    // routine comments/updates/creates, native status decisions, agent thread interactions,
    // agent approvals/decisions, and unrelated heartbeat runs (including cancelled/failed).
    const stormTimers = [
      setInterval(() => deliver("activity.logged", {
        entityType: "issue", entityId: `bg-task-${seq % 10}`, action: "issue.comment_added",
        actorType: "agent", actorId: "agent-bg", recentSubtaskParentIds: [],
      }, { toastEligible: false }), 1_500),
      setInterval(() => deliver("activity.logged", {
        entityType: "issue", entityId: `bg-task-${seq % 10}`, action: "issue.updated",
        actorType: "agent", actorId: "agent-bg", recentSubtaskParentIds: [],
      }, { toastEligible: false }), 2_000),
      setInterval(() => deliver("activity.logged", {
        entityType: "issue", entityId: `bg-task-${seq % 10}`, action: "issue.status_decision_recorded",
        actorType: "system", actorId: "native-status-committer", recentSubtaskParentIds: [],
      }, { toastEligible: false }), 3_500),
      setInterval(() => deliver("activity.logged", {
        entityType: "issue", entityId: `bg-task-${seq % 10}`, action: "issue.thread_interaction_created",
        actorType: "agent", actorId: "agent-bg", recentSubtaskParentIds: [],
      }, { toastEligible: false }), 4_000),
      setInterval(() => deliver("activity.logged", {
        entityType: "approval", entityId: `bg-approval-${seq}`, action: "approval.created",
        actorType: "agent", actorId: "agent-bg",
      }), 5_000),
      setInterval(() => deliver("heartbeat.run.status", {
        runId: `bg-run-${seq}`, agentId: "agent-bg", issueId: `bg-task-${seq % 10}`,
        status: seq % 3 === 0 ? "failed" : seq % 3 === 1 ? "cancelled" : "succeeded",
        recentSubtaskParentIds: [],
      }, { toastEligible: false }), 3_000),
    ];

    await vi.advanceTimersByTimeAsync(60_000);
    stormTimers.forEach((timer) => clearInterval(timer));
    // Let any in-flight calm read settle.
    await vi.advanceTimersByTimeAsync(3_500);

    // Off-surface attention/summary is bounded by 45s calm lane (mount + 1 calm refresh) with ZERO aborts.
    expect(attentionSummaryRead.mock.calls.length).toBeLessThanOrEqual(2);
    expect(attentionAborts).toBe(0);
    // Idle 0-Live-task inbox/mine is bounded by 60s calm lane (mount + at most 1 calm refresh) instead of 6-9x every 10s.
    expect(inboxMineRead.mock.calls.length).toBeLessThanOrEqual(2);
    expect(inboxMineAborts).toBe(0);

    // Viewer-relevant task event (toastEligible: true) refreshes inbox/mine promptly (300ms leading edge once ambient lane is quiet).
    const mineBeforeMention = inboxMineRead.mock.calls.length;
    currentMineIssues = [{ id: "mentioned-task", interruption: null }];
    deliver("activity.logged", {
      entityType: "issue", entityId: "mentioned-task", action: "issue.comment_added",
      actorType: "agent", actorId: "agent-bg", recentSubtaskParentIds: [],
    }, { toastEligible: true });
    await vi.advanceTimersByTimeAsync(600);
    expect(inboxMineRead).toHaveBeenCalledTimes(mineBeforeMention + 1);

    // Tracked Mine task update (after 10s quiet window) also refreshes inbox/mine promptly.
    await vi.advanceTimersByTimeAsync(10_500);
    const mineBeforeTracked = inboxMineRead.mock.calls.length;
    deliver("activity.logged", {
      entityType: "issue", entityId: "mentioned-task", action: "issue.updated",
      actorType: "agent", actorId: "agent-bg", recentSubtaskParentIds: [],
    }, { toastEligible: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(inboxMineRead).toHaveBeenCalledTimes(mineBeforeTracked + 1);

    // Permission/audience change (decisionAudienceChanged) immediately resets attention/summary.
    const attentionBeforeReset = attentionSummaryRead.mock.calls.length;
    deliver("activity.logged", {
      entityType: "issue_access_grant", entityId: "grant-1", action: "issue_access_grant.revoked",
      actorType: "user", actorId: "admin-1",
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(attentionSummaryRead).toHaveBeenCalledTimes(attentionBeforeReset + 1);

    unsubscribes.forEach((unsubscribe) => unsubscribe());
    batcher.dispose();
    client.clear();
  });
});
