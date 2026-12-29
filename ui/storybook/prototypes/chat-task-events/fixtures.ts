import type { DecisionHistoryItem } from "@paperclipai/shared";

export type TaskEventKind = "answered" | "reviewed" | "approved" | "closed";

export interface ChatTask {
  id: string;
  identifier: string;
  title: string;
  status: "in_progress" | "in_review" | "done";
  statusLabel: string;
  assignee: string;
}

export interface ChatTaskEvent {
  id: string;
  kind: TaskEventKind;
  label: string;
  verb: string;
  detail: string | null;
  byViewer: boolean;
  request: string;
  taskId: string;
  ago: string;
  clock: string;
  resolvedAt: string;
}

export const CHAT_TASKS: ChatTask[] = [
  {
    id: "task-social",
    identifier: "PAP-15369",
    title: "Queue this week's social posts",
    status: "in_progress",
    statusLabel: "In progress",
    assignee: "Mayer",
  },
  {
    id: "task-model",
    identifier: "PAP-15375",
    title: "Upgrade the default model for routines",
    status: "in_review",
    statusLabel: "In review",
    assignee: "CodexCoder",
  },
  {
    id: "task-private",
    identifier: "PAP-15381",
    title: "Ship private visibility for routines",
    status: "done",
    statusLabel: "Done",
    assignee: "CodexCoder",
  },
];

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export const CHAT_TASK_EVENTS: ChatTaskEvent[] = [
  {
    id: "event-1",
    kind: "answered",
    label: "Answers recorded",
    verb: "Answered",
    detail: null,
    byViewer: true,
    request: "Round 1: Social post follow-through rules",
    taskId: "task-social",
    ago: "4h ago",
    clock: "9:52 AM",
    resolvedAt: minutesAgo(245),
  },
  {
    id: "event-2",
    kind: "reviewed",
    label: "3 approve, 2 hold",
    verb: "Reviewed",
    detail: "3 approve, 2 hold",
    byViewer: true,
    request: "Review 5 ready social posts",
    taskId: "task-social",
    ago: "3h ago",
    clock: "10:31 AM",
    resolvedAt: minutesAgo(193),
  },
  {
    id: "event-3",
    kind: "answered",
    label: "Answers recorded",
    verb: "Answered",
    detail: null,
    byViewer: true,
    request: "Approve model upgrade design for PR #27618?",
    taskId: "task-model",
    ago: "3h ago",
    clock: "10:44 AM",
    resolvedAt: minutesAgo(180),
  },
  {
    id: "event-4",
    kind: "approved",
    label: "Approved",
    verb: "Approved",
    detail: null,
    byViewer: true,
    request: "Review requested",
    taskId: "task-private",
    ago: "1h ago",
    clock: "12:38 PM",
    resolvedAt: minutesAgo(66),
  },
  {
    id: "event-5",
    kind: "closed",
    label: "Closed with task",
    verb: "Closed with task",
    detail: null,
    byViewer: false,
    request: "Review requested",
    taskId: "task-private",
    ago: "51m ago",
    clock: "12:53 PM",
    resolvedAt: minutesAgo(51),
  },
];

export const taskFor = (event: ChatTaskEvent) => CHAT_TASKS.find((task) => task.id === event.taskId)!;

export const eventsFor = (task: ChatTask) => CHAT_TASK_EVENTS.filter((event) => event.taskId === task.id);

export const latestEventFor = (task: ChatTask) => eventsFor(task).at(-1)!;

export function toDecisionReceipt(event: ChatTaskEvent): DecisionHistoryItem {
  const task = taskFor(event);
  return {
    id: `issue_thread_interaction:${event.id}`,
    sourceKind: "issue_thread_interaction",
    sourceId: event.id,
    issueId: task.id,
    issueIdentifier: task.identifier,
    issueTitle: task.title,
    agentId: "agent-mayer",
    agentName: "Mayer",
    projectId: null,
    projectName: null,
    title: event.request,
    outcome: event.kind === "approved" || event.kind === "closed" ? "accepted" : "answered",
    label: event.label,
    resolvedAt: event.resolvedAt,
    resolvedByUserId: event.byViewer ? "user-board" : null,
    resolvedByAgentId: null,
    href: `/PAP/issues/${task.identifier}#interaction-${event.id}`,
    target: null,
  } as DecisionHistoryItem;
}
