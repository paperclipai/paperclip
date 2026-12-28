import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { StatusIcon } from "@/components/StatusIcon";
import { useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { Link } from "@/lib/router";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { cn } from "@/lib/utils";
import { isTaskRunning } from "@paperclipai/shared";
import type { TaskChatLinkedTask } from "./task-chat-model";

const presentedTasks = new Set<string>();

export function MessageConnector({ direction, side = "left", continued = false }: {
  direction: "up" | "down";
  side?: "left" | "right";
  continued?: boolean;
}) {
  return (
    <span
      aria-hidden
      data-testid="message-connector"
      data-direction={direction}
      className={cn(
        "pointer-events-none absolute w-3 border-muted-foreground/50",
        side === "left" ? "left-1 border-l" : "right-4 border-r",
        direction === "up" ? "bottom-1/2 border-b" : "top-1/2 border-t",
        direction === "up"
          ? side === "left" ? "rounded-bl-xl" : "rounded-br-xl"
          : side === "left" ? "rounded-tl-xl" : "rounded-tr-xl",
        continued ? "h-10" : "h-3",
      )}
    />
  );
}

function RunningDots() {
  return <span className="typing-dots shrink-0" role="img" aria-label="Running"><span /><span /><span /></span>;
}

function TaskStatus({ task }: { task: TaskChatLinkedTask }) {
  return task.status ? <StatusIcon {...taskStatusIconProps({ status: task.status })} size="md" className="shrink-0" /> : null;
}

function taskPath(task: TaskChatLinkedTask) {
  return `/issues/${task.identifier ?? task.issueId}`;
}

function useEntrance(id: string, animate: boolean) {
  const [entering] = useState(() => animate && !presentedTasks.has(id));
  if (entering) presentedTasks.add(id);
  return entering;
}

function TaskLinkRow({ task, animateEntry = false, note, quicklookSide }: {
  task: TaskChatLinkedTask;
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
      <TaskStatus task={task} />
      <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
      {note ? <span className="shrink-0 text-xs">· {note}</span> : null}
      {isTaskRunning(task) ? <RunningDots /> : null}
    </Link>
  );
}

export function StartedTaskRows({ tasks, attached = true }: { tasks: readonly TaskChatLinkedTask[]; attached?: boolean }) {
  return (
    <ul className={cn("w-full min-w-0", attached && "-mt-1")} data-testid="started-task-rows">
      {tasks.map((task, index) => (
        <li key={task.id} className={cn("relative flex h-7 min-w-0 items-center", attached ? "pl-6" : "px-1")}>
          {attached ? <MessageConnector direction="up" continued={index > 0} /> : null}
          <TaskLinkRow task={task} quicklookSide="bottom" animateEntry={task.animateEntry}
            note={task.group === "waiting_on_you" ? task.groupReason : undefined} />
        </li>
      ))}
    </ul>
  );
}

export function ReportedTaskRows({ tasks }: { tasks: readonly TaskChatLinkedTask[] }) {
  return (
    <ul className="-mb-1 w-full min-w-0" data-testid="reported-task-rows">
      {tasks.map((task, index) => (
        <li key={task.id} className="relative flex h-7 min-w-0 items-center pl-6">
          <MessageConnector direction="down" continued={index < tasks.length - 1} />
          <TaskLinkRow task={task} quicklookSide="top" />
        </li>
      ))}
    </ul>
  );
}

export function FromTaskLine({ task }: { task: TaskChatLinkedTask }) {
  const opensBeside = useTaskPanelPeek()?.opensOnClick;
  return (
    <Link
      to={taskPath(task)}
      data-testid="from-task-line"
      className="group/from flex min-h-7 w-fit max-w-full min-w-0 items-center gap-1.5 rounded-sm px-1 text-sm text-muted-foreground no-underline hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="shrink-0">From</span>
      <TaskStatus task={task} />
      <span className={cn("truncate text-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
      <ChevronRight
        className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", opensBeside && "group-hover/from:translate-x-0.5")}
        aria-hidden
      />
    </Link>
  );
}
