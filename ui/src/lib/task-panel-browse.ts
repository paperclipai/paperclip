import { deriveTaskGroup, type Issue, type TaskGroup, type TaskGroupState } from "@paperclipai/shared";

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

export type RelatedTaskGroupInput = Pick<
  Issue,
  | "status"
  | "displayStatus"
  | "taskGroup"
  | "activeRun"
  | "activeRecoveryAction"
  | "scheduledRetry"
  | "executionPolicy"
  | "executionState"
  | "monitorNextCheckAt"
  | "executionRunId"
  | "checkoutRunId"
  | "assigneeAgentId"
  | "assigneeUserId"
  | "blockedBy"
  | "blockerAttention"
  | "liveDescendantCount"
  | "runningDescendantCount"
  | "startedAt"
>;

export function classifyRelatedTaskGroup(
  task: RelatedTaskGroupInput,
  viewerUserId?: string | null,
): TaskGroup {
  if (task.taskGroup) return task.taskGroup;
  const openBlockers = (task.blockedBy ?? [])
    .filter((blocker) => blocker.status !== "done")
    .map((blocker) => ({
      identifier: blocker.identifier ?? null,
      cancelled: blocker.status === "cancelled",
    }));

  const runStatus = task.activeRun?.status;
  const run = runStatus === "running" || runStatus === "queued" ? runStatus : null;

  const recovery = task.activeRecoveryAction;
  const recoveryActive = recovery?.status === "active" || recovery?.status === "escalated";
  const stopped =
    (recoveryActive && recovery?.ownerType === "board") ||
    task.blockerAttention?.state === "needs_attention" ||
    task.blockerAttention?.state === "stalled";
  const retrying = Boolean(task.scheduledRetry) || (recoveryActive && recovery?.ownerType !== "board");

  const hasScheduledMonitor =
    (task.executionPolicy?.monitor != null &&
      (task.executionState?.monitor?.status ?? "scheduled") === "scheduled" &&
      task.monitorNextCheckAt != null) ||
    (task.status === "in_progress" && task.displayStatus === "monitoring");
  const nextCheckAt = hasScheduledMonitor
    ? task.monitorNextCheckAt != null
      ? new Date(task.monitorNextCheckAt).toISOString()
      : "monitoring"
    : null;

  const agentReview =
    task.executionState?.status === "pending" &&
    task.executionState.currentParticipant?.type === "agent";

  const assignee = task.assigneeUserId
    ? viewerUserId && task.assigneeUserId === viewerUserId
      ? "viewer"
      : "other_person"
    : task.assigneeAgentId
      ? "agent"
      : null;

  const subtasks: TaskGroupState[] = [];
  if ((task.runningDescendantCount ?? 0) > 0) {
    subtasks.push({ group: "working", reason: "A subtask is running" });
  } else if ((task.liveDescendantCount ?? 0) > 0) {
    subtasks.push({ group: "working", reason: "Waits for a subtask" });
  }

  const { group } = deriveTaskGroup(
    {
      status: task.status,
      request: null,
      run,
      stopped,
      retrying,
      nextCheckAt,
      agentReview,
      openBlockers,
      assignee,
      everRan: Boolean(
        task.startedAt ||
          task.activeRun ||
          task.executionRunId ||
          task.checkoutRunId ||
          task.status === "in_progress" ||
          task.status === "in_review" ||
          task.status === "blocked",
      ),
    },
    subtasks,
  );
  return group;
}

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

export function taskPanelMeterState(status: string): TaskPanelMeterState {
  if (status === "done") return "done";
  return IDLE_STATUSES.has(status) ? "idle" : "active";
}

export function taskPanelPathId(task: Pick<TaskPanelBrowseTask, "id" | "identifier">): string {
  return task.identifier ?? task.id;
}

type TaskPanelStatusSource = Pick<TaskPanelBrowseTask, "status" | "displayStatus">;

export function taskPanelVisibleStatus(task: TaskPanelStatusSource): string {
  return task.status === "in_progress" ? task.displayStatus ?? task.status : task.status;
}

export function countTasksByStatus(tasks: readonly TaskPanelStatusSource[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    const status = taskPanelVisibleStatus(task);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return counts;
}

export function summarizeOpenSubtasks(tasks: readonly TaskPanelStatusSource[]): string {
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

export interface TaskPanelSearchEntry<T extends TaskPanelBrowseTask> {
  task: T;
  status: string;
  text: string;
}

export function buildPanelTaskSearchIndex<T extends TaskPanelBrowseTask>(
  tasks: readonly T[],
  assigneeName: (task: T) => string,
): TaskPanelSearchEntry<T>[] {
  return tasks.map((task) => {
    const status = taskPanelVisibleStatus(task);
    return {
      task,
      status,
      text: [task.title, task.identifier ?? "", status.replace(/_/g, " "), assigneeName(task)].join(" ").toLowerCase(),
    };
  });
}

export function searchPanelTaskIndex<T extends TaskPanelBrowseTask>(
  index: readonly TaskPanelSearchEntry<T>[],
  query: string,
): readonly TaskPanelSearchEntry<T>[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return index;
  return index.filter((entry) => terms.every((term) => entry.text.includes(term)));
}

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

export function resetTaskPanelBrowseForTests(): void {
  browseStates.clear();
}
