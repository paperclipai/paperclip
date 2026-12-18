import type { ReactNode } from "react";
import { PanelRight } from "lucide-react";
import { StatusIcon } from "@/components/StatusIcon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { TASK_PANEL_PEEK_SHORTCUT, useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import {
  createIssueDetailPath,
  rememberIssueDetailLocationState,
  withIssueDetailHeaderSeed,
} from "@/lib/issueDetailBreadcrumb";
import { Link } from "@/lib/router";
import { carryTasksTabTo, taskPanelPathId, type TaskPanelBrowseTask } from "@/lib/task-panel-browse";
import { taskStatusIconProps, taskStatusLabel } from "@/lib/task-status-presentation";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";

export function TaskBrowseTag({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-sm border border-border px-1 text-xs leading-4 text-muted-foreground">
      {children}
    </span>
  );
}

/** Mono ID · assignee · last update: the facts a row or a hover card says about a task. */
export function TaskBrowseMeta({
  task,
  assigneeName,
  className,
  children,
}: {
  task: TaskPanelBrowseTask;
  assigneeName: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground", className)}>
      <span className="shrink-0 font-mono">{task.identifier ?? task.id.slice(0, 8)}</span>
      <span aria-hidden>·</span>
      <span className="min-w-0 truncate">{assigneeName}</span>
      <span aria-hidden>·</span>
      <time className="shrink-0 tabular-nums" dateTime={new Date(task.updatedAt).toISOString()}>
        {timeAgo(task.updatedAt)}
      </time>
      {children}
    </span>
  );
}

function PeekButton({ task }: { task: TaskPanelBrowseTask }) {
  const peek = useTaskPanelPeek();
  const taskRef = taskPanelPathId(task);
  if (!peek || peek.currentTaskRefs.includes(taskRef)) return null;
  const shown = peek.isOpen(taskRef);
  return (
    // A plain tooltip on purpose: the lazy one swaps its trigger for a new
    // element when the pointer presses it, and a press on a swapped element
    // never becomes a click.
    <Tooltip>
      <TooltipTrigger asChild>
        <button
        type="button"
        data-task-peek=""
        aria-label={`${shown ? "Show" : "Open"} ${task.identifier ?? task.title} in the side panel`}
        aria-pressed={shown}
        className={cn(
          "absolute right-1.5 top-1.5 z-10 flex size-6 shrink-0 items-center justify-center rounded-md opacity-0 outline-none transition-opacity duration-(--motion-duration-fast) ease-(--motion-ease-standard) hover:bg-background focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring active:translate-y-px group-hover/task-browse-row:opacity-100 pointer-coarse:opacity-100",
          shown ? "text-foreground opacity-100" : "text-muted-foreground hover:text-foreground",
        )}
        onClick={() => peek.open({ taskRef, title: task.title })}
      >
          <PanelRight className="size-4" aria-hidden />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" align="end" sideOffset={4} className="flex items-center gap-2">
        {shown ? "Showing in side panel" : "Open in side panel"}
        {shown ? null : <kbd className="font-sans opacity-70">{TASK_PANEL_PEEK_SHORTCUT}</kbd>}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * One task in a side panel list: its title on the first line, its ID, assignee
 * and last update on the second. The title opens the task on the page; the
 * button on the title's line (or Alt-click) opens it in the side panel instead.
 */
export function TaskBrowseRow({
  task,
  assigneeName,
  tags = [],
  issueLinkState,
}: {
  task: TaskPanelBrowseTask;
  assigneeName: string;
  tags?: readonly string[];
  issueLinkState?: unknown;
}) {
  const peek = useTaskPanelPeek();
  const pathId = taskPanelPathId(task);
  const detailState = withIssueDetailHeaderSeed(issueLinkState, task);
  const current = peek?.currentTaskRefs.includes(pathId) ?? false;
  return (
    <li
      data-slot="task-browse-row"
      aria-current={current ? "page" : undefined}
      className={cn(
        // No colour transition on the band: hover snaps, as on every other task row.
        "group/task-browse-row relative flex min-w-0 items-start gap-2.5 rounded-md px-2 py-2 focus-within:bg-accent/50 hover:bg-accent/50",
        current && "bg-foreground/5",
      )}
    >
      <StatusIcon {...taskStatusIconProps(task)} className="mt-0.5 shrink-0" />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <Link
          to={createIssueDetailPath(pathId)}
          state={detailState}
          disableIssueQuicklook
          onClickCapture={() => rememberIssueDetailLocationState(pathId, detailState)}
          onClick={() => carryTasksTabTo(pathId)}
          className={cn(
            "line-clamp-2 pr-8 text-pretty text-sm leading-5 text-inherit no-underline outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring",
            ANALYTICS_WORK_CONTENT_CLASS,
          )}
        >
          <span className="sr-only">{taskStatusLabel(task.displayStatus ?? task.status)}: </span>
          {task.title}
        </Link>
        <TaskBrowseMeta task={task} assigneeName={assigneeName}>
          {tags.map((tag) => (
            <TaskBrowseTag key={tag}>{tag}</TaskBrowseTag>
          ))}
          {current ? <TaskBrowseTag>Viewing</TaskBrowseTag> : null}
        </TaskBrowseMeta>
      </span>
      <PeekButton task={task} />
    </li>
  );
}

export function TaskBrowseRows<T extends TaskPanelBrowseTask>({
  items,
  ariaLabel,
  assigneeName,
  tagsFor,
  issueLinkState,
}: {
  items: readonly T[];
  ariaLabel: string;
  assigneeName: (task: T) => string;
  tagsFor?: (task: T) => readonly string[];
  issueLinkState?: unknown;
}) {
  return (
    <ul className="-mx-2 flex list-none flex-col gap-0.5 p-0" aria-label={ariaLabel}>
      {items.map((item) => (
        <TaskBrowseRow
          key={item.id}
          task={item}
          assigneeName={assigneeName(item)}
          tags={tagsFor?.(item)}
          issueLinkState={issueLinkState}
        />
      ))}
    </ul>
  );
}
