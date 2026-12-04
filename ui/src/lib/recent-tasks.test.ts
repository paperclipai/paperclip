import { clearIssueExecutionRun } from "./optimistic-issue-runs";
import type { Issue } from "@paperclipai/shared";
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AWAITING_READ_TTL_MS,
  RECENT_TASKS_UPDATED_EVENT,
  getRecentTasksStorageKey,
  migrateRecentTasks,
  pruneRecentTasks,
  readRecentTasks,
  recordRecentTask,
  settleRecentTaskVisit,
  updateRecentTaskSnapshots,
  writeRecentTasks,
} from "./recent-tasks";

const issue = (id: string, companyId = "company-1") => ({
  id,
  companyId,
  title: `Task ${id}`,
  identifier: `PAP-${id}`,
  status: "todo" as const,
  updatedAt: new Date(0),
});
// Support both jsdom Storage (Node 24) and the setup's storage shim (newer Node).
const storageMethods = window.localStorage instanceof window.Storage ? window.Storage.prototype : window.localStorage;

describe("recent task persistence", () => {
  beforeEach(() => window.localStorage.clear());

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

  it("migrates v2 history once without accepting old-tab machine promotions", () => {
    const key = getRecentTasksStorageKey("company-1", "user-1");
    const oldKey = "paperclip.recentTasks.v2:company-1:user-1";
    localStorage.setItem(oldKey, JSON.stringify([{ ...issue("1"), recordedAt: 10 }]));
    migrateRecentTasks(key, "company-1");
    localStorage.setItem(oldKey, JSON.stringify([{ ...issue("2"), recordedAt: 100 }]));
    migrateRecentTasks(key, "company-1");
    expect(readRecentTasks(key, "company-1").map(entry => entry.id)).toEqual(["1"]);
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

  it("keeps a visit waiting for its read, but prunes it once the wait is abandoned", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      recordRecentTask(issue("1"), "user-1", 100, { awaitingRead: true });
      const storageKey = getRecentTasksStorageKey("company-1", "user-1");

      now.mockReturnValue(1_000_000 + AWAITING_READ_TTL_MS - 1);
      pruneRecentTasks(storageKey, "company-1", new Set(["1"]));
      expect(readRecentTasks(storageKey, "company-1").map(entry => entry.id)).toEqual(["1"]);

      // The tab closed before the read settled, so nothing clears the wait.
      now.mockReturnValue(1_000_000 + AWAITING_READ_TTL_MS);
      pruneRecentTasks(storageKey, "company-1", new Set(["1"]));
      expect(readRecentTasks(storageKey, "company-1")).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps passive awaitingRead visits in chronological order without bumping existing entries", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      recordRecentTask(issue("older"), "user-1", 100);
      recordRecentTask(issue("newer"), "user-1", 200);
      const storageKey = getRecentTasksStorageKey("company-1", "user-1");

      // Revisiting an existing task with awaitingRead must not bump it above newer items.
      recordRecentTask(issue("older"), "user-1", undefined, { awaitingRead: true });
      // Opening an unseen task with awaitingRead seeds chronologically and resists pruning until settled.
      recordRecentTask({ ...issue("unseen"), updatedAt: new Date(150) }, "user-1", undefined, { awaitingRead: true });

      expect(readRecentTasks(storageKey, "company-1").map(entry => [entry.id, entry.recordedAt])).toEqual([
        ["newer", 200],
        ["unseen", 150],
        ["older", 100],
      ]);

      pruneRecentTasks(storageKey, "company-1", new Set(["older", "unseen"]));
      expect(readRecentTasks(storageKey, "company-1").map(entry => entry.id)).toEqual([
        "newer",
        "unseen",
        "older",
      ]);

      settleRecentTaskVisit("company-1", "unseen", "user-1");
      pruneRecentTasks(storageKey, "company-1", new Set(["unseen"]));
      expect(readRecentTasks(storageKey, "company-1").map(entry => entry.id)).toEqual([
        "newer",
        "older",
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it("prunes unavailable tasks and refreshes stored snapshots", () => {
    recordRecentTask(issue("1"), "user-1", 1);
    recordRecentTask(issue("2"), "user-1", 2);
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");

    updateRecentTaskSnapshots(storageKey, "company-1", [{
      ...issue("2"),
      title: "Updated task",
      status: "in_progress",
      updatedAt: new Date(3),
    }]);
    pruneRecentTasks(storageKey, "company-1", new Set(["1"]));

    expect(readRecentTasks(storageKey, "company-1")).toEqual([
      expect.objectContaining({
        id: "2",
        title: "Updated task",
        status: "in_progress",
        recordedAt: 2,
      }),
    ]);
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

  it("ignores malformed and cross-company entries", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    window.localStorage.setItem(storageKey, JSON.stringify([
      issue("other", "company-2"),
      { nonsense: true },
      { ...issue("invalid-version"), recordedAt: 1, snapshotUpdatedAt: "invalid" },
    ]));
    expect(readRecentTasks(storageKey, "company-1")).toEqual([]);
  });

  it("settles conflicting tab snapshots without further writes or notifications", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    const older = { ...issue("1"), title: "Old title", updatedAt: new Date(10) };
    const newer = { ...issue("1"), title: "New title", status: "done" as const, updatedAt: new Date(20) };
    recordRecentTask(older, "user-1", 10);
    updateRecentTaskSnapshots(storageKey, "company-1", [newer]);
    const setItem = vi.spyOn(storageMethods, "setItem");
    const listener = vi.fn();
    window.addEventListener(RECENT_TASKS_UPDATED_EVENT, listener);
    try {
      for (let index = 0; index < 20; index += 1) {
        updateRecentTaskSnapshots(storageKey, "company-1", [older]);
        recordRecentTask(older, "user-1");
        updateRecentTaskSnapshots(storageKey, "company-1", [newer]);
      }
      expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({
        title: "New title", status: "done", snapshotUpdatedAt: 20, recordedAt: 10,
      });
      expect(setItem).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
      window.removeEventListener(RECENT_TASKS_UPDATED_EVENT, listener);
    }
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

  it("does not write or publish an unchanged normalized list", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask(issue("1"), "user-1", 1);
    recordRecentTask(issue("2"), "user-1", 2);
    const entries = readRecentTasks(storageKey, "company-1");
    const setItem = vi.spyOn(storageMethods, "setItem");
    const listener = vi.fn();
    window.addEventListener(RECENT_TASKS_UPDATED_EVENT, listener);
    try {
      writeRecentTasks(storageKey, [...entries].reverse());
      expect(setItem).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
      window.removeEventListener(RECENT_TASKS_UPDATED_EVENT, listener);
    }
  });

  it("migrates legacy tasks once and isolates subsequent old-tab writes", () => {
    const legacyKey = "paperclip.recentTasks:company-1:user-1";
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    const legacy = [{ ...issue("1"), recordedAt: 100 }];
    window.localStorage.setItem(legacyKey, JSON.stringify(legacy));
    expect(readRecentTasks(storageKey, "company-1")[0]?.id).toBe("1");
    expect(window.localStorage.getItem(storageKey)).toBeNull();
    migrateRecentTasks(storageKey, "company-1");
    expect(window.localStorage.getItem(legacyKey)).toBe(JSON.stringify(legacy));
    // The first versioned refresh can update legacy metadata, even after a comment.
    updateRecentTaskSnapshots(storageKey, "company-1", [{ ...issue("1"), title: "Fresh", updatedAt: new Date(20) }]);
    expect(readRecentTasks(storageKey, "company-1")[0]).toMatchObject({
      title: "Fresh", snapshotUpdatedAt: 20, recordedAt: 100,
    });
    window.localStorage.setItem(legacyKey, JSON.stringify([{ ...issue("old-tab"), recordedAt: 200 }]));
    migrateRecentTasks(storageKey, "company-1");
    expect(readRecentTasks(storageKey, "company-1")[0]?.title).toBe("Fresh");
    pruneRecentTasks(storageKey, "company-1", new Set(["1"]));
    migrateRecentTasks(storageKey, "company-1");
    expect(readRecentTasks(storageKey, "company-1")).toEqual([]);
  });

  it("ignores conversation, archived, and hidden tasks consistently", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    recordRecentTask({ ...issue("chat"), conversationAgentId: "agent-1" }, "user-1", 100);
    recordRecentTask({ ...issue("archived"), archivedAt: new Date(50) }, "user-1", 100);
    recordRecentTask({ ...issue("hidden"), hiddenAt: new Date(50) }, "user-1", 100);
    recordRecentTask({ ...issue("visible"), hiddenAt: null }, "user-1", 100);

    expect(readRecentTasks(storageKey, "company-1").map((entry) => entry.id)).toEqual(["visible"]);
  });

  it("does not import legacy tasks that appear after an empty migration", () => {
    const storageKey = getRecentTasksStorageKey("company-1", "user-1");
    migrateRecentTasks(storageKey, "company-1");
    window.localStorage.setItem("paperclip.recentTasks:company-1:user-1", JSON.stringify([{ ...issue("1"), recordedAt: 1 }]));
    migrateRecentTasks(storageKey, "company-1");
    expect(readRecentTasks(storageKey, "company-1")).toEqual([]);
  });
});
