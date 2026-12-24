import { clearIssueExecutionRun } from "./optimistic-issue-runs";
import type { Issue } from "@paperclipai/shared";
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RECENT_TASKS_RESYNC_EVENT,
  RECENT_TASKS_UPDATED_EVENT,
  applyServerRecentTasks,
  beginRecentTasksFetch,
  consumeOwnRecentTaskMutationEcho,
  getRecentTasksStorageKey,
  importLegacyRecentTasks,
  readRecentTasks,
  recordRecentTask,
  recordStartedRoutineRunTask,
  removeRecentTask,
  resetRecentTasksForTests,
  updateRecentTaskSnapshots,
} from "./recent-tasks";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  record: vi.fn(),
  importEntries: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/api/recentTasks", () => ({ recentTasksApi: api }));

const issue = (id: string, companyId = "company-1") => ({
  id,
  companyId,
  title: `Task ${id}`,
  identifier: `PAP-${id}`,
  status: "todo" as const,
  updatedAt: new Date(0),
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("recent task client mirror", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetRecentTasksForTests();
    api.record.mockReset().mockResolvedValue({ entry: null });
    api.remove.mockReset().mockResolvedValue(undefined);
  });

  it("sends explicit visits as touches and only seeds new passive visits", () => {
    recordRecentTask(issue("1"), "user-1", 10);
    recordRecentTask(issue("2"), "user-1");
    recordRecentTask(issue("2"), "user-1");
    recordRecentTask({ ...issue("3"), conversationAgentId: "agent-1" } as never, "user-1", 20);
    expect(api.record.mock.calls).toEqual([
      ["company-1", { issueId: "1", touch: true }, { clientMutationId: expect.any(String) }],
      ["company-1", { issueId: "2", touch: false }, { clientMutationId: expect.any(String) }],
    ]);
  });

  it("adopts the server time so every client orders the list the same way", async () => {
    api.record.mockResolvedValueOnce({ entry: { issueId: "1", recordedAt: new Date(5_000).toISOString() } });
    recordRecentTask(issue("1"), "user-1", 10);
    await flush();
    expect(readRecentTasks(getRecentTasksStorageKey("company-1", "user-1"), "company-1")[0]?.recordedAt).toBe(5_000);
  });

  it("replaces the mirror with the server list, keeping snapshots and in-flight records", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    api.record.mockReturnValue(new Promise(() => {}));
    recordRecentTask({ ...issue("known"), title: "Known" }, "user-1", 10);
    recordStartedRoutineRunTask("company-1", "in-flight", "user-1", 50);
    applyServerRecentTasks(storageKey, "company-1", [
      { issueId: "other-device", recordedAt: new Date(40).toISOString() },
      { issueId: "known", recordedAt: new Date(30).toISOString() },
    ]);
    expect(readRecentTasks(storageKey, "company-1").map(({ id, title, recordedAt }) => [id, title, recordedAt])).toEqual([
      ["in-flight", "", 50],
      ["other-device", "", 40],
      ["known", "Known", 30],
    ]);
  });

  it("keeps a record that the server saved after an older list was requested", async () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    const olderList = beginRecentTasksFetch(storageKey);
    api.record.mockResolvedValueOnce({ entry: { issueId: "new", recordedAt: new Date(2_000).toISOString() } });
    recordRecentTask(issue("new"), "user-1", 10);
    await flush();
    // The list requested before the record lacks it; the record stays.
    applyServerRecentTasks(storageKey, "company-1", [], olderList);
    expect(readRecentTasks(storageKey, "company-1").map(entry => entry.id)).toEqual(["new"]);
    // A list requested after the save is authoritative (for example a removal elsewhere).
    applyServerRecentTasks(storageKey, "company-1", [], beginRecentTasksFetch(storageKey));
    expect(readRecentTasks(storageKey, "company-1")).toEqual([]);
  });

  it.each(["record", "remove"] as const)("retries a failed %s once, then reloads the server list instead of looking saved", async (kind) => {
    vi.useFakeTimers();
    const resync = vi.fn();
    window.addEventListener(RECENT_TASKS_RESYNC_EVENT, resync);
    try {
      const storageKey = getRecentTasksStorageKey("company-1", "user-1");
      if (kind === "remove") recordRecentTask(issue("1"), "user-1", 10);
      await vi.runAllTimersAsync();
      const failing = kind === "record" ? api.record : api.remove;
      failing.mockReset().mockRejectedValue(new Error("offline"));
      if (kind === "record") recordRecentTask(issue("1"), "user-1", 10);
      else removeRecentTask("company-1", "1", "user-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(failing).toHaveBeenCalledTimes(1);
      expect(resync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(failing).toHaveBeenCalledTimes(2);
      expect(resync).toHaveBeenCalledOnce();
      expect(resync.mock.calls[0]?.[0].detail).toEqual({ storageKey });
      // The server list now decides: the unsaved change is not kept.
      applyServerRecentTasks(storageKey, "company-1",
        kind === "record" ? [] : [{ issueId: "1", recordedAt: new Date(10).toISOString() }], beginRecentTasksFetch(storageKey));
      expect(readRecentTasks(storageKey, "company-1").map(entry => entry.id)).toEqual(kind === "record" ? [] : ["1"]);
    } finally {
      window.removeEventListener(RECENT_TASKS_RESYNC_EVENT, resync);
      vi.useRealTimers();
    }
  });

  it("does not retry a failed removal after a newer visit replaces it", async () => {
    vi.useFakeTimers();
    try {
      recordRecentTask(issue("1"), "user-1", 10);
      await vi.runAllTimersAsync();
      api.remove.mockReset().mockRejectedValue(new Error("offline"));
      removeRecentTask("company-1", "1", "user-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.remove).toHaveBeenCalledTimes(1);
      // The person opens the task again during the retry wait.
      recordRecentTask(issue("1"), "user-1", 20);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(api.remove).toHaveBeenCalledTimes(1);
      expect(api.record).toHaveBeenLastCalledWith("company-1", { issueId: "1", touch: true }, { clientMutationId: expect.any(String) });
      expect(readRecentTasks(getRecentTasksStorageKey("company-1", "user-1"), "company-1").map(entry => entry.id)).toEqual(["1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("imports only the newest browser storage version and deletes every old copy", async () => {
    const id = (n: number) => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;
    const keys = ["paperclip.recentTasks.v3:company-1:user-1", "paperclip.recentTasks.v2:company-1:user-1", "paperclip.recentTasks:company-1:user-1"];
    localStorage.setItem(keys[0]!, JSON.stringify([{ ...issue(id(1)), recordedAt: 100 }]));
    // An old tab promoted machine activity here after the v3 migration.
    localStorage.setItem(keys[1]!, JSON.stringify([{ ...issue(id(2)), recordedAt: 999 }]));
    localStorage.setItem(keys[2]!, JSON.stringify([{ ...issue(id(1)), recordedAt: 999 }]));
    api.importEntries.mockReset().mockResolvedValue({ entries: [] });
    await importLegacyRecentTasks("company-1", "user-1");
    expect(api.importEntries).toHaveBeenCalledWith(
      "company-1",
      { entries: [{ issueId: id(1), recordedAt: new Date(100).toISOString() }] },
      { clientMutationId: expect.any(String) },
    );
    expect(keys.map(key => localStorage.getItem(key))).toEqual([null, null, null]);
  });

  it("removes a task everywhere and does not let a stale list bring it back", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    api.remove.mockReturnValue(new Promise(() => {}));
    recordRecentTask(issue("1"), "user-1", 10);
    removeRecentTask("company-1", "1", "user-1");
    expect(api.remove).toHaveBeenCalledWith("company-1", "1", { clientMutationId: expect.any(String) });
    applyServerRecentTasks(storageKey, "company-1", [{ issueId: "1", recordedAt: new Date(10).toISOString() }]);
    expect(readRecentTasks(storageKey, "company-1")).toEqual([]);
  });

  it("is account and company scoped", () => {
    expect(getRecentTasksStorageKey("company-1", "user-1")).not.toBe(
      getRecentTasksStorageKey("company-1", "user-2"),
    );
    expect(getRecentTasksStorageKey("company-1", "user-1")).not.toBe(
      getRecentTasksStorageKey("company-2", "user-1"),
    );
  });

  it("retains the full history, deduplicates, and only promotes newer activity", () => {
    for (let index = 0; index < 20; index += 1) {
      recordRecentTask(issue(String(index)), "user-1", index);
    }
    recordRecentTask(issue("4"), "user-1", 4);

    let entries = readRecentTasks(getRecentTasksStorageKey("company-1", "user-1"), "company-1");
    expect(entries[0]?.id).toBe("19");

    recordRecentTask(issue("4"), "user-1", 99);

    entries = readRecentTasks(getRecentTasksStorageKey("company-1", "user-1"), "company-1");
    expect(entries).toHaveLength(20);
    expect(entries[0]?.id).toBe("4");
    expect(entries.filter((entry) => entry.id === "4")).toHaveLength(1);
  });

  it("refreshes machine updates without moving a task above more recent personal work", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask(issue("older"), "user-1", 10);
    recordRecentTask(issue("newer"), "user-1", 20);
    updateRecentTaskSnapshots(storageKey, "company-1", [{
      ...issue("older"), title: "Agent finished", status: "done", updatedAt: new Date(100),
    }]);
    recordRecentTask({ ...issue("older"), title: "Agent finished", status: "done", updatedAt: new Date(100) }, "user-1");
    expect(readRecentTasks(storageKey, "company-1").map(entry => entry.id)).toEqual(["newer", "older"]);
    expect(readRecentTasks(storageKey, "company-1")[1]).toMatchObject({
      title: "Agent finished", status: "done", recordedAt: 10, snapshotUpdatedAt: 100,
    });
  });

  it("seeds unseen passive visits by latest activity timestamp without re-sorting on revisit", () => {
    const key = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask(issue("personal"), "user-1", 500);
    recordRecentTask({ ...issue("older-visit"), updatedAt: new Date(100) }, "user-1");
    recordRecentTask({ ...issue("newer-visit"), updatedAt: new Date(1_000) }, "user-1");
    recordRecentTask({ ...issue("canonical-activity"), updatedAt: new Date(50), lastActivityAt: new Date(750) }, "user-1");
    recordRecentTask(issue("no-timestamp"), "user-1");
    expect(readRecentTasks(key, "company-1").map(entry => entry.id)).toEqual([
      "newer-visit",
      "canonical-activity",
      "personal",
      "older-visit",
      "no-timestamp",
    ]);

    // Revisiting/clicking existing entries passively must not move them to the top.
    recordRecentTask({ ...issue("older-visit"), updatedAt: new Date(100) }, "user-1");
    recordRecentTask(issue("personal"), "user-1");
    expect(readRecentTasks(key, "company-1").map(entry => entry.id)).toEqual([
      "newer-visit",
      "canonical-activity",
      "personal",
      "older-visit",
      "no-timestamp",
    ]);

    // Explicit local activity (comment, edit, create, interaction) advances recency.
    recordRecentTask(issue("older-visit"), "user-1", 2_000);
    expect(readRecentTasks(key, "company-1").map(entry => entry.id)).toEqual([
      "older-visit",
      "newer-visit",
      "canonical-activity",
      "personal",
      "no-timestamp",
    ]);
  });

  it("refreshes conversation readiness when review or delivery changes without a task edit", () => {
    const task = { ...issue("1"), status: "in_review" as const, externalConversationState: "waiting" as const };
    recordRecentTask(task, "user-1");
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...task, externalConversationState: "active" }]);
    expect(readRecentTasks(storageKey, "company-1")[0]?.externalConversationState).toBe("active");
  });

  it("keeps the covered-blocker state so the sidebar shows the same queued glyph as the task pane (BUG-07)", () => {
    const covered = {
      state: "covered" as const, reason: "active_child" as const, unresolvedBlockerCount: 1, coveredBlockerCount: 1,
      attentionBlockerCount: 0, stalledBlockerCount: 0, sampleBlockerIdentifier: "ONB-3", sampleStalledBlockerIdentifier: null,
    };
    const blocked = { ...issue("1"), status: "blocked" as const, updatedAt: new Date(10) };
    recordRecentTask({ ...blocked, blockerAttention: covered }, "user-1");
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    expect(readRecentTasks(storageKey, "company-1")[0]?.blockerAttention).toEqual(covered);
    // A same-version summary refresh can change only the derived blocker state.
    const attention = { ...covered, state: "needs_attention" as const, reason: "attention_required" as const, coveredBlockerCount: 0, attentionBlockerCount: 1 };
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...blocked, externalConversationState: null, blockerAttention: attention }]);
    expect(readRecentTasks(storageKey, "company-1")[0]?.blockerAttention).toEqual(attention);
  });

  it("accepts server settlement after an optimistic run-lock clear", () => {
    const running = { ...issue("1"), status: "in_progress" as const, externalConversationState: "active" as const, executionRunId: "run-1", updatedAt: new Date(10) } as Issue;
    recordRecentTask(running, "user-1");
    recordRecentTask(clearIssueExecutionRun(running, "run-1")!, "user-1");
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...running, status: "in_review", externalConversationState: "waiting", updatedAt: new Date(20) }]);
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({ status: "in_review", externalConversationState: "waiting", snapshotUpdatedAt: 20 });
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...running, updatedAt: new Date(30) }]);
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...running, status: "in_review", externalConversationState: "waiting", updatedAt: new Date(20) }]);
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({ status: "in_progress", externalConversationState: "active", snapshotUpdatedAt: 30 });
  });

  it("keeps readiness and task status together when a turn settles at the same timestamp", () => {
    const task = { ...issue("1"), status: "in_progress" as const, externalConversationState: "active" as const };
    recordRecentTask(task, "user-1");
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...task, status: "in_review", externalConversationState: "waiting" }]);
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({ status: "in_review", externalConversationState: "waiting" });
  });

  it("refreshes Monitoring when a run starts without a new task version", () => {
    const task = { ...issue("1"), status: "in_progress" as const, displayStatus: "monitoring" as const, externalConversationState: null };
    recordRecentTask(task, "user-1");
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...task, displayStatus: "in_progress" }]);
    expect(readRecentTasks(storageKey, "company-1")[0]?.displayStatus).toBe("in_progress");
  });

  it("publishes same-tab updates", () => {
    const listener = vi.fn();
    window.addEventListener(RECENT_TASKS_UPDATED_EVENT, listener);
    recordRecentTask(issue("1"), "user-1");
    expect(listener).toHaveBeenCalledOnce();
    listener.mockClear();
    recordRecentTask(issue("1"), "user-1");
    expect(listener).not.toHaveBeenCalled();
    window.removeEventListener(RECENT_TASKS_UPDATED_EVENT, listener);
  });

  it("records a new display status without a task edit or newer activity", () => {
    const task = { ...issue("1"), status: "in_progress" as const, displayStatus: "monitoring" as const };
    recordRecentTask(task, "user-1");
    recordRecentTask({ ...task, displayStatus: "in_progress" }, "user-1");
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    expect(readRecentTasks(storageKey, "company-1")[0]?.displayStatus).toBe("in_progress");
  });

  it("does not demote recent comment activity when older task details arrive", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask({ ...issue("1"), updatedAt: new Date(50) }, "user-1", 100);
    recordRecentTask({ ...issue("2"), updatedAt: new Date(80) }, "user-1", 90);
    const listener = vi.fn();
    window.addEventListener(RECENT_TASKS_UPDATED_EVENT, listener);

    for (let index = 0; index < 10; index += 1) {
      recordRecentTask({ ...issue("1"), updatedAt: new Date(50) }, "user-1");
      updateRecentTaskSnapshots(storageKey, "company-1", [
        { ...issue("1"), updatedAt: new Date(50) },
        { ...issue("2"), updatedAt: new Date(80) },
      ]);
    }

    expect(readRecentTasks(storageKey, "company-1").map(({ id, recordedAt }) => ({ id, recordedAt }))).toEqual([
      { id: "1", recordedAt: 100 },
      { id: "2", recordedAt: 90 },
    ]);
    expect(listener).not.toHaveBeenCalled();
    window.removeEventListener(RECENT_TASKS_UPDATED_EVENT, listener);

    updateRecentTaskSnapshots(storageKey, "company-1", [{
      ...issue("1"), title: "Renamed task", status: "done", updatedAt: new Date(60),
    }]);
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({
      id: "1", title: "Renamed task", status: "done", recordedAt: 100,
    });
  });

  it("promotes a new comment without overwriting newer task details", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask({ ...issue("1"), title: "Done", status: "done", updatedAt: new Date(20) }, "user-1");
    recordRecentTask({ ...issue("1"), updatedAt: new Date(10) }, "user-1", 30);
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({
      title: "Done", status: "done", snapshotUpdatedAt: 20, recordedAt: 30,
    });
  });

  it("retains the current snapshot for equal or invalid versions", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask(issue("1"), "user-1");
    for (const updatedAt of [new Date(0), new Date("invalid")]) {
      updateRecentTaskSnapshots(storageKey, "company-1", [{ ...issue("1"), title: "Conflict", updatedAt }]);
    }
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({ title: "Task 1", snapshotUpdatedAt: 0 });
  });

  it("ignores conversation, archived, and hidden tasks consistently", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask({ ...issue("chat"), conversationAgentId: "agent-1" }, "user-1", 100);
    recordRecentTask({ ...issue("archived"), archivedAt: new Date(50) }, "user-1", 100);
    recordRecentTask({ ...issue("hidden"), hiddenAt: new Date(50) }, "user-1", 100);
    recordRecentTask({ ...issue("visible"), hiddenAt: null }, "user-1", 100);

    expect(readRecentTasks(storageKey, "company-1").map((entry) => entry.id)).toEqual(["visible"]);
  });

  it("matches only this tab's exact clientMutationId and never swallows cross-tab, no-op, or retried events", async () => {
    vi.useFakeTimers();
    try {
      api.record.mockResolvedValueOnce({ entry: { issueId: "1", recordedAt: new Date(100).toISOString() } });
      recordRecentTask(issue("1"), "user-1", 100);
      const firstId = api.record.mock.calls.at(-1)?.[2]?.clientMutationId as string;
      expect(typeof firstId).toBe("string");
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", "other-tab-mutation-id")).toBe(false);
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", undefined)).toBe(false);
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", firstId)).toBe(true);
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", firstId)).toBe(false);

      api.record.mockResolvedValueOnce({ entry: null });
      recordRecentTask(issue("2"), "user-1", 200);
      const noopId = api.record.mock.calls.at(-1)?.[2]?.clientMutationId as string;
      await vi.runAllTimersAsync();
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", noopId)).toBe(false);

      api.remove.mockResolvedValueOnce(undefined);
      removeRecentTask("company-1", "1", "user-1");
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.removed", "remote-delete-id")).toBe(false);
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.removed", undefined)).toBe(false);

      api.record
        .mockRejectedValueOnce(new Error("transient"))
        .mockResolvedValueOnce({ entry: { issueId: "4", recordedAt: new Date(400).toISOString() } });
      recordRecentTask(issue("4"), "user-1", 400);
      const failedAttemptId = api.record.mock.calls.at(-1)?.[2]?.clientMutationId as string;
      await vi.advanceTimersByTimeAsync(0);
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", failedAttemptId)).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      const retryAttemptId = api.record.mock.calls.at(-1)?.[2]?.clientMutationId as string;
      expect(retryAttemptId).not.toBe(failedAttemptId);
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", retryAttemptId)).toBe(true);

      api.record.mockResolvedValueOnce({ entry: { issueId: "3", recordedAt: new Date(300).toISOString() } });
      recordRecentTask(issue("3"), "user-1", 300);
      const expiredId = api.record.mock.calls.at(-1)?.[2]?.clientMutationId as string;
      expect(consumeOwnRecentTaskMutationEcho("company-1", "recent_tasks.recorded", expiredId, Date.now() + 15_000)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
