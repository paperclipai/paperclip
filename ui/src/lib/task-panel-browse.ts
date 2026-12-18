import type { Issue } from "@paperclipai/shared";

/** What the side panel's task lists read from a task, so full and compact tasks both fit. */
export type TaskPanelBrowseTask = Pick<
  Issue,
  "id" | "title" | "status" | "priority" | "parentId" | "assigneeAgentId" | "assigneeUserId" | "updatedAt"
> & {
  identifier?: string | null;
  displayStatus?: Issue["displayStatus"];
  externalConversationState?: Issue["externalConversationState"];
  blockerAttention?: Issue["blockerAttention"];
  projectId?: string | null;
  project?: Issue["project"];
};

/** The order the status filter chips and the subtask summary read in. */
export const TASK_PANEL_STATUS_ORDER = [
  "in_progress",
  "monitoring",
  "in_review",
  "blocked",
  "todo",
  "backlog",
  "done",
  "cancelled",
] as const;

const STATUS_PHRASE: Record<string, string> = {
  in_progress: "in progress",
  monitoring: "monitoring",
  in_review: "in review",
  blocked: "blocked",
  todo: "to do",
  backlog: "in backlog",
  done: "done",
  cancelled: "cancelled",
};

const IDLE_STATUSES = new Set(["todo", "backlog", "cancelled"]);

export type TaskPanelMeterState = "done" | "active" | "idle";

/** A meter segment is solid only when its subtask is done, so the bar never overstates progress. */
export function taskPanelMeterState(status: string): TaskPanelMeterState {
  if (status === "done") return "done";
  return IDLE_STATUSES.has(status) ? "idle" : "active";
}

export function taskPanelPathId(task: Pick<TaskPanelBrowseTask, "id" | "identifier">): string {
  return task.identifier ?? task.id;
}

export function countTasksByStatus(tasks: readonly Pick<TaskPanelBrowseTask, "status">[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
  return counts;
}

/** "3 in progress, 1 to do": the subtasks that are not done yet, most active first. */
export function summarizeOpenSubtasks(tasks: readonly Pick<TaskPanelBrowseTask, "status">[]): string {
  const counts = countTasksByStatus(tasks);
  const known = new Set<string>(TASK_PANEL_STATUS_ORDER);
  const ordered = [
    ...TASK_PANEL_STATUS_ORDER,
    ...[...counts.keys()].filter((status) => !known.has(status)).sort(),
  ];
  const open = ordered
    .filter((status) => status !== "done" && counts.has(status))
    .map((status) => `${counts.get(status)} ${STATUS_PHRASE[status] ?? status.replace(/_/g, " ")}`);
  return open.length > 0 ? open.join(", ") : "All complete";
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export type TaskPanelRecency = "Last hour" | "Earlier today" | "Yesterday" | "Earlier";

export function taskPanelRecency(updatedAt: Date | string, now: number): TaskPanelRecency {
  const updated = new Date(updatedAt);
  if (now - updated.getTime() < 3_600_000) return "Last hour";
  const days = Math.round((startOfDay(new Date(now)) - startOfDay(updated)) / 86_400_000);
  if (days <= 0) return "Earlier today";
  if (days === 1) return "Yesterday";
  return "Earlier";
}

/** Groups a newest-first list under recency headings without reordering it. */
export function groupTasksByRecency<T extends Pick<TaskPanelBrowseTask, "updatedAt">>(
  tasks: readonly T[],
  now: number = Date.now(),
): { label: TaskPanelRecency; items: T[] }[] {
  const groups: { label: TaskPanelRecency; items: T[] }[] = [];
  for (const task of tasks) {
    const label = taskPanelRecency(task.updatedAt, now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(task);
    else groups.push({ label, items: [task] });
  }
  return groups;
}

/** Every term must match the title, the ID, the status or the assignee. */
export function searchPanelTasks<T extends TaskPanelBrowseTask>(
  tasks: readonly T[],
  query: string,
  assigneeName: (task: T) => string,
): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...tasks];
  return tasks.filter((task) => {
    const haystack = [task.title, task.identifier ?? "", task.status.replace(/_/g, " "), assigneeName(task)]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** The All tasks list keeps its state for the session, so it reads the same on the next task. */
export interface TaskPanelBrowseState {
  allOpen: boolean;
  query: string;
  statuses: string[];
}

const EMPTY_BROWSE_STATE: TaskPanelBrowseState = { allOpen: false, query: "", statuses: [] };
const browseStates = new Map<string, TaskPanelBrowseState>();

export function readTaskPanelBrowseState(companyId: string): TaskPanelBrowseState {
  return browseStates.get(companyId) ?? EMPTY_BROWSE_STATE;
}

export function writeTaskPanelBrowseState(companyId: string, state: TaskPanelBrowseState): void {
  browseStates.set(companyId, state);
}

const CARRY_WINDOW_MS = 10_000;
let carriedTasksTab: { taskRef: string; at: number } | null = null;

/**
 * Opening a task from the panel's list navigates the page to it. That task's
 * panel then opens on its Tasks tab, so the list being browsed stays in view
 * instead of giving way to the task's own saved tabs. The carry names its
 * destination and lapses on its own, so no other task picks it up.
 */
export function carryTasksTabTo(taskRef: string): void {
  carriedTasksTab = { taskRef, at: Date.now() };
}

export function isTasksTabCarriedTo(task: { id: string; identifier?: string | null }): boolean {
  if (!carriedTasksTab || Date.now() - carriedTasksTab.at >= CARRY_WINDOW_MS) return false;
  return carriedTasksTab.taskRef === task.id || carriedTasksTab.taskRef === task.identifier;
}

export function resetTaskPanelBrowseForTests(): void {
  browseStates.clear();
  carriedTasksTab = null;
}
