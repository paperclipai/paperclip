// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";
import { invalidateVisibleRowDetails } from "../lib/live-invalidation-policy";
import { mergeIssueRowDetails, selectStaleIssueRowDetailIds, useIssueRowDetails } from "./useIssueRowDetails";

const listCompactMock = vi.hoisted(() => vi.fn());
vi.mock("../api/issues", () => ({
  issuesApi: {
    listCompact: listCompactMock,
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const index = {
  id: "task-1", companyId: "company-1", title: "Current title", status: "todo",
  updatedAt: new Date("2026-10-26T10:00:00Z"), isUnreadForMe: true, listProjection: "index",
} as Issue;

function makeIssue(id: string, updatedAtIso: string, extras: Partial<Issue> = {}): Issue {
  return {
    id,
    companyId: "company-1",
    title: `Title ${id}`,
    status: "in_progress",
    updatedAt: new Date(updatedAtIso),
    listProjection: "index",
    ...extras,
  } as Issue;
}

describe("visible task row enrichment", () => {
  it("keeps the index's ordering, read state, and title when diagnostics arrive", () => {
    const details = {
      ...index, title: "Old title", status: "done", isUnreadForMe: false,
      activeRecoveryAction: { id: "recovery-1" },
    } as Issue;
    const merged = mergeIssueRowDetails(index, details);
    expect(merged).toMatchObject({
      title: "Current title", status: "todo", isUnreadForMe: true, listProjection: "index",
      activeRecoveryAction: { id: "recovery-1" },
    });
    expect(merged.updatedAt).toBe(index.updatedAt);
  });

  it("rejects stale diagnostics and a different task or company", () => {
    for (const overrides of [
      { updatedAt: new Date("2026-10-26T09:00:00Z") },
      { id: "task-2" },
      { companyId: "company-2" },
    ]) {
      expect(mergeIssueRowDetails(index, { ...index, ...overrides })).toBe(index);
    }
  });

  it("accepts newer diagnostics without replacing the index's order or content", () => {
    const merged = mergeIssueRowDetails(index, {
      ...index, updatedAt: new Date("2026-10-26T10:00:01Z"), title: "Changed during loading",
      activeRecoveryAction: { id: "new-recovery" },
    } as Issue);
    expect(merged.title).toBe(index.title);
    expect(merged.updatedAt).toBe(index.updatedAt);
    expect(merged.activeRecoveryAction?.id).toBe("new-recovery");
  });

  it("selects only missing or version-advanced rows and suppresses already-attempted watermarks", () => {
    const t1 = Date.parse("2026-10-26T10:00:00Z");
    const t2 = Date.parse("2026-10-26T10:05:00Z");
    const versions = new Map([["a", t1], ["b", t2], ["c", t1]]);
    const saved = new Map<string, Issue>([
      ["a", makeIssue("a", "2026-10-26T10:00:00Z")],
      ["b", makeIssue("b", "2026-10-26T10:00:00Z")],
    ]);
    const attempted = new Map<string, number>([["c", t1]]);
    expect(selectStaleIssueRowDetailIds(["a", "b", "c"], versions, saved, attempted)).toEqual(["b"]);
    // Once b is attempted at t2, no infinite refetch occurs even if server returned t1.
    attempted.set("b", t2);
    expect(selectStaleIssueRowDetailIds(["a", "b", "c"], versions, saved, attempted)).toEqual([]);
  });
});

describe("useIssueRowDetails delta hydration", () => {
  type FakeObserverEntry = { target: Element; isIntersecting: boolean };
  let observerCallback: ((entries: FakeObserverEntry[]) => void) | null = null;
  let observedNodes: Set<Element>;
  let observerInstances: number;
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  class FakeIntersectionObserver {
    constructor(cb: (entries: FakeObserverEntry[]) => void) {
      observerInstances += 1;
      observerCallback = cb;
    }
    observe(node: Element) { observedNodes.add(node); }
    unobserve(node: Element) { observedNodes.delete(node); }
    disconnect() { observedNodes.clear(); }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    listCompactMock.mockReset();
    observedNodes = new Set();
    observerInstances = 0;
    observerCallback = null;
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("hydrates visible rows once, delta-fetches only updated rows, avoids empty bounce on reorder, and refreshes all on explicit invalidation", async () => {
    const recoveryById = new Map<string, string | null>([
      ["task-1", "rec-1"],
      ["task-2", "rec-2"],
      ["task-3", null],
      ["task-4", null],
    ]);
    const initialIssues = [
      makeIssue("task-1", "2026-10-26T10:00:00Z"),
      makeIssue("task-2", "2026-10-26T10:00:00Z"),
      makeIssue("task-3", "2026-10-26T10:00:00Z"),
    ];
    let latestIssues = initialIssues;
    listCompactMock.mockImplementation(async (_companyId: string, filters: { ids: string[] }) =>
      filters.ids.map((id) => {
        const base = latestIssues.find((issue) => issue.id === id) ?? makeIssue(id, "2026-10-26T10:00:00Z");
        const rec = recoveryById.get(id);
        return {
          ...base,
          listProjection: "rows",
          activeRecoveryAction: rec ? { id: rec } : null,
        };
      }),
    );

    let lastEnrich!: (issue: Issue) => Issue;
    function Harness({ issues, rowIdentity }: { issues: Issue[]; rowIdentity: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const { enrichIssueRow } = useIssueRowDetails("company-1", ref, rowIdentity, true, issues);
      lastEnrich = enrichIssueRow;
      return createElement(
        "div",
        { ref },
        issues.map((issue) => createElement("div", { key: issue.id, "data-issue-row-details": issue.id })),
      );
    }

    const renderList = async (issues: Issue[], rowIdentity: string) => {
      latestIssues = issues;
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Harness, { issues, rowIdentity })));
      });
    };

    await renderList(initialIssues, "task-1,task-2,task-3");
    expect(observerInstances).toBe(1);
    expect(listCompactMock).not.toHaveBeenCalled();

    // IntersectionObserver reports all 3 rows visible -> 1 initial batch hydration.
    await act(async () => {
      observerCallback?.([...observedNodes].map((target) => ({ target, isIntersecting: true })));
      await vi.advanceTimersByTimeAsync(20);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(listCompactMock).toHaveBeenCalledTimes(1);
    expect(listCompactMock.mock.calls[0]![1].ids).toEqual(["task-1", "task-2", "task-3"]);
    expect(lastEnrich(initialIssues[0]!).activeRecoveryAction).toEqual({ id: "rec-1" });

    // Reordering rows changes rowIdentity without tearing down IntersectionObserver or refetching.
    await renderList([initialIssues[1]!, initialIssues[0]!, initialIssues[2]!], "task-2,task-1,task-3");
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(observerInstances).toBe(1);
    expect(listCompactMock).toHaveBeenCalledTimes(1);

    // Only task-2 bumps updatedAt -> delta-fetches ONLY ["task-2"], keeping task-1 enriched.
    recoveryById.set("task-2", "rec-2-updated");
    const updatedList = [
      initialIssues[0]!,
      makeIssue("task-2", "2026-10-26T10:01:00Z"),
      initialIssues[2]!,
    ];
    await renderList(updatedList, "task-1,task-2,task-3");
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(listCompactMock).toHaveBeenCalledTimes(2);
    expect(listCompactMock.mock.calls[1]![1].ids).toEqual(["task-2"]);
    expect(lastEnrich(updatedList[0]!).activeRecoveryAction).toEqual({ id: "rec-1" });
    expect(lastEnrich(updatedList[1]!).activeRecoveryAction).toEqual({ id: "rec-2-updated" });

    // A 4th row scrolls into view -> fetches ONLY ["task-4"].
    const fourIssues = [...updatedList, makeIssue("task-4", "2026-10-26T10:00:00Z")];
    await renderList(fourIssues, "task-1,task-2,task-3,task-4");
    const fourthNode = [...observedNodes].find((node) => (node as HTMLElement).dataset.issueRowDetails === "task-4")!;
    await act(async () => {
      observerCallback?.([{ target: fourthNode, isIntersecting: true }]);
      await vi.advanceTimersByTimeAsync(80);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(listCompactMock).toHaveBeenCalledTimes(3);
    expect(listCompactMock.mock.calls[2]![1].ids).toEqual(["task-4"]);

    // Explicit invalidation (e.g. diagnostic/recovery event or reconnect) refreshes ALL visible rows
    // even when updatedAt did not change.
    recoveryById.set("task-1", null);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: [...queryKeys.issues.list("company-1"), "visible-row-details"] });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(listCompactMock).toHaveBeenCalledTimes(4);
    expect(listCompactMock.mock.calls[3]![1].ids).toEqual(["task-1", "task-2", "task-3", "task-4"]);
    expect(lastEnrich(fourIssues[0]!).activeRecoveryAction).toBeNull();
  });

  it("coalesces multi-frame filter churn into a single fetch without aborting intermediate requests", async () => {
    const allIssues = [
      makeIssue("task-1", "2026-10-26T10:00:00Z"),
      makeIssue("task-2", "2026-10-26T10:00:00Z"),
      makeIssue("task-3", "2026-10-26T10:00:00Z"),
      makeIssue("task-4", "2026-10-26T10:00:00Z"),
      makeIssue("task-5", "2026-10-26T10:00:00Z"),
    ];
    const signals: AbortSignal[] = [];
    listCompactMock.mockImplementation(async (_companyId: string, filters: { ids: string[] }, options?: { signal?: AbortSignal }) => {
      if (options?.signal) signals.push(options.signal);
      return filters.ids.map((id) => ({
        ...(allIssues.find((issue) => issue.id === id) ?? makeIssue(id, "2026-10-26T10:00:00Z")),
        listProjection: "rows",
        activeRecoveryAction: { id: `rec-${id}` },
      }));
    });

    function Harness({ issues, rowIdentity }: { issues: Issue[]; rowIdentity: string }) {
      const ref = useRef<HTMLDivElement>(null);
      useIssueRowDetails("company-1", ref, rowIdentity, true, issues);
      return createElement(
        "div",
        { ref },
        issues.map((issue) => createElement("div", { key: issue.id, "data-issue-row-details": issue.id })),
      );
    }

    const renderList = async (issues: Issue[], rowIdentity: string) => {
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Harness, { issues, rowIdentity })));
      });
    };

    // Initial mount: hydrate task-1, task-2, task-3 on first frame.
    await renderList(allIssues.slice(0, 3), "task-1,task-2,task-3");
    await act(async () => {
      observerCallback?.([...observedNodes].map((target) => ({ target, isIntersecting: true })));
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(listCompactMock).toHaveBeenCalledTimes(1);

    // Filter toggle mutates DOM across 3 frames:
    // Frame 1 (0ms): task-2 & task-3 removed, task-4 & task-5 added.
    await renderList([allIssues[0]!, allIssues[3]!, allIssues[4]!], "task-1,task-4,task-5");
    await act(async () => { await vi.advanceTimersByTimeAsync(16); });

    // Frame 2 (16ms): IntersectionObserver reports task-4 intersecting.
    const node4 = [...observedNodes].find((node) => (node as HTMLElement).dataset.issueRowDetails === "task-4")!;
    await act(async () => {
      observerCallback?.([{ target: node4, isIntersecting: true }]);
      await vi.advanceTimersByTimeAsync(16);
    });

    // Frame 3 (32ms): IntersectionObserver reports task-5 intersecting.
    const node5 = [...observedNodes].find((node) => (node as HTMLElement).dataset.issueRowDetails === "task-5")!;
    await act(async () => {
      observerCallback?.([{ target: node5, isIntersecting: true }]);
    });

    // Still coalescing — no intermediate fetch fired yet.
    expect(listCompactMock).toHaveBeenCalledTimes(1);

    // After settle debounce -> 1 single coalesced fetch for ["task-4", "task-5"], 0 aborts.
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(listCompactMock).toHaveBeenCalledTimes(2);
    expect(listCompactMock.mock.calls[1]![1].ids).toEqual(["task-4", "task-5"]);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
  });

  it("fires zero network requests and avoids query churn when filtering down to already-cached rows", async () => {
    const initialIssues = [
      makeIssue("task-1", "2026-10-26T10:00:00Z"),
      makeIssue("task-2", "2026-10-26T10:00:00Z"),
      makeIssue("task-3", "2026-10-26T10:00:00Z"),
    ];
    listCompactMock.mockImplementation(async (_companyId: string, filters: { ids: string[] }) =>
      filters.ids.map((id) => ({
        ...(initialIssues.find((issue) => issue.id === id) ?? makeIssue(id, "2026-10-26T10:00:00Z")),
        listProjection: "rows",
        activeRecoveryAction: { id: `rec-${id}` },
      })),
    );

    let lastEnrich!: (issue: Issue) => Issue;
    function Harness({ issues, rowIdentity }: { issues: Issue[]; rowIdentity: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const { enrichIssueRow } = useIssueRowDetails("company-1", ref, rowIdentity, true, issues);
      lastEnrich = enrichIssueRow;
      return createElement(
        "div",
        { ref },
        issues.map((issue) => createElement("div", { key: issue.id, "data-issue-row-details": issue.id })),
      );
    }

    const renderList = async (issues: Issue[], rowIdentity: string) => {
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Harness, { issues, rowIdentity })));
      });
    };

    await renderList(initialIssues, "task-1,task-2,task-3");
    await act(async () => {
      observerCallback?.([...observedNodes].map((target) => ({ target, isIntersecting: true })));
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(listCompactMock).toHaveBeenCalledTimes(1);
    const cacheCountAfterHydrate = queryClient.getQueryCache().findAll({
      queryKey: [...queryKeys.issues.list("company-1"), "visible-row-details"],
    }).length;

    // Filter down to subset ["task-1"] -> 0 network requests, no new visible-row-details cache entries.
    await renderList([initialIssues[0]!], "task-1");
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(listCompactMock).toHaveBeenCalledTimes(1);
    expect(lastEnrich(initialIssues[0]!).activeRecoveryAction).toEqual({ id: "rec-task-1" });
    expect(queryClient.getQueryCache().findAll({
      queryKey: [...queryKeys.issues.list("company-1"), "visible-row-details"],
    }).length).toBe(cacheCountAfterHydrate);

    // Filter to another already-cached subset ["task-1", "task-2"] -> still 0 network requests.
    await renderList([initialIssues[0]!, initialIssues[1]!], "task-1,task-2");
    const node2 = [...observedNodes].find((node) => (node as HTMLElement).dataset.issueRowDetails === "task-2")!;
    await act(async () => {
      observerCallback?.([{ target: node2, isIntersecting: true }]);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(listCompactMock).toHaveBeenCalledTimes(1);
    expect(lastEnrich(initialIssues[1]!).activeRecoveryAction).toEqual({ id: "rec-task-2" });
  });

  it("refreshes targeted visible rows on invalidateVisibleRowDetails even after old fetch batches expire past gcTime", async () => {
    const recoveryById = new Map<string, string | null>([
      ["task-1", "rec-1"],
      ["task-2", "rec-2"],
    ]);
    const initialIssues = [
      makeIssue("task-1", "2026-10-26T10:00:00Z"),
      makeIssue("task-2", "2026-10-26T10:00:00Z"),
    ];
    listCompactMock.mockImplementation(async (_companyId: string, filters: { ids: string[] }) =>
      filters.ids.map((id) => ({
        ...(initialIssues.find((issue) => issue.id === id) ?? makeIssue(id, "2026-10-26T10:00:00Z")),
        listProjection: "rows",
        activeRecoveryAction: recoveryById.get(id) ? { id: recoveryById.get(id)! } : null,
      })),
    );

    let lastEnrich!: (issue: Issue) => Issue;
    function Harness({ issues }: { issues: Issue[] }) {
      const ref = useRef<HTMLDivElement>(null);
      const { enrichIssueRow } = useIssueRowDetails("company-1", ref, "task-1,task-2", true, issues);
      lastEnrich = enrichIssueRow;
      return createElement(
        "div",
        { ref },
        issues.map((issue) => createElement("div", { key: issue.id, "data-issue-row-details": issue.id })),
      );
    }

    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Harness, { issues: initialIssues })));
    });
    await act(async () => {
      observerCallback?.([...observedNodes].map((target) => ({ target, isIntersecting: true })));
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(listCompactMock).toHaveBeenCalledTimes(1);
    expect(lastEnrich(initialIssues[1]!).activeRecoveryAction).toEqual({ id: "rec-2" });

    // Advance past TanStack Query's default 5-minute gcTime so the completed batch query is garbage-collected.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * 60_000);
    });
    expect(
      queryClient.getQueryCache().find({
        queryKey: [...queryKeys.issues.list("company-1"), "visible-row-details", ["task-1", "task-2"]],
        exact: true,
      }),
    ).toBeUndefined();

    // Targeted recovery event (without updatedAt bump) still reaches task-2 and refreshes only task-2.
    recoveryById.set("task-2", null);
    await act(async () => {
      invalidateVisibleRowDetails(queryClient, "company-1", "task-2");
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(listCompactMock).toHaveBeenCalledTimes(2);
    expect(listCompactMock.mock.calls[1]![1].ids).toEqual(["task-2"]);
    expect(lastEnrich(initialIssues[1]!).activeRecoveryAction).toBeNull();
    expect(lastEnrich(initialIssues[0]!).activeRecoveryAction).toEqual({ id: "rec-1" });
  });
});
