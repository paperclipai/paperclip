import { useMemo, useState } from "react";
import { TASK_GROUPS, TASK_GROUP_LABELS, type Issue, type Project, type TaskGroup } from "@paperclipai/shared";
import { ChevronRight } from "lucide-react";
import { IssueCreatedFromNote } from "@/components/task-detail/IssueCreatedFromNote";
import { RelationNavigationList } from "@/components/task-detail/TaskDetailRelationsPanel";
import { TaskGroup as RelatedTaskSection } from "@/components/task-detail/TaskDetailTasksPanel";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useTaskPanelPeople } from "@/hooks/useTaskPanelPeople";
import {
  buildPanelTaskSearchIndex,
  classifyRelatedTaskGroup,
  searchPanelTaskIndex,
  type TaskPanelBrowseTask,
} from "@/lib/task-panel-browse";
import { TaskBrowseRows } from "./TaskBrowseRow";

type AssigneeName = (task: TaskPanelBrowseTask) => string;

const COLLAPSED_GROUPS: ReadonlySet<TaskGroup> = new Set(["not_started", "resolved"]);
const EMPTY_ANCESTORS: NonNullable<Issue["ancestors"]> = [];

function StatusGroupSection({
  group,
  tasks,
  searching,
  assigneeName,
  issueLinkState,
}: {
  group: TaskGroup;
  tasks: Issue[];
  searching: boolean;
  assigneeName: AssigneeName;
  issueLinkState?: unknown;
}) {
  const [open, setOpen] = useState(!COLLAPSED_GROUPS.has(group));
  const label = TASK_GROUP_LABELS[group];

  return (
    <Collapsible open={open || searching} onOpenChange={setOpen} data-testid={`task-panel-group-${group}`}>
      <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{label}</span>
          <span className="font-normal tabular-nums">{tasks.length}</span>
        </span>
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none"
          aria-hidden
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-0.5">
        <TaskBrowseRows
          items={tasks}
          ariaLabel={`${label} tasks`}
          assigneeName={assigneeName}
          issueLinkState={issueLinkState}
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

export interface TaskPanelIndexProps {
  task: Pick<Issue, "id" | "identifier" | "companyId">;
  ancestors?: NonNullable<Issue["ancestors"]>;
  createdFrom?: Issue["createdFrom"];
  subtasks: Issue[];
  createdTasks: Issue[];
  projects?: Project[];
  viewerUserId?: string | null;
  isLoading?: boolean;
  hasError?: boolean;
  onRetry?: () => void;
  issueLinkState?: unknown;
}

export function TaskPanelIndex({
  task,
  ancestors = EMPTY_ANCESTORS,
  createdFrom = null,
  subtasks,
  createdTasks,
  viewerUserId = null,
  isLoading,
  hasError,
  onRetry,
  issueLinkState,
}: TaskPanelIndexProps) {
  const { assigneeName } = useTaskPanelPeople(task.companyId);
  const [query, setQuery] = useState("");
  const needle = query.trim();

  const visibleAncestors = useMemo(
    () => ancestors.filter((item) => item.id !== createdFrom?.issue.id),
    [ancestors, createdFrom?.issue.id],
  );

  const relatedTasks = useMemo(() => {
    const excludedIds = new Set<string>([
      task.id,
      ...(createdFrom ? [createdFrom.issue.id] : []),
      ...ancestors.map((item) => item.id),
    ]);
    const unique = new Map<string, Issue>();
    for (const item of [...subtasks, ...createdTasks]) {
      if (excludedIds.has(item.id) || unique.has(item.id)) continue;
      unique.set(item.id, item);
    }
    return [...unique.values()].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }, [task.id, createdFrom, ancestors, subtasks, createdTasks]);

  const searchIndex = useMemo(
    () => buildPanelTaskSearchIndex(relatedTasks, assigneeName),
    [relatedTasks, assigneeName],
  );

  const groupedRelatedTasks = useMemo(
    () => relatedTasks.map((item) => ({ item, group: classifyRelatedTaskGroup(item, viewerUserId) })),
    [relatedTasks, viewerUserId],
  );

  const visibleIds = useMemo(() => {
    if (!needle) return null;
    return new Set(searchPanelTaskIndex(searchIndex, needle).map((entry) => entry.task.id));
  }, [searchIndex, needle]);

  const statusGroups = useMemo(() => {
    const byGroup = new Map<TaskGroup, Issue[]>();
    for (const { item, group } of groupedRelatedTasks) {
      if (visibleIds && !visibleIds.has(item.id)) continue;
      const bucket = byGroup.get(group);
      if (bucket) bucket.push(item);
      else byGroup.set(group, [item]);
    }
    return TASK_GROUPS
      .map((group) => ({ group, tasks: byGroup.get(group) ?? [] }))
      .filter((entry) => entry.tasks.length > 0);
  }, [groupedRelatedTasks, visibleIds]);

  const hasAnyProvenance = Boolean(createdFrom) || visibleAncestors.length > 0;
  const hasAnyRelated = hasAnyProvenance || relatedTasks.length > 0;

  return (
    <section className="flex flex-col gap-5" aria-label="Tasks">
      {relatedTasks.length > 0 && (
        <div className="flex items-center justify-end gap-2">
          <ToolbarSearch
            expandable
            query={query}
            onQueryChange={setQuery}
            label="Search related tasks"
            placeholder="Search tasks or IDs…"
          />
        </div>
      )}
      {createdFrom && (
        <RelatedTaskSection name="Created from">
          <IssueCreatedFromNote createdFrom={createdFrom} issueLinkState={issueLinkState} className="text-sm" />
        </RelatedTaskSection>
      )}
      {visibleAncestors.length > 0 && (
        <RelatedTaskSection name="Ancestors">
          <div className="-mx-2">
            <RelationNavigationList
              items={[...visibleAncestors].reverse()}
              emptyMessage=""
              ariaLabel="Ancestor tasks, root to parent"
              issueLinkState={issueLinkState}
            />
          </div>
        </RelatedTaskSection>
      )}
      {statusGroups.length > 0 && (
        <div className="space-y-4" data-testid="task-panel-status-groups">
          {statusGroups.map((entry) => (
            <StatusGroupSection
              key={entry.group}
              group={entry.group}
              tasks={entry.tasks}
              searching={Boolean(needle)}
              assigneeName={assigneeName}
              issueLinkState={issueLinkState}
            />
          ))}
        </div>
      )}
      {relatedTasks.length > 0 && needle && statusGroups.length === 0 && (
        <p className="py-4 text-sm text-muted-foreground">No related tasks match this search.</p>
      )}
      {isLoading && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
      {hasError && (
        <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <span>Could not load all related tasks.</span>
          {onRetry && <Button variant="ghost" size="sm" onClick={onRetry}>Retry</Button>}
        </div>
      )}
      {!isLoading && !hasError && !hasAnyRelated && (
        <p className="py-4 text-sm text-muted-foreground">No related tasks yet.</p>
      )}
    </section>
  );
}
