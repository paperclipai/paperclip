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

const makeTask = (id: string, title: string, updatedAt = 10) => ({
  id, companyId: "company-1", identifier: `TASK-${id}`, title,
  status: "todo" as const, updatedAt: new Date(updatedAt), hiddenAt: null, projectId: null, isParticipantForMe: true,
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
    return <div data-pins={pinnedTasks.map((i) => i.title).join(",")}>{entries.map((e) => e.title).join(",")}</div>;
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

  it("does not refetch summaries on window focus even after staleTime", async () => {
    const t1 = makeTask("issue-1", "Task 1");
    recordRecentTask(t1, "user-1", 10);
    summaries.mockResolvedValue([t1]);

    await act(async () => root.render(<QueryClientProvider client={cache}><Harness /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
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
});
