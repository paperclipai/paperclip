import { useId, useState } from "react";
import { ChevronRight, ListTodo } from "lucide-react";
import { StatusIcon } from "@/components/StatusIcon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { Link } from "@/lib/router";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { cn } from "@/lib/utils";
import { isTaskRunning } from "@paperclipai/shared";
import type { TaskChatLinkedTask } from "./task-chat-model";

const presentedTasks = new Set<string>();

export function MessageConnector({ direction, side = "left", through = false }: {
  direction: "up" | "down";
  side?: "left" | "right";
  through?: boolean;
}) {
  const elbow = direction === "up" ? "V6.25a8 8 0 0 0 8 8H18" : "V22.25a8 8 0 0 1 8-8H18";
  const start = direction === "up" ? 0 : 28;
  return (
    <svg
      aria-hidden
      data-testid="message-connector"
      data-direction={direction}
      viewBox="0 0 18 28"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      className={cn(
        "pointer-events-none absolute top-0 h-7 w-4.5 text-muted-foreground/50",
        side === "left" ? "left-1" : "right-4 -scale-x-100",
      )}
    >
      <path d={`M0.75 ${start}${elbow}${through ? "M0.75 0V28" : ""}`} />
    </svg>
  );
}

function RunningDots() {
  return <span className="typing-dots shrink-0" role="img" aria-label="Running"><span /><span /><span /></span>;
}

function TaskStatus({ task }: { task: TaskChatLinkedTask }) {
  return task.status ? <StatusIcon {...taskStatusIconProps({ ...task, status: task.status })} size="md" className="shrink-0" /> : null;
}

function taskPath(task: TaskChatLinkedTask) {
  return `/issues/${task.identifier ?? task.issueId}`;
}

function useEntrance(id: string, animate: boolean) {
  const [entering] = useState(() => animate && !presentedTasks.has(id));
  if (entering) presentedTasks.add(id);
  return entering;
}

function TaskLinkRow({ task, animateEntry = false, lead, note, quicklookSide }: {
  task: TaskChatLinkedTask;
  lead?: string;
  animateEntry?: boolean;
  note?: string;
  quicklookSide: "top" | "bottom";
}) {
  const entering = useEntrance(task.id, animateEntry);
  return (
    <Link
      to={taskPath(task)}
      data-testid="task-link-row"
      issueQuicklookSide={quicklookSide}
      className={cn(
        "inline-flex min-h-7 max-w-full min-w-0 items-center gap-1.5 rounded-sm text-sm text-muted-foreground no-underline transition-colors hover:text-foreground hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        entering && "tc-enter-bubble",
      )}
    >
      {lead ? <span className="shrink-0">{lead}</span> : null}
      <TaskStatus task={task} />
      <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
      {note ? <span className="shrink-0 text-xs">· {note}</span> : null}
      {isTaskRunning(task) ? <RunningDots /> : null}
    </Link>
  );
}

export function StartedTaskRows({ tasks, messaged = [], attached = true }: {
  tasks: readonly TaskChatLinkedTask[];
  messaged?: readonly TaskChatLinkedTask[];
  attached?: boolean;
}) {
  const rows = [...tasks.map((task) => ({ task, lead: undefined })), ...messaged.map((task) => ({ task, lead: "Sent to" }))];
  return (
    <ul className={cn("w-full min-w-0", attached && "-mt-1")} data-testid="started-task-rows">
      {rows.map(({ task, lead }, index) => (
        <li key={task.id} className={cn("relative flex h-7 min-w-0 items-center", attached ? "pl-6.5" : "px-1")}>
          {attached ? <MessageConnector direction="up" through={index < rows.length - 1} /> : null}
          <TaskLinkRow task={task} lead={lead} quicklookSide="bottom" animateEntry={task.animateEntry}
            note={task.group === "waiting_on_you" ? task.groupReason : undefined} />
        </li>
      ))}
    </ul>
  );
}

function TaskCountToggle({ tasks, expanded, listId, onToggle, from = false }: {
  tasks: readonly TaskChatLinkedTask[];
  expanded: boolean;
  listId: string;
  onToggle: () => void;
  from?: boolean;
}) {
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip open={expanded ? false : undefined}>
        <TooltipTrigger asChild>
          <button type="button" aria-expanded={expanded} aria-controls={listId} onClick={onToggle}
            data-testid="task-count-toggle"
            className={cn(
              "inline-flex h-7 w-fit items-center gap-1.5 whitespace-nowrap rounded-sm text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              from && "px-1",
            )}>
            {from ? <span>From</span> : null}
            <ListTodo className="size-4 shrink-0" aria-hidden />
            <span className={cn(from && "text-foreground")}>{tasks.length} tasks</span>
            <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" align="start" sideOffset={4} className="max-w-sm">
          <ul className={cn("text-left", ANALYTICS_WORK_CONTENT_CLASS)}>
            {tasks.map((task) => <li key={task.id} className="truncate">{task.title}</li>)}
          </ul>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function ReportedTaskRows({ tasks }: { tasks: readonly TaskChatLinkedTask[] }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const grouped = tasks.length > 1;
  return (
    <div className="w-full min-w-0" data-testid="reported-task-rows">
      {grouped ? (
        <div className="relative flex h-7 items-center pl-6.5">
          <MessageConnector direction="down" />
          <TaskCountToggle tasks={tasks} expanded={expanded} listId={listId} onToggle={() => setExpanded(!expanded)} />
        </div>
      ) : null}
      <ul id={listId} hidden={grouped && !expanded}>
        {grouped && !expanded ? null : tasks.map((task, index) => (
          <li key={task.id} className="relative flex h-7 min-w-0 items-center pl-6.5">
            <MessageConnector direction="down" through={grouped || index > 0} />
            <TaskLinkRow task={task} quicklookSide="top" />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function FromTaskLines({ tasks }: { tasks: readonly TaskChatLinkedTask[] }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (tasks.length < 2) return tasks[0] ? <FromTaskLine task={tasks[0]} /> : null;
  return (
    <div className="min-w-0" data-testid="from-task-lines">
      <TaskCountToggle from tasks={tasks} expanded={expanded} listId={listId} onToggle={() => setExpanded(!expanded)} />
      <ul id={listId} hidden={!expanded} className="pl-6">
        {expanded ? tasks.map((task) => (
          <li key={task.id} className="flex h-7 min-w-0 items-center"><TaskLinkRow task={task} quicklookSide="bottom" /></li>
        )) : null}
      </ul>
    </div>
  );
}

export function FromTaskLine({ task }: { task: TaskChatLinkedTask }) {
  const opensBeside = useTaskPanelPeek()?.opensOnClick;
  return (
    <Link
      to={taskPath(task)}
      data-testid="from-task-line"
      className="group/from flex h-7 w-fit max-w-full min-w-0 items-center gap-1.5 rounded-sm px-1 text-sm text-muted-foreground no-underline hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="shrink-0 whitespace-nowrap">From</span>
      <TaskStatus task={task} />
      <span className={cn("truncate text-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
      <ChevronRight
        className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", opensBeside && "group-hover/from:translate-x-0.5")}
        aria-hidden
      />
    </Link>
  );
}
