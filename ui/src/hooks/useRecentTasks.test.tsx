// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ISSUE_SUMMARIES_MAX_IDS } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";
import {
  getRecentTasksStorageKey,
  readRecentTasks,
  recordRecentTask,
  recordStartedRoutineRunTask,
  removeRecentTask,
  resetRecentTasksForTests,
} from "@/lib/recent-tasks";
import { applyOptimisticIssueUpdate, rollbackOptimisticIssueUpdate } from "./useUpdateIssueMutation";
import { RECENT_TASK_SUMMARY_CONCURRENCY, useRecentTasks } from "./useRecentTasks";

const { getIssue, summaries, server } = vi.hoisted(() => {
  /** A fake of the server-side Recents store, keyed by company. */
  const rows = new Map<string, Map<string, number>>();
  let clock = 1_000;
  const scope = (companyId: string) => {
    let value = rows.get(companyId);
    if (!value) rows.set(companyId, value = new Map());
    return value;
  };
  const list = (companyId: string) => ({
    entries: [...scope(companyId).entries()].sort((a, b) => b[1] - a[1])
      .map(([issueId, at]) => ({ issueId, recordedAt: new Date(at).toISOString() })),
  });
  return {
    getIssue: vi.fn(),
    summaries: vi.fn(),
    server: {
      rows,
      reset() { rows.clear(); clock = 1_000; },
      /** Simulates another client of the same person recording a task. */
      touch(companyId: string, issueId: string) { scope(companyId).set(issueId, ++clock); },
      api: {
        list: vi.fn(async (companyId: string) => list(companyId)),
        record: vi.fn(async (companyId: string, data: { issueId: string; touch?: boolean }) => {
          const current = scope(companyId);
          if (data.touch === false) {
            if (current.has(data.issueId)) return { entry: null };
            current.set(data.issueId, Math.min(...current.values(), clock) - 1);
          } else current.set(data.issueId, ++clock);
          return { entry: { issueId: data.issueId, recordedAt: new Date(current.get(data.issueId)!).toISOString() } };
        }),
        importEntries: vi.fn(async (companyId: string, data: { entries: Array<{ issueId: string; recordedAt: string }> }) => {
          const current = scope(companyId);
          for (const entry of data.entries) {
            current.set(entry.issueId, Math.max(current.get(entry.issueId) ?? 0, new Date(entry.recordedAt).getTime()));
          }
          return list(companyId);
        }),
        remove: vi.fn(async (companyId: string, issueId: string) => { scope(companyId).delete(issueId); }),
      },
    },
  };
});
vi.mock("@/api/issues", () => ({ issuesApi: { get: getIssue, summaries } }));
vi.mock("@/api/recentTasks", () => ({ recentTasksApi: server.api }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const task = (updatedAt: number, title: string, status: "todo" | "done" = "todo") => ({
  id: "issue-1", companyId: "company-1", identifier: "TASK-1", title, status,
  updatedAt: new Date(updatedAt), hiddenAt: null, projectId: null, isParticipantForMe: true,
});
const storageKey = getRecentTasksStorageKey("company-1", "user-1");
const ids = () => readRecentTasks(storageKey, "company-1").map(entry => entry.id);

describe("recent task synchronization", () => {
  let container: HTMLDivElement;
  let root: Root;
  let clients: QueryClient[];
  let renders: number;

  function RecentTasks({
    name,
    companyId = "company-1",
    userId = "user-1",
    pinnedTaskIds,
    maxHydratedIds,
  }: {
    name: string;
    companyId?: string;
    userId?: string;
    pinnedTaskIds?: string[];
    maxHydratedIds?: number;
  }) {
    const { entries, pinnedTasks } = useRecentTasks({ companyId, userId, pinnedTaskIds, maxHydratedIds });
    renders += 1;
    // Fail promptly if a regression restores the cross-cache render loop.
    if (renders > 100) throw new Error("Recent Tasks did not settle");
    return (
      <div
        data-tab={name}
        data-pin-status={pinnedTasks.map(task => task.status).join(",")}
        data-display={entries[0]?.displayStatus}
        data-attention={entries[0]?.blockerAttention?.state}
        data-pins={pinnedTasks.map(task => task.title).join(",")}
      >
        {entries.map((entry) => `${entry.title}:${entry.status}`).join(",")}
      </div>
    );
  }

  function client(snapshot?: ReturnType<typeof task>) {
    const value = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    if (snapshot) {
      value.setQueryData(queryKeys.issues.detail(snapshot.id), snapshot);
      value.setQueryData(queryKeys.issues.summaryBatch("company-1", "user-1", [snapshot.id]), [snapshot]);
    }
    clients.push(value);
    return value;
  }

  async function flush() {
    // The server list, the mirror update, and the summary batch each commit a render.
    for (let round = 0; round < 3; round += 1) {
      await act(async () => {
        for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  beforeEach(() => {
    localStorage.clear();
    resetRecentTasksForTests();
    server.reset();
    getIssue.mockReset();
    summaries.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    clients = [];
    renders = 0;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    clients.forEach((value) => value.clear());
    container.remove();
    vi.restoreAllMocks();
  });

  it("restores readable task pins independently of participation and drops tasks omitted by authorization", async () => {
    const recent = task(10, "Recent task");
    const pinned = { ...task(20, "Pinned task"), id: "pinned", isParticipantForMe: false };
    const otherCompany = { ...task(20, "Other company"), id: "foreign", companyId: "company-2" };
    recordRecentTask(recent, "user-1");
    const pins = [pinned.id, otherCompany.id, "missing"];
    const cache = client();
    summaries.mockResolvedValue([recent, pinned, otherCompany]);
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="pinned" pinnedTaskIds={pins} /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]?.[1]).toEqual(["foreign", "issue-1", "missing", "pinned"]);
    expect(container.textContent).toBe("Recent task:todo");
    const visiblePins = () => container.querySelector("[data-pins]")?.getAttribute("data-pins");
    expect(visiblePins()).toBe("Pinned task");
    expect(readRecentTasks(storageKey, "company-1").map(entry => entry.id)).toEqual([recent.id]);

    summaries.mockResolvedValue([recent]);
    await act(async () => { await cache.invalidateQueries({ queryKey: queryKeys.issues.summaries("company-1") }); });
    await flush();
    expect(visiblePins()).toBe("");

    const revisited = { ...pinned, isParticipantForMe: true };
    summaries.mockResolvedValue([recent, revisited]);
    await act(async () => recordRecentTask(revisited, "user-1", 30));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(3);
    expect(visiblePins()).toBe("Pinned task");
    expect(container.textContent).toBe("Pinned task:todo,Recent task:todo");
  });

  it("settles independent stale and fresh query caches and displays the newer snapshot in both", async () => {
    const older = task(10, "Old title");
    const newer = task(20, "New title", "done");
    recordRecentTask(older, "user-1");
    const staleClient = client(older);
    const freshClient = client(newer);
    await act(async () => root.render(<>
      <QueryClientProvider client={staleClient}><RecentTasks name="stale" /></QueryClientProvider>
      <QueryClientProvider client={freshClient}><RecentTasks name="fresh" /></QueryClientProvider>
    </>));
    await flush();
    expect(container.querySelector('[data-tab="stale"]')?.textContent).toBe("New title:done");
    expect(container.querySelector('[data-tab="fresh"]')?.textContent).toBe("New title:done");
    expect(getIssue).not.toHaveBeenCalled();
    const settledRenders = renders;
    await flush();
    expect(renders).toBe(settledRenders);

    // A real query update still propagates after the two caches settle.
    await act(async () => {
      freshClient.setQueryData(queryKeys.issues.detail(newer.id), task(30, "Renamed", "done"));
    });
    await flush();
    expect(container.querySelector('[data-tab="stale"]')?.textContent).toBe("Renamed:done");
    expect(readRecentTasks(storageKey, "company-1")[0]?.snapshotUpdatedAt).toBe(30);
  });

  it.each([403, 500])("retains snapshots when the batch fails with %s", async (status) => {
    recordRecentTask(task(10, "Unavailable"), "user-1");
    summaries.mockRejectedValue(new ApiError("Unavailable", status, null));
    await act(async () => root.render(
      <QueryClientProvider client={client()}><RecentTasks name="unavailable" /></QueryClientProvider>,
    ));
    await flush();
    expect(readRecentTasks(storageKey, "company-1")).toHaveLength(1);
    expect(container.textContent).toBe("");
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(getIssue).not.toHaveBeenCalled();
  });

  it("follows the live core task in Recents and pins without adding detail requests", async () => {
    const opened = task(10, "Live task");
    recordRecentTask(opened, "user-1", 10);
    summaries.mockResolvedValue([opened]);
    const cache = client();
    await act(async () => root.render(
      <QueryClientProvider client={cache}>
        <RecentTasks name="live" pinnedTaskIds={[opened.id]} />
      </QueryClientProvider>,
    ));
    await flush();
    const key = [...queryKeys.issues.detail(opened.identifier), "core"];
    const running = { ...opened, status: "in_progress", displayStatus: "monitoring", updatedAt: new Date(20) };
    await act(async () => { cache.setQueryData(key, running); });
    await flush();
    expect(container.textContent).toBe("Live task:in_progress");
    expect(container.firstElementChild?.getAttribute("data-pin-status")).toBe("in_progress");
    expect(container.firstElementChild?.getAttribute("data-display")).toBe("monitoring");
    await act(async () => { cache.setQueryData(key, { ...running, displayStatus: "in_progress" }); });
    await flush();
    expect(container.firstElementChild?.getAttribute("data-display")).toBe("in_progress");
    for (const invalid of [
      opened,
      { ...opened, companyId: "company-2", updatedAt: new Date(30) },
      { ...opened, hiddenAt: new Date(30), updatedAt: new Date(30) },
    ]) {
      await act(async () => { cache.setQueryData(queryKeys.issues.detail(opened.id), invalid); });
    }
    await flush();
    expect(container.textContent).toBe("Live task:in_progress");
    expect(getIssue).not.toHaveBeenCalled();
    expect(summaries).toHaveBeenCalledOnce();
  });

  it("keeps blocker coverage on a core prefetch until a full detail response clears it", async () => {
    const opened = task(10, "Covered task");
    const blocked = { ...opened, status: "blocked" };
    recordRecentTask(opened, "user-1", 10);
    summaries.mockResolvedValue([{ ...blocked, blockerAttention: { state: "covered", reason: "active_child" } }]);
    const cache = client();
    await act(async () => root.render(
      <QueryClientProvider client={cache}><RecentTasks name="blocked" /></QueryClientProvider>,
    ));
    await flush();
    const attention = () => container.firstElementChild?.getAttribute("data-attention");
    expect(attention()).toBe("covered");
    const key = queryKeys.issues.detail(opened.identifier);
    await act(async () => { cache.setQueryData([...key, "core"], blocked); });
    await flush();
    expect(attention()).toBe("covered");
    await act(async () => { cache.setQueryData(key, blocked); });
    await flush();
    expect(attention()).toBeNull();
  });

  it("shows and rolls back an optimistic status at the same task version", async () => {
    const opened = task(10, "Status");
    recordRecentTask(opened, "user-1", 10);
    const cache = client(opened);
    await act(async () => root.render(
      <QueryClientProvider client={cache}>
        <RecentTasks name="edit" />
      </QueryClientProvider>,
    ));
    await flush();
    const refs = new Set([opened.id]);
    const rollback = await act(async () => applyOptimisticIssueUpdate(cache, opened.companyId, refs, { status: "done" }));
    await flush();
    expect(container.textContent).toBe("Status:done");
    await act(async () => rollbackOptimisticIssueUpdate(cache, refs, rollback));
    await flush();
    expect(container.textContent).toBe("Status:todo");
  });

  it("fetches five tasks once without activating detail queries", async () => {
    const tasks = Array.from({ length: 5 }, (_, i) => ({ ...task(i + 1, `Task ${i}`), id: `issue-${i}` }));
    tasks.forEach(issue => recordRecentTask(issue, "user-1"));
    summaries.mockResolvedValue(tasks);
    const cache = client();
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="batch" /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0][1]).toEqual(tasks.map(issue => issue.id).sort());
    expect(getIssue).not.toHaveBeenCalled();
    expect(cache.getQueryCache().findAll({ queryKey: ["issues", "detail"] })).toEqual([]);
  });
  it("keeps a canceled task in Recents and removes it on archive without dropping its pin", async () => {
    const opened = task(10, "Recent task");
    const cancelled = { ...opened, status: "cancelled" as const, updatedAt: new Date(20) };
    recordRecentTask(opened, "user-1", 10);
    summaries.mockResolvedValue([opened]);
    const cache = client();
    const pins = [opened.id];
    const refresh = async () => {
      await act(async () => { await cache.invalidateQueries({ queryKey: queryKeys.issues.summaries("company-1") }); });
      await flush();
    };
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="status" pinnedTaskIds={pins} /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("Recent task:todo");

    summaries.mockResolvedValue([cancelled]);
    await refresh();
    expect(container.textContent).toBe("Recent task:cancelled");

    summaries.mockResolvedValue([{ ...cancelled, isArchivedForMe: true }]);
    await refresh();
    expect(container.textContent).toBe("");
    expect(container.querySelector("[data-pins]")?.getAttribute("data-pins")).toBe("Recent task");
    // Archiving from the Recents menu removes it from the shared list too.
    await act(async () => removeRecentTask("company-1", opened.id, "user-1"));
    await flush();
    expect(ids()).toEqual([]);
    expect(server.api.remove).toHaveBeenCalledWith("company-1", opened.id, { clientMutationId: expect.any(String) });
    expect(server.rows.get("company-1")?.has(opened.id)).toBe(false);
  });

  it("keeps loaded navigation state on a failed refresh without storing personal unread projections", async () => {
    const parent = { ...task(10, "Parent"), parentId: null, subtaskCount: 14, unreadSubtaskCount: 12, isUnreadForMe: true };
    recordRecentTask(parent, "user-1");
    summaries.mockResolvedValue([parent]);
    const cache = client();
    let entries: ReturnType<typeof useRecentTasks>["entries"] = [];
    function State() { entries = useRecentTasks({ companyId: "company-1", userId: "user-1" }).entries; return null; }
    await act(async () => root.render(<QueryClientProvider client={cache}><State /></QueryClientProvider>));
    await flush();
    expect(entries[0]).toMatchObject({ isUnreadForMe: true });
    expect(readRecentTasks(storageKey, "company-1")[0]).not.toHaveProperty("isUnreadForMe");
    expect(entries[0]).not.toHaveProperty("subtaskCount");
    const stable = entries;
    await act(async () => root.render(<QueryClientProvider client={cache}><State /></QueryClientProvider>));
    expect(entries).toBe(stable);
    summaries.mockRejectedValue(new ApiError("Unavailable", 503, null));
    await act(async () => { await cache.invalidateQueries({ queryKey: queryKeys.issues.summaries("company-1") }); });
    await flush();
    expect(entries[0]).toMatchObject({ isUnreadForMe: true });
  });

  it("does not fetch empty history", async () => {
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="empty" /></QueryClientProvider>));
    await flush();
    expect(summaries).not.toHaveBeenCalled();
  });

  it.each(["account", "company"])("retains confirmed rows after a new batch fails, without crossing %s scopes", async (change) => {
    const personal = task(10, "My work");
    recordRecentTask(personal, "user-1", 10);
    summaries.mockResolvedValue([personal]);
    const cache = client();
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="retained" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("My work:todo");

    summaries.mockRejectedValue(new ApiError("Unavailable", 503, null));
    await act(async () => { recordRecentTask({ ...task(20, "Unverified"), id: "unknown" }, "user-1"); });
    await flush();
    expect(container.textContent).toBe("My work:todo");
    expect(readRecentTasks(storageKey, "company-1")).toHaveLength(2);

    const companyId = change === "company" ? "company-2" : "company-1";
    const userId = change === "account" ? "user-2" : "user-1";
    recordRecentTask({ ...personal, companyId, title: "Unverified other scope" }, userId);
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="retained" companyId={companyId} userId={userId} /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("");
  });

  it("debounces personal reorders even when storage contains an unverified candidate", async () => {
    const older = task(10, "Older");
    const newer = { ...task(20, "Newer"), id: "newer" };
    const unknown = { ...task(30, "Unverified"), id: "unknown", isParticipantForMe: undefined };
    [older, newer, unknown].forEach((issue, index) => recordRecentTask(issue, "user-1", index + 1));
    summaries.mockResolvedValue([older, newer, unknown]);
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="debounced" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("Newer:todo,Older:todo");
    vi.useFakeTimers();
    try {
      await act(async () => { recordRecentTask(older, "user-1", 100); });
      expect(container.textContent).toBe("Newer:todo,Older:todo");
      await act(async () => { await vi.advanceTimersByTimeAsync(999); });
      expect(container.textContent).toBe("Newer:todo,Older:todo");
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(container.textContent).toBe("Older:todo,Newer:todo");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides unverified visits and ineligible automated history without deleting it", async () => {
    const personal = { ...task(10, "My work"), isParticipantForMe: true };
    const automated = { ...task(20, "Routine scan"), id: "routine", isParticipantForMe: false };
    recordRecentTask(personal, "user-1");
    recordRecentTask(automated, "user-1");
    let resolve!: (rows: unknown[]) => void;
    summaries.mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValue([personal]);
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="participation" /></QueryClientProvider>));
    expect(container.textContent).toBe("");
    expect(readRecentTasks(storageKey, "company-1")).toHaveLength(2);
    await act(async () => { resolve([personal, automated]); });
    await flush();
    expect(container.textContent).toBe("My work:todo");
    // The shared list keeps it: eligibility can change later (for example after a read).
    expect(ids().sort()).toEqual([personal.id, automated.id].sort());
    expect(readRecentTasks(storageKey, "company-1")[0]).not.toHaveProperty("isParticipantForMe");
  });

  it("does not trust a participation flag from an imported entry or a full-detail cache", async () => {
    localStorage.setItem("paperclip.recentTasks.v3:company-1:user-1", JSON.stringify([{ ...task(10, "Imported review"), id: "11111111-1111-4111-8111-111111111111", recordedAt: 10 }]));
    const cache = client();
    const importedId = "11111111-1111-4111-8111-111111111111";
    cache.setQueryData(queryKeys.issues.detail(importedId), { ...task(20, "Cached review"), id: importedId });
    summaries.mockResolvedValue([{ ...task(30, "Review finished"), id: importedId, isParticipantForMe: false }]);
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="imported" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("");
  });

  it("admits an automated task after the viewer participates despite a cached negative result", async () => {
    const automated = { ...task(10, "Review"), isParticipantForMe: false };
    recordRecentTask(automated, "user-1");
    summaries.mockResolvedValue([automated]);
    const cache = client();
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="joined" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("");
    summaries.mockResolvedValue([{ ...automated, isParticipantForMe: true }]);
    await act(async () => { recordRecentTask(automated, "user-1", 100); });
    await flush();
    expect(container.textContent).toBe("Review:todo");
  });

  it("shows a task from the viewer's manual routine run at the top before it is opened", async () => {
    const personal = { ...task(10, "My work"), id: "personal" };
    recordRecentTask(personal, "user-1", 50);
    recordStartedRoutineRunTask("company-1", "routine-task", "user-1", 100);
    const started = {
      ...task(20, "Daily scan"), id: "routine-task", identifier: "TASK-2",
      isParticipantForMe: false, isRecentEligibleForMe: true,
    };
    summaries.mockResolvedValue([personal, started]);
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="started" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("Daily scan:todo,My work:todo");
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({ id: "routine-task", title: "Daily scan", identifier: "TASK-2" });
  });

  it("hides a routine run task when the server does not confirm the viewer started it", async () => {
    recordStartedRoutineRunTask("company-1", "routine-task", "user-1", 100);
    summaries.mockResolvedValue([{ ...task(20, "Coalesced run"), id: "routine-task", isParticipantForMe: false, isRecentEligibleForMe: false }]);
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="coalesced" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("");
  });

  it("moves an existing entry up when the viewer runs its routine again without losing its snapshot", async () => {
    recordRecentTask({ ...task(10, "Older"), id: "older" }, "user-1", 50);
    recordRecentTask({ ...task(10, "Existing"), id: "existing" }, "user-1", 60);
    recordStartedRoutineRunTask("company-1", "older", "user-1", 200);
    expect(readRecentTasks(storageKey, "company-1").map(entry => [entry.id, entry.title, entry.recordedAt]))
      .toEqual([["older", "Older", 200], ["existing", "Existing", 60]]);
    await flush();
    // The server confirms the order with its own time.
    expect(server.api.record).toHaveBeenLastCalledWith("company-1", { issueId: "older", touch: true }, { clientMutationId: expect.any(String) });
    expect(ids()).toEqual(["older", "existing"]);
  });

  it("shows an opened automatic task once its read makes it eligible", async () => {
    const opened = { ...task(10, "Routine result"), id: "opened", isParticipantForMe: false };
    recordRecentTask(opened, "user-1", 100);
    // The summary read races ahead of the read state that makes it eligible.
    summaries.mockResolvedValue([{ ...opened, isRecentEligibleForMe: false }]);
    const cache = client();
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="race" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("");
    expect(ids()).toEqual(["opened"]);
    summaries.mockResolvedValue([{ ...opened, isRecentEligibleForMe: true }]);
    await act(async () => { await cache.invalidateQueries({ queryKey: queryKeys.issues.summaries("company-1") }); });
    await flush();
    expect(container.textContent).toBe("Routine result:todo");
  });

  it("fetches a 25-task history in one request", async () => {
    const tasks = Array.from({ length: 25 }, (_, i) => ({ ...task(i + 1, `Task ${i}`), id: `issue-${String(i).padStart(2, "0")}` }));
    tasks.forEach(issue => recordRecentTask(issue, "user-1"));
    summaries.mockResolvedValue(tasks);
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="staging-size" /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0][1]).toHaveLength(25);
  });

  it.each([false, true])("refreshes long histories in parallel bounded requests without pruning on a partial failure (%s)", async fails => {
    // Three chunks, all in flight together within the concurrency limit.
    const count = ISSUE_SUMMARIES_MAX_IDS * 2 + 3;
    const tasks = Array.from({ length: count }, (_, i) => ({ ...task(i + 1, `Task ${i}`), id: `issue-${String(i).padStart(3, "0")}` }));
    tasks.forEach(issue => recordRecentTask(issue, "user-1"));
    const pending: Array<() => void> = [];
    summaries.mockImplementation(async (_company, ids: string[]) => {
      expect(ids.length).toBeLessThanOrEqual(ISSUE_SUMMARIES_MAX_IDS);
      const call = summaries.mock.calls.length;
      // Each chunk waits until the test releases it, so all three must be in flight together.
      await new Promise<void>(resolve => pending.push(resolve));
      if (fails && call === 2) throw new ApiError("Unavailable", 500, null);
      return tasks.filter(issue => ids.includes(issue.id)).map(issue => ({ ...issue, title: `Refreshed ${issue.title}`, updatedAt: new Date(10_000) }));
    });
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="long-history" maxHydratedIds={Infinity} /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(3);
    expect(pending).toHaveLength(3);
    pending.forEach(resolve => resolve());
    await flush();
    const entries = readRecentTasks(storageKey, "company-1");
    expect(entries).toHaveLength(count);
    expect(entries.every(entry => entry.title.startsWith("Refreshed"))).toBe(!fails);
    expect(getIssue).not.toHaveBeenCalled();
  });

  it("limits how many summary chunks are in flight at once", async () => {
    // The server keeps at most four chunks of history (RECENT_TASKS_MAX_ENTRIES).
    const count = ISSUE_SUMMARIES_MAX_IDS * 4;
    const tasks = Array.from({ length: count }, (_, i) => ({ ...task(i + 1, `Task ${i}`), id: `issue-${String(i).padStart(3, "0")}` }));
    tasks.forEach(issue => recordRecentTask(issue, "user-1"));
    const pending: Array<() => void> = [];
    summaries.mockImplementation(async (_company, ids: string[]) => {
      await new Promise<void>(resolve => pending.push(resolve));
      return tasks.filter(issue => ids.includes(issue.id));
    });
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="many" maxHydratedIds={Infinity} /></QueryClientProvider>));
    await flush();
    expect(summaries).toHaveBeenCalledTimes(RECENT_TASK_SUMMARY_CONCURRENCY);
    while (pending.length) {
      pending.splice(0).forEach(resolve => resolve());
      await flush();
    }
    expect(summaries).toHaveBeenCalledTimes(4);
    expect(readRecentTasks(storageKey, "company-1")).toHaveLength(count);
  });

  it("hides successful omissions without resurrecting cached full details", async () => {
    const missing = task(10, "Removed");
    recordRecentTask(missing, "user-1");
    const cache = client();
    cache.setQueryData(queryKeys.issues.detail(missing.id), task(30, "Cached secret"));
    summaries.mockResolvedValue([]);
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="missing" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("");
  });

  it("does not prune a task added while an older batch is pending", async () => {
    recordRecentTask(task(10, "Missing old task"), "user-1");
    let resolveFirst!: (rows: unknown[]) => void;
    summaries.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
      .mockReturnValue(new Promise(() => {}));
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="race" /></QueryClientProvider>));
    const added = { ...task(20, "New task"), id: "issue-2" };
    await act(async () => { recordRecentTask(added, "user-1"); });
    await act(async () => { resolveFirst([]); });
    await flush();
    expect(readRecentTasks(storageKey, "company-1").some(entry => entry.id === added.id)).toBe(true);
    expect(container.textContent).not.toContain("New task");
  });

  it("isolates an account switch while the old request is pending", async () => {
    recordRecentTask(task(10, "Old account task"), "user-1");
    recordRecentTask({ ...task(20, "New account task"), id: "issue-2" }, "user-2");
    let resolveOld!: (rows: unknown[]) => void;
    summaries.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValue([{ ...task(20, "New account task"), id: "issue-2" }]);
    const cache = client();
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="account" /></QueryClientProvider>));
    await flush();
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="account" userId="user-2" /></QueryClientProvider>));
    await act(async () => { resolveOld([task(30, "Old response")]); });
    await flush();
    expect(container.textContent).toBe("New account task:todo");
    expect(readRecentTasks(getRecentTasksStorageKey("company-1", "user-2"), "company-1").map(entry => entry.id)).toContain("issue-2");
  });

  it("shows the same list on every client of the same person", async () => {
    const first = { ...task(10, "First"), id: "first" };
    const second = { ...task(20, "Second"), id: "second" };
    summaries.mockResolvedValue([first, second]);
    server.touch("company-1", first.id);
    server.touch("company-1", second.id);
    // A fresh client (another browser) starts with nothing local.
    const cache = client();
    await act(async () => root.render(<QueryClientProvider client={cache}><RecentTasks name="other-device" /></QueryClientProvider>));
    await flush();
    expect(container.textContent).toBe("Second:todo,First:todo");

    // Another client opens the older task; a live event invalidates this client's list.
    server.touch("company-1", first.id);
    await act(async () => { await cache.invalidateQueries({ queryKey: queryKeys.recentTasks.all("company-1") }); });
    await flush();
    // Display reorders are debounced; the mirror already has the shared order.
    expect(ids()).toEqual(["first", "second"]);

    // A removal elsewhere leaves this client too.
    server.rows.get("company-1")!.delete(second.id);
    await act(async () => { await cache.invalidateQueries({ queryKey: queryKeys.recentTasks.all("company-1") }); });
    await flush();
    expect(container.textContent).toBe("First:todo");
  });

  it("imports Recents kept in this browser once, then reads only the server list", async () => {
    const legacyId = "22222222-2222-4222-8222-222222222222";
    const legacyKey = "paperclip.recentTasks.v3:company-1:user-1";
    localStorage.setItem(legacyKey, JSON.stringify([{ ...task(10, "Legacy"), id: legacyId, recordedAt: 500 }]));
    summaries.mockResolvedValue([{ ...task(10, "Legacy"), id: legacyId }]);
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="import" /></QueryClientProvider>));
    await flush();
    expect(server.api.importEntries).toHaveBeenCalledTimes(1);
    expect(server.api.importEntries.mock.calls[0]?.[1]).toEqual({ entries: [{ issueId: legacyId, recordedAt: new Date(500).toISOString() }] });
    expect(localStorage.getItem(legacyKey)).toBeNull();
    expect(container.textContent).toBe("Legacy:todo");
  });

  it("keeps the browser copy when the import fails", async () => {
    const legacyKey = "paperclip.recentTasks.v3:company-1:user-1";
    const value = JSON.stringify([{ ...task(10, "Legacy"), id: "33333333-3333-4333-8333-333333333333", recordedAt: 500 }]);
    localStorage.setItem(legacyKey, value);
    server.api.importEntries.mockRejectedValueOnce(new ApiError("Unavailable", 503, null));
    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="import-failed" /></QueryClientProvider>));
    await flush();
    expect(localStorage.getItem(legacyKey)).toBe(value);
  });

  it("waits for the initial server recent-tasks list before fetching summaries so localStorage drift causes a single wave with zero aborts", async () => {
    const localOnly = { ...task(10, "Local only"), id: "issue-local-1" };
    const shared = { ...task(20, "Shared task"), id: "issue-shared-1" };
    const serverOnly = { ...task(30, "Server task"), id: "issue-server-1" };
    recordRecentTask(localOnly, "user-1", 10);
    recordRecentTask(shared, "user-1", 20);

    let resolveList!: (value: { entries: Array<{ issueId: string; recordedAt: string }> }) => void;
    server.api.list.mockImplementationOnce(
      () => new Promise((resolve) => { resolveList = resolve; }),
    );
    const abortedSignals: boolean[] = [];
    summaries.mockImplementation(async (_companyId: string, requestedIds: string[], options?: { signal?: AbortSignal }) => {
      options?.signal?.addEventListener("abort", () => { abortedSignals.push(true); }, { once: true });
      return [shared, serverOnly].filter((item) => requestedIds.includes(item.id));
    });

    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="single-wave" /></QueryClientProvider>));
    await flush();

    // Must not start a speculative batch from localStorage while the server list is still in flight.
    expect(summaries).not.toHaveBeenCalled();

    await act(async () => {
      resolveList({
        entries: [
          { issueId: serverOnly.id, recordedAt: new Date(30).toISOString() },
          { issueId: shared.id, recordedAt: new Date(20).toISOString() },
        ],
      });
    });
    await flush();

    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]?.[1]).toEqual([serverOnly.id, shared.id].sort());
    expect(abortedSignals).toEqual([]);
    expect(container.textContent).toBe("Server task:todo,Shared task:todo");
  });

  it("still fetches summaries from localStorage entries if the initial server list request fails", async () => {
    const cached = { ...task(10, "Cached task"), id: "issue-cached-1" };
    recordRecentTask(cached, "user-1", 10);
    server.api.list.mockRejectedValueOnce(new ApiError("Unavailable", 503, null));
    summaries.mockResolvedValue([cached]);

    await act(async () => root.render(<QueryClientProvider client={client()}><RecentTasks name="list-error-fallback" /></QueryClientProvider>));
    await flush();

    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]?.[1]).toEqual([cached.id]);
    expect(container.textContent).toBe("Cached task:todo");
  });

  it("caps initial summary hydration to one batch of pinned tasks plus newest recents and loads overflow on demand", async () => {
    const count = ISSUE_SUMMARIES_MAX_IDS * 4;
    const tasks = Array.from({ length: count }, (_, i) => ({
      ...task(i + 1, `Task ${i}`),
      id: `issue-${String(i).padStart(3, "0")}`,
    }));
    tasks.forEach((issue, index) => recordRecentTask(issue, "user-1", index + 1));
    const pinnedTaskIds = ["pinned-external-1", "issue-000"];
    const pinnedExternal = { ...task(500, "Pinned external"), id: "pinned-external-1", isParticipantForMe: false };
    const byId = new Map([...tasks, pinnedExternal].map((issue) => [issue.id, issue]));
    summaries.mockImplementation(async (_companyId: string, requestedIds: string[]) =>
      requestedIds.flatMap((id) => {
        const match = byId.get(id);
        return match ? [match] : [];
      }),
    );

    let state!: ReturnType<typeof useRecentTasks>;
    function Harness() {
      state = useRecentTasks({ companyId: "company-1", userId: "user-1", pinnedTaskIds });
      return null;
    }

    await act(async () => root.render(<QueryClientProvider client={client()}><Harness /></QueryClientProvider>));
    await flush();

    expect(summaries).toHaveBeenCalledTimes(1);
    const initialIds = summaries.mock.calls[0]?.[1] as string[];
    expect(initialIds).toHaveLength(ISSUE_SUMMARIES_MAX_IDS);
    expect(initialIds).toContain("pinned-external-1");
    expect(initialIds).toContain("issue-000");
    expect(initialIds).toContain(`issue-${String(count - 1).padStart(3, "0")}`);
    expect(state.pinnedTasks.map((issue) => issue.id)).toEqual(pinnedTaskIds);
    expect(state.hasMore).toBe(true);

    await act(async () => {
      state.loadMore();
    });
    await flush();
    expect(state.entries.length).toBeGreaterThan(ISSUE_SUMMARIES_MAX_IDS);
  });
});
