import { useMemo, useState, type CSSProperties } from "react";
import type { Issue, Project } from "@paperclipai/shared";
import { ArrowUpRight, ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { StatusIcon } from "@/components/StatusIcon";
import { IssueCreatedFromNote } from "@/components/task-detail/IssueCreatedFromNote";
import { RelationNavigationList, resolveTaskDetailSubtaskState } from "@/components/task-detail/TaskDetailRelationsPanel";
import { TaskGroup } from "@/components/task-detail/TaskDetailTasksPanel";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { TASK_PANEL_ALL_TASKS_LIMIT, useTaskPanelAllTasks } from "@/hooks/useTaskPanelAllTasks";
import { useTaskPanelPeople } from "@/hooks/useTaskPanelPeople";
import { issueStatusOrder } from "@/lib/issue-filters";
import { Link } from "@/lib/router";
import {
  buildPanelTaskSearchIndex,
  groupTasksByRecency,
  readTaskPanelBrowseState,
  searchPanelTaskIndex,
  summarizeOpenSubtasks,
  taskPanelMeterState,
  taskPanelVisibleStatus,
  TASK_PANEL_STATUS_ORDER,
  writeTaskPanelBrowseState,
  type TaskPanelBrowseState,
  type TaskPanelBrowseTask,
} from "@/lib/task-panel-browse";
import { taskStatusLabel } from "@/lib/task-status-presentation";
import { cn, projectRouteRef } from "@/lib/utils";
import { TaskBrowseRows } from "./TaskBrowseRow";

type AssigneeName = (task: TaskPanelBrowseTask) => string;

function Subtasks({
  parent,
  items,
  assigneeName,
  issueLinkState,
}: {
  parent: Pick<Issue, "id" | "identifier">;
  items: Issue[];
  assigneeName: AssigneeName;
  issueLinkState?: unknown;
}) {
  const { nextAction, rootBlocker, remainingItems } = resolveTaskDetailSubtaskState(items);
  const ordered = nextAction ? [nextAction, ...remainingItems] : remainingItems;
  const completed = items.filter((item) => item.status === "done").length;
  const summary = summarizeOpenSubtasks(items);
  return (
    <section className="flex flex-col gap-3" aria-label="Subtasks">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">Subtasks</h2>
        {parent.identifier ? (
          <span className="font-mono text-xs text-muted-foreground">{parent.identifier}</span>
        ) : null}
      </div>
      <div className="flex flex-col gap-2">
        <div
          className="flex gap-0.5"
          role="progressbar"
          aria-label="Subtask completion"
          aria-valuemin={0}
          aria-valuemax={items.length}
          aria-valuenow={completed}
          aria-valuetext={`${completed} of ${items.length} complete. ${summary}.`}
        >
          {ordered.map((item) => (
            <span
              key={item.id}
              data-state={taskPanelMeterState(taskPanelVisibleStatus(item))}
              className="task-browse-meter-segment h-1.5 flex-1 rounded-full"
              style={{ "--task-browse-segment-color": `var(--status-task-icon-${taskPanelVisibleStatus(item)}, var(--muted-foreground))` } as CSSProperties}
            />
          ))}
        </div>
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">{summary}</span>
          <span className="shrink-0 tabular-nums">
            {completed} of {items.length} complete
          </span>
        </div>
      </div>
      {rootBlocker ? (
        <section className="flex flex-col gap-1.5" aria-labelledby="task-root-blocker-heading">
          <h3 id="task-root-blocker-heading" className="text-xs font-medium text-muted-foreground">
            Root blocker
          </h3>
          <div className="-mx-2">
            <RelationNavigationList items={[rootBlocker]} emptyMessage="" ariaLabel="Root blocker" issueLinkState={issueLinkState} />
          </div>
        </section>
      ) : null}
      <TaskBrowseRows
        items={ordered}
        ariaLabel="Subtasks"
        assigneeName={assigneeName}
        issueLinkState={issueLinkState}
        tagsFor={(item) => (item.id === nextAction?.id ? [item.status === "blocked" ? "Blocked" : "Next"] : [])}
      />
    </section>
  );
}

function AllTasksHeader({ open, count, onToggle }: { open: boolean; count: string | null; onToggle: () => void }) {
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <h2 className="-mx-2 text-sm">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="font-medium">All tasks</span>
        {count ? <span className="tabular-nums text-muted-foreground">({count})</span> : null}
        <Chevron className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
    </h2>
  );
}

function StatusChip({ status, count, active, onToggle }: { status: string; count: number; active: boolean; onToggle: () => void }) {
  const label = taskStatusLabel(status);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
        type="button"
        aria-pressed={active}
        aria-label={`${label}, ${count} ${count === 1 ? "task" : "tasks"}`}
        disabled={count === 0 && !active}
        onClick={onToggle}
        className={cn(
          "flex h-6 shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring active:translate-y-px disabled:opacity-40",
          active
            ? "border-foreground/50 bg-accent text-foreground"
            : "border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground",
        )}
      >
          <StatusIcon status={status} size="sm" />
          {count}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>{label}</TooltipContent>
    </Tooltip>
  );
}

function AllTasks({
  companyId,
  parentId,
  state,
  onStateChange,
  assigneeName,
  issueLinkState,
}: {
  companyId: string;
  parentId: string;
  state: TaskPanelBrowseState;
  onStateChange: (next: TaskPanelBrowseState) => void;
  assigneeName: AssigneeName;
  issueLinkState?: unknown;
}) {
  const tasksQuery = useTaskPanelAllTasks(companyId);
  const tasksView = useQueryView(tasksQuery);
  const tasks = tasksQuery.data;
  const total = tasks ? `${tasks.length}${tasks.length >= TASK_PANEL_ALL_TASKS_LIMIT ? "+" : ""}` : null;
  const index = useMemo(() => buildPanelTaskSearchIndex(tasks ?? [], assigneeName), [tasks, assigneeName]);
  const present = useMemo(() => {
    const statuses = new Set(index.map((entry) => entry.status));
    return TASK_PANEL_STATUS_ORDER.filter((status) => statuses.has(status));
  }, [index]);
  const searched = useMemo(() => searchPanelTaskIndex(index, state.query), [index, state.query]);
  const counts = useMemo(() => {
    const byStatus = new Map<string, number>();
    for (const entry of searched) byStatus.set(entry.status, (byStatus.get(entry.status) ?? 0) + 1);
    return byStatus;
  }, [searched]);
  const shown = useMemo(() => {
    const selected = new Set(state.statuses);
    return (selected.size > 0 ? searched.filter((entry) => selected.has(entry.status)) : searched).map((entry) => entry.task);
  }, [searched, state.statuses]);
  const groups = useMemo(() => groupTasksByRecency(shown), [shown]);
  const toggleOpen = () => onStateChange({ ...state, allOpen: !state.allOpen });

  if (!state.allOpen) return <AllTasksHeader open={false} count={total} onToggle={toggleOpen} />;

  const dirty = state.query.trim().length > 0 || state.statuses.length > 0;
  const clear = () => onStateChange({ ...state, query: "", statuses: [] });
  const toggleStatus = (status: string) =>
    onStateChange({
      ...state,
      statuses: state.statuses.includes(status)
        ? state.statuses.filter((entry) => entry !== status)
        : [...state.statuses, status],
    });

  return (
    <section className="flex flex-col" aria-label="All tasks">
      <AllTasksHeader open count={dirty && total ? `${shown.length} of ${total}` : total} onToggle={toggleOpen} />
      <div className="sticky -top-4 z-20 -mx-4 flex flex-col gap-1.5 bg-card px-4 pt-2 pb-1 after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-3 after:bg-linear-to-b after:from-card after:to-transparent">
        <label className="flex h-8 items-center gap-2 rounded-md border border-border bg-background px-2 focus-within:border-ring">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            value={state.query}
            onChange={(event) => onStateChange({ ...state, query: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Escape" && dirty) {
                event.stopPropagation();
                clear();
              }
            }}
            placeholder="Filter by title, ID or assignee"
            aria-label="Filter tasks"
            className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </label>
        <div className="flex h-6 items-center gap-1" role="group" aria-label="Filter by status">
          {present.map((status) => (
            <StatusChip
              key={status}
              status={status}
              count={counts.get(status) ?? 0}
              active={state.statuses.includes(status)}
              onToggle={() => toggleStatus(status)}
            />
          ))}
          {dirty ? (
            <Button type="button" variant="ghost" size="xs" className="ml-auto text-muted-foreground" onClick={clear}>
              <X aria-hidden />
              Clear
            </Button>
          ) : null}
        </div>
      </div>
      {!tasks ? (
        tasksView.kind === "error" ? (
          <QueryErrorState error={tasksView.error} action="load tasks" onRetry={tasksView.retry} retrying={tasksView.isFetching} className="pt-4" />
        ) : (
          <p role="status" className="pt-4 text-sm text-muted-foreground">Loading tasks…</p>
        )
      ) : shown.length > 0 ? (
        groups.map((group) => (
          <section key={group.label} className="flex flex-col gap-1 pt-3 first-of-type:pt-2">
            <h3 className="text-xs font-medium text-muted-foreground">{group.label}</h3>
            <TaskBrowseRows
              items={group.items}
              ariaLabel={`Tasks updated ${group.label.toLowerCase()}`}
              assigneeName={assigneeName}
              issueLinkState={issueLinkState}
              tagsFor={(item) => (item.parentId === parentId ? ["Subtask"] : [])}
            />
          </section>
        ))
      ) : dirty ? (
        <div className="flex flex-col items-center gap-3 py-10 text-center text-sm text-muted-foreground">
          <p className="text-pretty">No tasks match this filter. Press Esc in the filter box, or clear it here.</p>
          <Button type="button" variant="outline" size="xs" onClick={clear}>
            Clear filter
          </Button>
        </div>
      ) : (
        <p className="py-10 text-center text-sm text-muted-foreground">No tasks yet.</p>
      )}
      <Link
        to="/issues"
        className="mt-3 flex w-fit items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        {tasks && tasks.length >= TASK_PANEL_ALL_TASKS_LIMIT ? "Open the Tasks page for older tasks" : "Open the Tasks page"}
        <ArrowUpRight className="size-3" aria-hidden />
      </Link>
    </section>
  );
}

export interface TaskPanelIndexProps {
  task: Pick<Issue, "id" | "identifier" | "companyId">;
  ancestors?: NonNullable<Issue["ancestors"]>;
  createdFrom?: Issue["createdFrom"];
  subtasks: Issue[];
  createdTasks: Issue[];
  projects: Project[];
  isLoading?: boolean;
  hasError?: boolean;
  onRetry?: () => void;
  issueLinkState?: unknown;
}

function sortTasks(items: Issue[]) {
  return [...new Map(items.map((item) => [item.id, item])).values()].sort(
    (a, b) => issueStatusOrder.indexOf(a.status) - issueStatusOrder.indexOf(b.status),
  );
}

export function TaskPanelIndex({
  task,
  ancestors = [],
  createdFrom = null,
  subtasks,
  createdTasks,
  projects,
  isLoading,
  hasError,
  onRetry,
  issueLinkState,
}: TaskPanelIndexProps) {
  const { assigneeName } = useTaskPanelPeople(task.companyId);
  const [browse, setBrowse] = useState(() => readTaskPanelBrowseState(task.companyId));
  const updateBrowse = (next: TaskPanelBrowseState) => {
    writeTaskPanelBrowseState(task.companyId, next);
    setBrowse(next);
  };

  const visibleAncestors = ancestors.filter((item) => item.id !== createdFrom?.issue.id);
  const sortedSubtasks = sortTasks(subtasks);
  const displayedTaskIds = new Set([
    ...(createdFrom ? [createdFrom.issue.id] : []),
    ...ancestors.map((item) => item.id),
    ...sortedSubtasks.map((item) => item.id),
  ]);
  const { rootBlocker } = resolveTaskDetailSubtaskState(sortedSubtasks);
  if (rootBlocker) displayedTaskIds.add(rootBlocker.id);
  const projectsById = new Map(projects.map((project) => [project.id, project]));
  const groups = new Map<string, { name: string; path?: string; tasks: Issue[] }>();
  for (const item of sortTasks(createdTasks)) {
    if (displayedTaskIds.has(item.id)) continue;
    const key = item.projectId ?? "no-project";
    const project = item.projectId ? projectsById.get(item.projectId) ?? item.project : null;
    const group = groups.get(key) ?? {
      name: project?.name ?? (item.projectId ? "Project" : "No project"),
      path: item.projectId ? `/projects/${projectRouteRef(project ?? { id: item.projectId })}/issues` : undefined,
      tasks: [],
    };
    group.tasks.push(item);
    groups.set(key, group);
  }

  return (
    <section className="flex flex-col gap-6" aria-label="Tasks">
      {createdFrom && (
        <TaskGroup name="Created from">
          <IssueCreatedFromNote createdFrom={createdFrom} issueLinkState={issueLinkState} className="text-sm" />
        </TaskGroup>
      )}
      {visibleAncestors.length > 0 && (
        <TaskGroup name="Ancestors">
          <div className="-mx-2">
            <RelationNavigationList
              items={[...visibleAncestors].reverse()}
              emptyMessage=""
              ariaLabel="Ancestor tasks, root to parent"
              issueLinkState={issueLinkState}
            />
          </div>
        </TaskGroup>
      )}
      {sortedSubtasks.length > 0 && (
        <Subtasks parent={task} items={sortedSubtasks} assigneeName={assigneeName} issueLinkState={issueLinkState} />
      )}
      {[...groups.entries()].sort(([, a], [, b]) => a.name.localeCompare(b.name)).map(([id, group]) => (
        <TaskGroup key={id} name={group.name} projectPath={group.path}>
          <TaskBrowseRows items={group.tasks} ariaLabel={`${group.name} tasks`} assigneeName={assigneeName} issueLinkState={issueLinkState} />
        </TaskGroup>
      ))}
      {isLoading && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
      {hasError && (
        <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <span>Could not load all related tasks.</span>
          {onRetry && <Button variant="ghost" size="sm" onClick={onRetry}>Retry</Button>}
        </div>
      )}
      <AllTasks
        companyId={task.companyId}
        parentId={task.id}
        state={browse}
        onStateChange={updateBrowse}
        assigneeName={assigneeName}
        issueLinkState={issueLinkState}
      />
    </section>
  );
}
