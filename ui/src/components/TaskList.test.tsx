// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { createIssue } from "../../storybook/fixtures/paperclipData";
import { useTaskListCollection } from "@/hooks/useTaskListCollection";
import { taskListViewStorageKey } from "@/lib/task-list-views";
import { TaskList, type TaskListItem } from "./TaskList";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// "Created by me" loads one 1,000-task page (CoordinatorTasks `createdByMePageSize`).
const TASKS = 1000;
// The row budget mounts the first 100 rows of a view; the rest wait for "Show more".
const ROW_LIMIT = 100;
// A filter change renders the list twice (filters, then the expansion reset).
const ROW_RENDER_LIMIT = 2 * ROW_LIMIT;
// Every `issue.id` read in the collection and list counts. The linear passes
// read each id about 14 times; one hidden inner scan reads it 1,000 times.
const ID_READ_LIMIT = 30 * TASKS;

let rowRenders = 0;
let idReads = 0;
vi.mock("./IssueRow", () => ({
  IssueRow: ({ issue }: { issue: Issue }) => {
    if (++rowRenders > ROW_RENDER_LIMIT) throw new Error(`rendered task rows more than ${ROW_RENDER_LIMIT} times`);
    return <div data-task-row>{issue.identifier}</div>;
  },
}));

/** A user's own tasks: every status, one in five a subtask of an earlier task, newest first. */
function createdByMeTasks(): TaskListItem[] {
  const statuses = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"] as const;
  return Array.from({ length: TASKS }, (_, index) => {
    const id = `task-${index}`;
    const issue = createIssue({
      companyId: "company", identifier: `PAP-${TASKS - index}`, title: `Task ${index}`,
      status: statuses[index % statuses.length], parentId: index % 5 === 4 ? `task-${index - 4}` : null,
      createdByUserId: "board-user", createdByAgentId: null,
      createdAt: new Date(Date.UTC(2026, 11, 1) - index * 60_000), updatedAt: new Date(Date.UTC(2026, 11, 1) - index * 7_000),
    });
    Object.defineProperty(issue, "id", {
      enumerable: true,
      get() {
        if (++idReads > ID_READ_LIMIT) throw new Error(`read task ids more than ${ID_READ_LIMIT} times`);
        return id;
      },
    });
    return { issue, createdBy: "Board user" };
  });
}

type CollectionOptions = Parameters<typeof useTaskListCollection>[0];
let collection: ReturnType<typeof useTaskListCollection>;
function CreatedByMeList(props: CollectionOptions) {
  collection = useTaskListCollection(props);
  return <TaskList items={collection.visibleItems} allItems={collection.companyItems} collapsedIds={collection.collapsedIds}
    onCollapsedIdsChange={collection.setCollapsedIds} sort={{ column: "created", direction: "descending" }} onSortChange={() => {}} />;
}

let root: Root;
let host: HTMLDivElement;
const items = createdByMeTasks();
function measure(run: () => void) {
  rowRenders = 0;
  idReads = 0;
  act(run);
  return { rows: host.querySelectorAll("[data-task-row]").length, rowRenders, idReads };
}
beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); localStorage.clear(); });

describe("TaskList at the Created by me page size", () => {
  it("keeps work bounded for 1,000 tasks, with and without a status filter", () => {
    const first = measure(() => root.render(<CreatedByMeList items={items} companyId="company" userId="board-user"
      viewStorageKey={taskListViewStorageKey("created-by-me-size", "board-user")} view="all" searchMode="server" initialFilters={{ statuses: [] }} />));
    expect(collection.companyItems).toHaveLength(TASKS);
    expect(first.rows).toBe(ROW_LIMIT);
    expect(first.rowRenders).toBe(ROW_LIMIT);
    expect(host.textContent).toContain(`Rendering ${ROW_LIMIT} of ${TASKS} tasks`);
    // Newest first: the list opens on the most recently created task.
    expect(host.querySelector("[data-task-row]")?.textContent).toBe(`PAP-${TASKS}`);

    // The view keeps its status filter; filtering re-renders the same bounded work.
    const filtered = measure(() => collection.updateFilters({ statuses: ["done"] }));
    expect(collection.matchingItems.length).toBeGreaterThan(0);
    expect(collection.matchingItems.every(item => item.issue.status === "done")).toBe(true);
    expect(filtered.rows).toBe(ROW_LIMIT);
  });
});
