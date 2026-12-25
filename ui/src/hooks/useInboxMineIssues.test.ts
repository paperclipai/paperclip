// @vitest-environment jsdom

import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { approvalsApi } from "@/api/approvals";
import { ApiError } from "@/api/client";
import { inboxDismissalsApi } from "@/api/inboxDismissals";
import { issuesApi } from "@/api/issues";
import { TASK_VIEW_PREFETCH_HOVER_DWELL_MS, createTaskViewHoverPrefetcher } from "@/components/TaskViewsMenu";
import { EARLY_MINE_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import { shouldReconcileOnInitialHealthyOpen } from "@/lib/live-invalidation-policy";
import { isRestoredSavedRead, startPersistedQueryCache } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import type { IssueNavigationPrefetchHandlers } from "./useIssueNavigationPrefetch";
import { inboxMineContextKey, INBOX_MINE_STALE_TIME_MS, prefetchInboxMineIssues, useInboxMineIssues, useInboxMinePrefetchHandlers } from "./useInboxMineIssues";

describe("prefetchInboxMineIssues", () => {
  afterEach(() => {
    if (typeof window !== "undefined") {
      delete (window as unknown as Record<string, unknown>)[EARLY_MINE_BOOTSTRAP_GLOBAL];
    }
    vi.restoreAllMocks();
  });

  it("warms both the Mine issue list cache and paired mine-context snapshot", async () => {
    const client = new QueryClient();
    const snapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-1", title: "Mine task" }],
      contextIssues: [{ id: "parent-1", title: "Parent task" }],
      failureRuns: [],
      failureIssueIds: [],
    };
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue(snapshot as never);

    await prefetchInboxMineIssues(client, "company-1", "user-1");

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("company-1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(snapshot.issues);
    expect(client.getQueryData(inboxMineContextKey("company-1", "user-1"))).toEqual(snapshot);

    // Within staleTime, a second hover/intent does not duplicate the network request.
    await prefetchInboxMineIssues(client, "company-1", "user-1");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("falls back to the cached auth session userId and no-ops when company or user is missing", async () => {
    const client = new QueryClient();
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "session-user",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);

    await prefetchInboxMineIssues(client, null, "session-user");
    await prefetchInboxMineIssues(client, "company-1");
    expect(spy).not.toHaveBeenCalled();

    client.setQueryData(queryKeys.auth.session, { user: { id: "session-user" } });
    await prefetchInboxMineIssues(client, "company-1");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "session-user"))).toEqual([]);
  });

  it("adopts a fresh matching early Mine bootstrap without issuing a duplicate API request", async () => {
    const client = new QueryClient();
    const earlySnapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-early", title: "Preloaded task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    vi.stubGlobal("window", {
      [EARLY_MINE_BOOTSTRAP_GLOBAL]: {
        prefix: "PAP",
        startedAt: Date.now(),
        promise: Promise.resolve(earlySnapshot),
      },
    });
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "user-1",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);

    try {
      await prefetchInboxMineIssues(client, "company-1", "user-1");
      expect(spy).not.toHaveBeenCalled();
      expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(earlySnapshot.issues);
      expect(client.getQueryData(inboxMineContextKey("company-1", "user-1"))).toEqual(earlySnapshot);
      expect((window as unknown as Record<string, unknown>)[EARLY_MINE_BOOTSTRAP_GLOBAL]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores stale or mismatched early Mine bootstrap entries and falls back to issuesApi.inboxMine", async () => {
    const client = new QueryClient();
    const fallbackSnapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-live", title: "Live task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue(fallbackSnapshot as never);

    vi.stubGlobal("window", {
      [EARLY_MINE_BOOTSTRAP_GLOBAL]: {
        prefix: "OTHER",
        startedAt: Date.now(),
        promise: Promise.resolve({ ...fallbackSnapshot, companyId: "company-other" }),
      },
    });
    try {
      await prefetchInboxMineIssues(client, "company-1", "user-1");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(fallbackSnapshot.issues);

      const client2 = new QueryClient();
      (window as unknown as Record<string, unknown>)[EARLY_MINE_BOOTSTRAP_GLOBAL] = {
        prefix: "PAP",
        startedAt: Date.now() - 30_000,
        promise: Promise.resolve({ ...fallbackSnapshot, issues: [{ id: "stale" }] }),
      };
      await prefetchInboxMineIssues(client2, "company-1", "user-1");
      expect(spy).toHaveBeenCalledTimes(2);
      expect(client2.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(fallbackSnapshot.issues);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("discards an in-flight early Mine bootstrap that crosses the freshness limit before resolving", async () => {
    const client = new QueryClient();
    const fallbackSnapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-fresh-fallback", title: "Fresh fallback task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue(fallbackSnapshot as never);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    let resolveEarly!: (value: unknown) => void;
    const earlyPromise = new Promise((resolve) => {
      resolveEarly = resolve;
    });
    vi.stubGlobal("window", {
      [EARLY_MINE_BOOTSTRAP_GLOBAL]: {
        prefix: "PAP",
        startedAt: now,
        promise: earlyPromise,
      },
    });

    try {
      const pending = prefetchInboxMineIssues(client, "company-1", "user-1");
      // The entry was consumed while fresh, but crosses the 15s limit before settling.
      now += 15_000;
      resolveEarly({
        ...fallbackSnapshot,
        issues: [{ id: "issue-stale-in-flight", title: "Expired in-flight task" }],
      });
      await pending;

      expect(spy).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(fallbackSnapshot.issues);
      expect(client.getQueryData(inboxMineContextKey("company-1", "user-1"))).toEqual(fallbackSnapshot);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("warms Mine auxiliary reveal sources in parallel when includeAuxiliary is enabled", async () => {
    const client = new QueryClient();
    vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "user-1",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);
    const agentsSpy = vi.spyOn(agentsApi, "list").mockResolvedValue([{ id: "agent-1" }] as never);
    const approvalsSpy = vi.spyOn(approvalsApi, "list").mockResolvedValue([{ id: "approval-1" }] as never);
    const joinSpy = vi.spyOn(accessApi, "listJoinRequests").mockRejectedValue(new ApiError("Forbidden", 403, {}));
    const dismissalsSpy = vi.spyOn(inboxDismissalsApi, "list").mockResolvedValue([{ id: "dismiss-1" }] as never);

    await prefetchInboxMineIssues(client, "company-1", "user-1", { includeAuxiliary: true });
    await vi.waitFor(() => {
      expect(client.getQueryData(queryKeys.agents.list("company-1"))).toEqual([{ id: "agent-1" }]);
      expect(client.getQueryData(queryKeys.approvals.list("company-1"))).toEqual([{ id: "approval-1" }]);
      expect(client.getQueryData(queryKeys.access.joinRequests("company-1"))).toEqual([]);
      expect(client.getQueryData(queryKeys.inboxDismissals("company-1"))).toEqual([{ id: "dismiss-1" }]);
    });
    expect(agentsSpy).toHaveBeenCalledWith("company-1");
    expect(approvalsSpy).toHaveBeenCalledTimes(1);
    expect(joinSpy).toHaveBeenCalledTimes(1);
    expect(dismissalsSpy).toHaveBeenCalledWith("company-1");
  });
});

describe("useInboxMinePrefetchHandlers & TaskViewsMenu hover dwell", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountPrefetchHandlers(
    client: QueryClient,
    companyId: string | null,
    options?: { userId?: string | null; target?: "issues" | "inbox" },
  ) {
    let captured: Partial<IssueNavigationPrefetchHandlers> = {};
    function Probe() {
      captured = useInboxMinePrefetchHandlers(companyId, options);
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    flushSync(() => {
      root.render(createElement(QueryClientProvider, { client }, createElement(Probe)));
    });
    return {
      handlers: () => captured,
      unmount: () => {
        flushSync(() => root.unmount());
        host.remove();
      },
    };
  }

  it("does not prefetch /inbox/mine or auxiliary sources for Tasks nav when stored view resolves to All", async () => {
    const client = new QueryClient();
    const mineSpy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "user-1",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);
    const agentsSpy = vi.spyOn(agentsApi, "list").mockResolvedValue([] as never);
    const approvalsSpy = vi.spyOn(approvalsApi, "list").mockResolvedValue([] as never);

    const probe = mountPrefetchHandlers(client, "company-1", { userId: "user-1", target: "issues" });
    try {
      probe.handlers().onMouseEnter?.({} as never);
      probe.handlers().onFocus?.({} as never);
      probe.handlers().onPointerDown?.({ pointerType: "mouse", button: 0 } as never);
      await Promise.resolve();

      expect(mineSpy).not.toHaveBeenCalled();
      expect(agentsSpy).not.toHaveBeenCalled();
      expect(approvalsSpy).not.toHaveBeenCalled();
    } finally {
      probe.unmount();
    }
  });

  it("prefetches /inbox/mine for Tasks nav when stored coordinator view is Mine, and always for Inbox nav", async () => {
    const client = new QueryClient();
    const mineSpy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "user-1",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);
    vi.spyOn(agentsApi, "list").mockResolvedValue([] as never);
    vi.spyOn(approvalsApi, "list").mockResolvedValue([] as never);
    vi.spyOn(accessApi, "listJoinRequests").mockResolvedValue([] as never);
    vi.spyOn(inboxDismissalsApi, "list").mockResolvedValue([] as never);

    client.setQueryData(queryKeys.workspacePreferences.mine("user-1"), {
      userId: "user-1",
      coordinatorWorkspaceEnabled: true,
    });
    window.localStorage.setItem(
      JSON.stringify(["paperclip:coordinator-task-view:v2", "company-1", "user-1"]),
      "mine",
    );
    const tasksProbe = mountPrefetchHandlers(client, "company-1", { userId: "user-1", target: "issues" });
    try {
      tasksProbe.handlers().onMouseEnter?.({} as never);
      await vi.waitFor(() => expect(mineSpy).toHaveBeenCalledTimes(1));
    } finally {
      tasksProbe.unmount();
    }

    // New user in Coordinator workspace (no saved view) defaults to Mine and prefetches /inbox/mine.
    window.localStorage.clear();
    const newUserClient = new QueryClient();
    newUserClient.setQueryData(queryKeys.workspacePreferences.mine("user-2"), {
      userId: "user-2",
      coordinatorWorkspaceEnabled: true,
    });
    const newUserProbe = mountPrefetchHandlers(newUserClient, "company-1", { userId: "user-2", target: "issues" });
    try {
      newUserProbe.handlers().onMouseEnter?.({} as never);
      await vi.waitFor(() => expect(mineSpy).toHaveBeenCalledTimes(2));
    } finally {
      newUserProbe.unmount();
    }

    window.localStorage.clear();
    const client2 = new QueryClient();
    const inboxProbe = mountPrefetchHandlers(client2, "company-1", { userId: "user-1", target: "inbox" });
    try {
      inboxProbe.handlers().onMouseEnter?.({} as never);
      await vi.waitFor(() => expect(mineSpy).toHaveBeenCalledTimes(3));
    } finally {
      inboxProbe.unmount();
    }
  });

  it("requires 120ms hover dwell in TaskViewsMenu before firing onPrefetchView and cancels on leave/clear", () => {
    vi.useFakeTimers();
    const onPrefetchView = vi.fn();
    const prefetcher = createTaskViewHoverPrefetcher((key) => onPrefetchView(key));

    // Brief pointer sweep (< 120ms) across Mine must not fire a prefetch.
    prefetcher.enter("mine");
    vi.advanceTimersByTime(TASK_VIEW_PREFETCH_HOVER_DWELL_MS - 1);
    expect(onPrefetchView).not.toHaveBeenCalled();
    prefetcher.leave();
    vi.advanceTimersByTime(50);
    expect(onPrefetchView).not.toHaveBeenCalled();

    // Sustained hover (>= 120ms) fires once.
    prefetcher.enter("mine");
    vi.advanceTimersByTime(TASK_VIEW_PREFETCH_HOVER_DWELL_MS);
    expect(onPrefetchView).toHaveBeenCalledTimes(1);
    expect(onPrefetchView).toHaveBeenCalledWith("mine");

    // Cleanup on unmount/close cancels an in-flight dwell timer.
    prefetcher.enter("mine");
    vi.advanceTimersByTime(60);
    prefetcher.clear();
    vi.advanceTimersByTime(100);
    expect(onPrefetchView).toHaveBeenCalledTimes(1);
  });
});

describe("useInboxMineIssues deduplication and persisted-cache revalidation", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  function mountInboxMine(
    client: QueryClient,
    props: { companyId: string | null; userId: string | null; enabled: boolean },
  ) {
    let latest: ReturnType<typeof useInboxMineIssues> | undefined;
    function Probe(p: { companyId: string | null; userId: string | null; enabled: boolean }) {
      latest = useInboxMineIssues(p);
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = (nextProps: { companyId: string | null; userId: string | null; enabled: boolean }) => {
      flushSync(() => {
        root.render(createElement(QueryClientProvider, { client }, createElement(Probe, nextProps)));
      });
    };
    render(props);
    return {
      latest: () => latest!,
      rerender: render,
      unmount: () => {
        flushSync(() => root.unmount());
        host.remove();
      },
    };
  }

  it("issues 1x /inbox/mine across in-flight prefetch, mount, remount, and initial healthy WS open", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const snapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-1", title: "Mine task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    let resolveFetch!: (value: typeof snapshot) => void;
    const spy = vi.spyOn(issuesApi, "inboxMine").mockImplementation(
      () => new Promise((resolve) => { resolveFetch = resolve; }) as never,
    );

    const prefetched = prefetchInboxMineIssues(client, "company-1", "user-1");
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(1);

    const firstMount = mountInboxMine(client, { companyId: "company-1", userId: "user-1", enabled: true });
    expect(spy).toHaveBeenCalledTimes(1);

    resolveFetch(snapshot);
    await prefetched;
    await vi.waitFor(() => expect(firstMount.latest().issues).toHaveLength(1));
    expect(spy).toHaveBeenCalledTimes(1);

    firstMount.unmount();
    const secondMount = mountInboxMine(client, { companyId: "company-1", userId: "user-1", enabled: true });
    try {
      await Promise.resolve();
      expect(spy).toHaveBeenCalledTimes(1);

      const mineKey = queryKeys.issues.listMineByMeIndex("company-1", "user-1");
      const query = client.getQueryCache().find({ queryKey: mineKey, exact: true })!;
      expect(
        shouldReconcileOnInitialHealthyOpen("company-1", query, {
          now: Date.now() + 500,
          isRestoredSavedRead: isRestoredSavedRead(client, mineKey),
        }),
      ).toBe(false);

      spy.mockResolvedValueOnce(snapshot as never);
      await client.invalidateQueries({ queryKey: queryKeys.issues.listMineByMe("company-1") });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      secondMount.unmount();
    }

    spy.mockResolvedValueOnce(snapshot as never);
    client.removeQueries({ queryKey: inboxMineContextKey("company-1", "user-1"), exact: true });
    const missingContextMount = mountInboxMine(client, { companyId: "company-1", userId: "user-1", enabled: true });
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(3));
      expect(client.getQueryData(inboxMineContextKey("company-1", "user-1"))).toEqual(snapshot);
    } finally {
      missingContextMount.unmount();
    }

    const mineKey = queryKeys.issues.listMineByMeIndex("company-1", "user-1");
    client.setQueryData(mineKey, snapshot.issues, { updatedAt: Date.now() - INBOX_MINE_STALE_TIME_MS - 1_000 });
    spy.mockResolvedValueOnce(snapshot as never);
    const staleMount = mountInboxMine(client, { companyId: "company-1", userId: "user-1", enabled: true });
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(4));
    } finally {
      staleMount.unmount();
    }
  });

  it("revalidates once when restored from persisted localStorage cache without duplicating", async () => {
    const values = new Map<string, string>();
    const storage = {
      get length() { return values.size; },
      key: (i: number) => [...values.keys()][i] ?? null,
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => { values.set(k, v); },
      removeItem: (k: string) => { values.delete(k); },
    };
    const oldNow = Date.now() - 60_000;
    const savedSnapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-old", title: "Saved task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    const seedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const seedHandle = startPersistedQueryCache(seedClient, {
      storage,
      now: () => oldNow,
      buildId: "build-1",
      eventTarget: null,
      debounceMs: 100_000,
    });
    seedClient.setQueryData(queryKeys.auth.session, { session: { userId: "user-1" }, user: { id: "user-1", name: "Alice", email: "a@example.test", image: null } }, { updatedAt: oldNow });
    seedClient.setQueryData(queryKeys.companies.list("user-1"), { companies: [{ id: "company-1", name: "Co" }], unauthorized: false }, { updatedAt: oldNow });
    seedClient.setQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"), savedSnapshot.issues, { updatedAt: oldNow });
    seedClient.setQueryData(inboxMineContextKey("company-1", "user-1"), savedSnapshot, { updatedAt: oldNow });
    seedHandle.flush();
    seedHandle.dispose();
    seedClient.clear();

    const restoredClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const restoredHandle = startPersistedQueryCache(restoredClient, {
      storage,
      now: () => Date.now(),
      buildId: "build-1",
      eventTarget: null,
      debounceMs: 100_000,
    });
    const freshSnapshot = {
      ...savedSnapshot,
      issues: [{ id: "issue-fresh", title: "Fresh task" }],
    };
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue(freshSnapshot as never);

    const probe = mountInboxMine(restoredClient, { companyId: "company-1", userId: "user-1", enabled: true });
    try {
      await vi.waitFor(() => expect(probe.latest().issues[0]?.id).toBe("issue-fresh"));
      expect(spy).toHaveBeenCalledTimes(1);

      probe.unmount();
      const secondProbe = mountInboxMine(restoredClient, { companyId: "company-1", userId: "user-1", enabled: true });
      try {
        await Promise.resolve();
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        secondProbe.unmount();
      }
    } finally {
      restoredHandle.dispose();
      restoredClient.clear();
    }
  });
});
