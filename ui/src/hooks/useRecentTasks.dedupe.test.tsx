// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { recordRecentTask, removeRecentTask, resetRecentTasksForTests } from "@/lib/recent-tasks";
import { useRecentTasks } from "./useRecentTasks";

const { summaries, recentTasksApiMock } = vi.hoisted(() => {
  const rows = new Map<string, Map<string, number>>();
  let clock = 1_000;
  const scope = (key: string) => {
    let value = rows.get(key);
    if (!value) rows.set(key, value = new Map());
    return value;
  };
  return {
    summaries: vi.fn(),
    recentTasksApiMock: {
      reset() { rows.clear(); clock = 1_000; },
      api: {
        list: vi.fn(async (companyId: string) => ({
          entries: [...scope(companyId).entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([issueId, at]) => ({ issueId, recordedAt: new Date(at).toISOString() })),
        })),
        record: vi.fn(async (companyId: string, data: { issueId: string }) => {
          scope(companyId).set(data.issueId, ++clock);
          return { entry: { issueId: data.issueId, recordedAt: new Date(clock).toISOString() } };
        }),
        importEntries: vi.fn(async () => ({ entries: [] })),
        remove: vi.fn(async (companyId: string, issueId: string) => { scope(companyId).delete(issueId); }),
      },
    },
  };
});

vi.mock("@/api/issues", () => ({ issuesApi: { get: vi.fn(), summaries } }));
vi.mock("@/api/recentTasks", () => ({ recentTasksApi: recentTasksApiMock.api }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const makeTask = (id: string, title: string, updatedAt = 10, extra: Record<string, unknown> = {}) => ({
  id, companyId: "company-1", identifier: `TASK-${id}`, title,
  status: "todo" as const, updatedAt: new Date(updatedAt), hiddenAt: null, projectId: null,
  isParticipantForMe: true, isRecentEligibleForMe: true, isUnreadForMe: false, ...extra,
});

describe("useRecentTasks summary dedupe and delta reuse", () => {
  let container: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  function Harness({ companyId = "company-1", userId = "user-1", pinnedTaskIds }: {
    companyId?: string;
    userId?: string;
    pinnedTaskIds?: readonly string[];
  }) {
    const { entries, pinnedTasks } = useRecentTasks({ companyId, userId, pinnedTaskIds });
    return (
      <div
        data-pins={pinnedTasks.map((i) => i.title).join(",")}
        data-unread={entries.map((e) => `${e.id}:${e.isUnreadForMe ? "1" : "0"}`).join(",")}
      >
        {entries.map((e) => e.title).join(",")}
      </div>
    );
  }

  async function flush() {
    for (let r = 0; r < 3; r += 1) {
      await act(async () => {
        for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  beforeEach(() => {
    localStorage.clear();
    resetRecentTasksForTests();
    recentTasksApiMock.reset();
    summaries.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cache.clear();
    container.remove();
    vi.restoreAllMocks();
  });

  it("does not refetch summaries on window focus even after aged staleTime", async () => {
    const t1 = makeTask("issue-1", "Task 1");
    recordRecentTask(t1, "user-1", 10);
    summaries.mockResolvedValue([t1]);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
  });

  it("fetches only the delta ID when 1 new task joins 3 warm tasks", async () => {
    const tasks = [makeTask("issue-1", "Task 1"), makeTask("issue-2", "Task 2"), makeTask("issue-3", "Task 3"), makeTask("issue-4", "Task 4")];
    const byId = new Map(tasks.map((item) => [item.id, item]));
    summaries.mockImplementation(async (_companyId: string, ids: string[]) => ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])));
    tasks.slice(0, 3).forEach((item, idx) => recordRecentTask(item, "user-1", (idx + 1) * 10));

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]?.[1]).toEqual(["issue-1", "issue-2", "issue-3"]);

    await act(async () => { recordRecentTask(tasks[3]!, "user-1", 40); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-4"]);
    expect(container.textContent).toBe("Task 4,Task 3,Task 2,Task 1");
  });

  it("makes 0 network fetches when queryIds shrinks or permutes within warm IDs", async () => {
    const tasks = [makeTask("issue-1", "Task 1"), makeTask("issue-2", "Task 2"), makeTask("issue-3", "Task 3")];
    const byId = new Map(tasks.map((item) => [item.id, item]));
    summaries.mockImplementation(async (_companyId: string, ids: string[]) => ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])));
    tasks.forEach((item, idx) => recordRecentTask(item, "user-1", (idx + 1) * 10));

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness pinnedTaskIds={["issue-1", "issue-2"]} /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness pinnedTaskIds={["issue-2", "issue-1"]} /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    await act(async () => { removeRecentTask("company-1", "issue-3", "user-1"); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("Task 2,Task 1");
  });

  it("performs a full refetch after invalidateQueries", async () => {
    const initial = [makeTask("issue-1", "Task 1"), makeTask("issue-2", "Task 2")];
    const updated = [makeTask("issue-1", "Task 1 Updated", 20), makeTask("issue-2", "Task 2 Updated", 20)];
    initial.forEach((item, idx) => recordRecentTask(item, "user-1", (idx + 1) * 10));
    summaries.mockResolvedValueOnce(initial).mockResolvedValueOnce(updated);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    await act(async () => { await cache.invalidateQueries({ queryKey: queryKeys.issues.summaries("company-1") }); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-1", "issue-2"]);
    expect(container.textContent).toBe("Task 2 Updated,Task 1 Updated");
  });

  it("never reuses warm summaries across different userId scopes", async () => {
    const user1Tasks = [makeTask("issue-1", "User 1 Task 1"), makeTask("issue-2", "User 1 Task 2")];
    const user2Tasks = [makeTask("issue-1", "User 2 Task 1"), makeTask("issue-2", "User 2 Task 2")];
    user1Tasks.forEach((item, idx) => recordRecentTask(item, "user-1", (idx + 1) * 10));
    user2Tasks.forEach((item, idx) => recordRecentTask(item, "user-2", (idx + 1) * 10));
    summaries.mockResolvedValueOnce(user1Tasks).mockResolvedValueOnce(user2Tasks);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness userId="user-1" /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("User 1 Task 2,User 1 Task 1");

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness userId="user-2" /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-1", "issue-2"]);
    expect(container.textContent).toBe("User 2 Task 2,User 2 Task 1");
  });

  it("never reuses non-navigation summaries cached under queryKeys.issues.summaries", async () => {
    const nonNavRow = {
      id: "issue-1", companyId: "company-1", identifier: "TASK-issue-1", title: "Non-nav",
      status: "todo" as const, updatedAt: new Date(10), hiddenAt: null, projectId: null,
    };
    cache.setQueryData(["issues", "company-1", "summaries", "user-1", ["issue-1", "issue-other"]], [nonNavRow]);
    const navRow = makeTask("issue-1", "Nav Task", 20, { isRecentEligibleForMe: true, isUnreadForMe: true });
    recordRecentTask(navRow, "user-1", 10);
    summaries.mockResolvedValue([navRow]);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]?.[1]).toEqual(["issue-1"]);
    expect(container.textContent).toBe("Nav Task");
    expect(container.querySelector("[data-unread]")?.getAttribute("data-unread")).toBe("issue-1:1");
  });

  it("bypasses pre-recovery navigation rows on active-only invalidation after batch transitions", async () => {
    const a = makeTask("issue-a", "Task A", 10);
    const b = makeTask("issue-b", "Task B", 10);
    const c = makeTask("issue-c", "Task C", 10);
    const refreshed = [
      makeTask("issue-a", "Task A Fresh", 50),
      makeTask("issue-b", "Task B Fresh", 50),
      makeTask("issue-c", "Task C Fresh", 50),
    ];
    recordRecentTask(a, "user-1", 10);
    recordRecentTask(b, "user-1", 20);
    summaries
      .mockResolvedValueOnce([a, b])
      .mockResolvedValueOnce([c])
      .mockResolvedValueOnce(refreshed);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    await act(async () => { recordRecentTask(c, "user-1", 30); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-c"]);

    await act(async () => { await cache.invalidateQueries({ type: "active" }); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(3);
    expect(summaries.mock.calls[2]?.[1]).toEqual(["issue-a", "issue-b", "issue-c"]);
    expect(container.textContent).toBe("Task C Fresh,Task B Fresh,Task A Fresh");
  });

  it("preserves original per-row fetch timestamps without renewing aged rows on copy", async () => {
    let now = 100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const a = makeTask("issue-a", "Task A", 10);
    const b = makeTask("issue-b", "Task B", 20);
    const c = makeTask("issue-c", "Task C", 30);
    const aFresh = makeTask("issue-a", "Task A Renewed", 40);
    const byId = new Map([[a.id, a], [b.id, b], [c.id, c]]);
    summaries.mockImplementation(async (_companyId: string, ids: string[]) =>
      ids.flatMap((id) => {
        if (id === "issue-a" && now >= 135_000) return [aFresh];
        return byId.has(id) ? [byId.get(id)!] : [];
      }),
    );

    recordRecentTask(a, "user-1", 10);
    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]?.[1]).toEqual(["issue-a"]);

    now = 120_000;
    await act(async () => { recordRecentTask(b, "user-1", 20); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-b"]);

    now = 135_000;
    await act(async () => { recordRecentTask(c, "user-1", 30); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(3);
    expect(summaries.mock.calls[2]?.[1]).toEqual(["issue-a", "issue-c"]);
    expect(container.textContent).toBe("Task C,Task B,Task A Renewed");
  });

  it("keeps cache lookup work O(k) independent of overlapping cached summary batches", async () => {
    for (let batch = 0; batch < 80; batch += 1) {
      const batchRows = Array.from({ length: 20 }, (_, i) =>
        makeTask(`hist-${batch}-${i}`, `Hist ${batch}-${i}`),
      );
      cache.setQueryData(
        queryKeys.issues.summaryBatch("company-1", "user-1", batchRows.map((r) => r.id)),
        batchRows,
      );
    }
    const t1 = makeTask("issue-1", "Task 1");
    const t2 = makeTask("issue-2", "Task 2");
    const t3 = makeTask("issue-3", "Task 3");
    const byId = new Map([[t1.id, t1], [t2.id, t2], [t3.id, t3]]);
    summaries.mockImplementation(async (_companyId: string, ids: string[]) =>
      ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
    );
    recordRecentTask(t1, "user-1", 10);
    recordRecentTask(t2, "user-1", 20);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();

    const getQueryStateSpy = vi.spyOn(cache, "getQueryState");
    const findAllSpy = vi.spyOn(cache.getQueryCache(), "findAll");
    await act(async () => { recordRecentTask(t3, "user-1", 30); });
    await flush();

    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-3"]);
    expect(findAllSpy).not.toHaveBeenCalled();
    expect(getQueryStateSpy.mock.calls.length).toBeLessThanOrEqual(3 + 5);
  });

  it("purges warm navigation summaries and removes revoked tasks on resetQueries", async () => {
    const kept = makeTask("issue-1", "Kept Task");
    const revoked = makeTask("issue-2", "Revoked Task");
    recordRecentTask(kept, "user-1", 10);
    recordRecentTask(revoked, "user-1", 20);
    summaries.mockResolvedValueOnce([kept, revoked]).mockResolvedValueOnce([kept]);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("Revoked Task,Kept Task");

    await act(async () => {
      await cache.resetQueries({ queryKey: queryKeys.issues.summaries("company-1") });
    });
    await flush();

    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-1", "issue-2"]);
    expect(container.textContent).toBe("Kept Task");
  });

  it("purges warm navigation summaries on removeQueries", async () => {
    const t1 = makeTask("issue-1", "Task 1");
    const t2 = makeTask("issue-2", "Task 2");
    const t3 = makeTask("issue-3", "Task 3");
    recordRecentTask(t1, "user-1", 10);
    recordRecentTask(t2, "user-1", 20);
    summaries.mockResolvedValueOnce([t1, t2]).mockResolvedValueOnce([t1, t2, t3]);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    await act(async () => {
      cache.removeQueries({ queryKey: queryKeys.issues.summaries("company-1") });
      recordRecentTask(t3, "user-1", 30);
    });
    await flush();

    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-1", "issue-2", "issue-3"]);
    expect(container.textContent).toBe("Task 3,Task 2,Task 1");
  });

  it("ignores garbage collection removal of stale inactive summary batches", async () => {
    let now = 100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const a = makeTask("issue-a", "Task A", 10);
    const b = makeTask("issue-b", "Task B", 20);
    const c = makeTask("issue-c", "Task C", 30);
    const d = makeTask("issue-d", "Task D", 40);
    const byId = new Map([[a.id, a], [b.id, b], [c.id, c], [d.id, d]]);
    summaries.mockImplementation(async (_companyId: string, ids: string[]) =>
      ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
    );

    recordRecentTask(a, "user-1", 10);
    recordRecentTask(b, "user-1", 20);
    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]?.[1]).toEqual(["issue-a", "issue-b"]);

    now = 140_000;
    await act(async () => { recordRecentTask(c, "user-1", 30); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-a", "issue-b", "issue-c"]);

    now = 145_000;
    cache.removeQueries({
      queryKey: queryKeys.issues.summaryBatch("company-1", "user-1", ["issue-a", "issue-b"]),
      exact: true,
    });

    now = 146_000;
    await act(async () => { recordRecentTask(d, "user-1", 40); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(3);
    expect(summaries.mock.calls[2]?.[1]).toEqual(["issue-d"]);
    expect(container.textContent).toBe("Task D,Task C,Task B,Task A");
  });

  it("refetches full batch when invalidation arrives mid-flight during a delta fetch", async () => {
    const aInitial = makeTask("issue-a", "Task A", 10, { isUnreadForMe: false });
    const aUpdated = makeTask("issue-a", "Task A", 50, { isUnreadForMe: true });
    const b = makeTask("issue-b", "Task B", 20, { isUnreadForMe: false });
    let resolveDelta!: (rows: typeof b[]) => void;
    summaries
      .mockResolvedValueOnce([aInitial])
      .mockReturnValueOnce(new Promise((resolve) => { resolveDelta = resolve; }))
      .mockResolvedValueOnce([aUpdated, b]);

    recordRecentTask(aInitial, "user-1", 10);
    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-unread]")?.getAttribute("data-unread")).toBe("issue-a:0");

    await act(async () => { recordRecentTask(b, "user-1", 20); });
    await flush();
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-b"]);

    const invalidatePromise = cache.invalidateQueries({ queryKey: queryKeys.issues.summaries("company-1") });
    await act(async () => {
      resolveDelta([b]);
      await invalidatePromise;
    });
    await flush();

    expect(summaries).toHaveBeenCalledTimes(3);
    expect(summaries.mock.calls[2]?.[1]).toEqual(["issue-a", "issue-b"]);
    expect(container.querySelector("[data-unread]")?.getAttribute("data-unread")).toBe("issue-b:0,issue-a:1");
  });

  it("keeps warm navigation summaries intact across unrelated company issue broadcasts", async () => {
    const a = makeTask("issue-a", "Task A", 10);
    const b = makeTask("issue-b", "Task B", 20);
    const c = makeTask("issue-c", "Task C", 30);
    const byId = new Map([[a.id, a], [b.id, b], [c.id, c]]);
    summaries.mockImplementation(async (_companyId: string, ids: string[]) =>
      ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
    );
    cache.setQueryData(["issues", "company-1", "list"], []);
    recordRecentTask(a, "user-1", 10);
    recordRecentTask(b, "user-1", 20);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    await act(async () => {
      await cache.invalidateQueries({
        queryKey: ["issues", "company-1"],
        predicate: (query) => query.queryKey[2] !== "summaries",
      });
      recordRecentTask(c, "user-1", 30);
    });
    await flush();

    expect(summaries).toHaveBeenCalledTimes(2);
    expect(summaries.mock.calls[1]?.[1]).toEqual(["issue-c"]);
    expect(container.textContent).toBe("Task C,Task B,Task A");
  });
});
