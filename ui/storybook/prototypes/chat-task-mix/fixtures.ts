/**
 * Round two of the PAP-15454 design experiment. One thread that contains every
 * kind of thing an agent chat can show about work: task milestones, open
 * requests and closed requests. All ten variants render this same list.
 */

export type MixKind =
  | "task_suggested"
  | "task_created"
  | "task_moved"
  | "task_finished"
  | "request_open"
  | "request_resolved"
  | "request_closed";

/** How loud an item should be: it needs the viewer, it marks task progress, or it is history. */
export type MixWeight = "needs_you" | "milestone" | "receipt";

export type MixActor = "you" | "agent" | "system";

export type MixOutcome = "answered" | "reviewed" | "approved" | "closed";

export interface MixTask {
  id: string;
  identifier: string | null;
  title: string;
  short: string;
  status: "backlog" | "in_progress" | "in_review" | "done";
  statusLabel: string;
  assignee: string;
  /** Where the task came from; a direct task never gets a Created card today. */
  origin: "chat" | "direct" | "suggested";
}

export interface MixItem {
  id: string;
  kind: MixKind;
  weight: MixWeight;
  actor: MixActor;
  actorName: string;
  taskId: string;
  /** Short past-tense verb or state: "Created", "Answered", "Needs approval". */
  verb: string;
  /** The request title, or what happened to the task. */
  title: string;
  /** The shipped receipt headline, kept for the baseline. */
  label?: string;
  outcome?: MixOutcome;
  detail?: string;
  /** The task status this milestone produced, for the glyph at that moment. */
  statusAt?: "todo" | "in_review" | "done";
  /** Who raised the request. */
  askedBy?: string;
  /** Minutes before "now", for components that take a timestamp. */
  minutes: number;
  /** Present on items that need the viewer. */
  ask?: { prompt: string; primary: string; secondary?: string; options?: string[] };
  ago: string;
  clock: string;
}

export const MIX_TASKS: MixTask[] = [
  {
    id: "task-social",
    identifier: "PAP-15369",
    title: "Queue this week's social posts",
    short: "Social posts",
    status: "in_progress",
    statusLabel: "In progress",
    assignee: "Mayer",
    origin: "chat",
  },
  {
    id: "task-model",
    identifier: "PAP-15375",
    title: "Upgrade the default model for routines",
    short: "Model upgrade",
    status: "in_review",
    statusLabel: "In review",
    assignee: "CodexCoder",
    origin: "direct",
  },
  {
    id: "task-private",
    identifier: "PAP-15381",
    title: "Ship private visibility for routines",
    short: "Private routines",
    status: "done",
    statusLabel: "Done",
    assignee: "CodexCoder",
    origin: "chat",
  },
  {
    id: "task-audit",
    identifier: null,
    title: "Audit which routines should be Private",
    short: "Routine audit",
    status: "backlog",
    statusLabel: "Suggested",
    assignee: "Mayer",
    origin: "suggested",
  },
];

export const MIX_ITEMS: MixItem[] = [
  {
    id: "mix-1",
    statusAt: "todo", minutes: 243,
    kind: "task_created",
    weight: "milestone",
    actor: "agent",
    actorName: "Mayer",
    taskId: "task-social",
    verb: "Created",
    title: "By Mayer, from this chat",
    ago: "4h ago",
    clock: "9:42 AM",
  },
  {
    id: "mix-2",
    askedBy: "Mayer", minutes: 241,
    kind: "request_resolved",
    weight: "receipt",
    actor: "you",
    actorName: "You",
    taskId: "task-social",
    verb: "Answered",
    title: "Round 1: Social post follow-through rules",
    label: "Answers recorded",
    outcome: "answered",
    ago: "4h ago",
    clock: "9:44 AM",
  },
  {
    id: "mix-3",
    askedBy: "Mayer", minutes: 194,
    kind: "request_resolved",
    weight: "receipt",
    actor: "you",
    actorName: "You",
    taskId: "task-social",
    verb: "Reviewed",
    title: "Review 5 ready social posts",
    label: "3 approve, 2 hold",
    outcome: "reviewed",
    detail: "3 approve, 2 hold",
    ago: "3h ago",
    clock: "10:31 AM",
  },
  {
    id: "mix-4",
    askedBy: "CodexCoder", minutes: 181,
    kind: "request_resolved",
    weight: "receipt",
    actor: "you",
    actorName: "You",
    taskId: "task-model",
    verb: "Answered",
    title: "Approve model upgrade design for PR #27618?",
    label: "Answers recorded",
    outcome: "answered",
    ago: "3h ago",
    clock: "10:44 AM",
  },
  {
    id: "mix-5",
    statusAt: "in_review", minutes: 125,
    kind: "task_moved",
    weight: "milestone",
    actor: "agent",
    actorName: "CodexCoder",
    taskId: "task-model",
    verb: "In review",
    title: "Moved by CodexCoder",
    ago: "2h ago",
    clock: "11:40 AM",
  },
  {
    id: "mix-6",
    askedBy: "CodexCoder", minutes: 66,
    kind: "request_resolved",
    weight: "receipt",
    actor: "you",
    actorName: "You",
    taskId: "task-private",
    verb: "Approved",
    title: "Review requested",
    label: "Approved",
    outcome: "approved",
    ago: "1h ago",
    clock: "12:39 PM",
  },
  {
    id: "mix-7",
    statusAt: "done", minutes: 51,
    kind: "task_finished",
    weight: "milestone",
    actor: "agent",
    actorName: "CodexCoder",
    taskId: "task-private",
    verb: "Finished",
    title: "By CodexCoder",
    ago: "51m ago",
    clock: "12:54 PM",
  },
  {
    id: "mix-8",
    askedBy: "CodexCoder", minutes: 51,
    kind: "request_closed",
    weight: "receipt",
    actor: "system",
    actorName: "Paperclip",
    taskId: "task-private",
    verb: "Closed with task",
    title: "Review requested",
    label: "Closed with task",
    outcome: "closed",
    ago: "51m ago",
    clock: "12:54 PM",
  },
  {
    id: "mix-9",
    askedBy: "CodexCoder", minutes: 20,
    kind: "request_open",
    weight: "needs_you",
    actor: "agent",
    actorName: "CodexCoder",
    taskId: "task-model",
    verb: "Needs approval",
    title: "Merge PR #27618 into master?",
    ask: { prompt: "Merge PR #27618 into master?", primary: "Approve", secondary: "Request changes" },
    ago: "20m ago",
    clock: "1:25 PM",
  },
  {
    id: "mix-10",
    askedBy: "Mayer", minutes: 12,
    kind: "request_open",
    weight: "needs_you",
    actor: "agent",
    actorName: "Mayer",
    taskId: "task-social",
    verb: "Needs an answer",
    title: "Which held posts should I rewrite?",
    ask: {
      prompt: "Which held posts should I rewrite?",
      primary: "Answer",
      options: ["Both", "Only the launch post", "Drop them"],
    },
    ago: "12m ago",
    clock: "1:33 PM",
  },
  {
    id: "mix-11",
    askedBy: "Mayer", minutes: 5,
    kind: "task_suggested",
    weight: "needs_you",
    actor: "agent",
    actorName: "Mayer",
    taskId: "task-audit",
    verb: "Suggested task",
    title: "Audit which routines should be Private",
    ask: { prompt: "Create this task?", primary: "Create task", secondary: "Dismiss" },
    ago: "5m ago",
    clock: "1:40 PM",
  },
];

export const mixTask = (item: MixItem) => MIX_TASKS.find((task) => task.id === item.taskId)!;

export const itemsOf = (task: MixTask) => MIX_ITEMS.filter((item) => item.taskId === task.id);

export const byWeight = (weight: MixWeight) => MIX_ITEMS.filter((item) => item.weight === weight);

export const NEEDS_YOU = byWeight("needs_you");
export const MILESTONES = byWeight("milestone");
export const RECEIPTS = byWeight("receipt");
export const HISTORY = MIX_ITEMS.filter((item) => item.weight !== "needs_you");

export const openAskOf = (task: MixTask) => itemsOf(task).find((item) => item.weight === "needs_you") ?? null;
