import { useMemo, useState } from "react";
import type { Issue } from "@paperclipai/shared";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FileText,
  Pencil,
  Plus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { CoordinatorRelativeTime } from "@/components/coordinator/CoordinatorRelativeTime";
import { Identity, deriveInitials } from "@/components/Identity";
import { MarkdownBody } from "@/components/MarkdownBody";
import { AgentStatusCapsule, IssueStatusBadge } from "@/components/StatusBadge";
import { StatusIcon } from "@/components/StatusIcon";
import { TaskRowGroup } from "@/components/TaskRowGroup";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { cn } from "@/lib/utils";
import {
  chiefOfStaffAgent,
  getTaskAssigneeLabel,
  workspaceAgents,
  type DelegatedTaskRecord,
  type WorkspaceDocumentRecord,
} from "./chief-of-staff-workspace-data";

export function TaskAssigneeInline({
  record,
  avatarSize = 16,
  emphasize = false,
  className,
}: {
  record: DelegatedTaskRecord;
  avatarSize?: 16 | 20;
  emphasize?: boolean;
  className?: string;
}) {
  if (record.assignee) {
    return (
      <span className={cn("inline-flex min-w-0 items-center gap-1", emphasize && "gap-1.5", className)}>
        <AgentAvatar agent={record.assignee} size={avatarSize} />
        <span className={cn("truncate", emphasize && "font-semibold")}>{record.assignee.name}</span>
      </span>
    );
  }
  if (record.assigneeUser) {
    return (
      <Identity
        name={record.assigneeUser.name}
        size="sm"
        className={cn(emphasize && "font-semibold", className)}
      />
    );
  }
  return <span className={cn("truncate text-muted-foreground", className)}>Unassigned</span>;
}

function TaskAssigneeAvatarOnly({ record }: { record: DelegatedTaskRecord }) {
  if (record.assignee) {
    return <AgentAvatar agent={record.assignee} size={16} />;
  }
  if (record.assigneeUser) {
    return (
      <Avatar size="xs" aria-hidden="true">
        <AvatarFallback>{deriveInitials(record.assigneeUser.name)}</AvatarFallback>
      </Avatar>
    );
  }
  return null;
}

export type TaskStatusFilter = "all" | "active" | "in_review" | "blocked" | "done";

export function isActiveStatus(status: Issue["status"]) {
  return status === "in_progress" || status === "todo";
}

function matchesFilter(task: DelegatedTaskRecord, filter: TaskStatusFilter) {
  switch (filter) {
    case "all":
      return true;
    case "active":
      return isActiveStatus(task.issue.status);
    case "in_review":
      return task.issue.status === "in_review";
    case "blocked":
      return task.issue.status === "blocked";
    case "done":
      return task.issue.status === "done";
  }
}

function matchesSearch(task: DelegatedTaskRecord, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return `${task.issue.identifier ?? ""} ${task.issue.title} ${getTaskAssigneeLabel(task)}`.toLowerCase().includes(needle);
}

export function TasksPanel({
  tasks,
  selectedTaskId,
  filter,
  onFilterChange,
  searchQuery,
  onSearchQueryChange,
  collapsedParents,
  onToggleParent,
  onSelectTask,
  onStatusChange,
  onCreateTask,
}: {
  tasks: DelegatedTaskRecord[];
  selectedTaskId: string | null;
  filter: TaskStatusFilter;
  onFilterChange: (next: TaskStatusFilter) => void;
  searchQuery: string;
  onSearchQueryChange: (next: string) => void;
  collapsedParents: ReadonlySet<string>;
  onToggleParent: (parentId: string) => void;
  onSelectTask: (taskId: string) => void;
  onStatusChange: (taskId: string, status: Issue["status"]) => void;
  onCreateTask: () => void;
}) {
  const childrenByParent = useMemo(() => {
    const map = new Map<string, DelegatedTaskRecord[]>();
    for (const task of tasks) {
      if (!task.issue.parentId) continue;
      const list = map.get(task.issue.parentId) ?? [];
      list.push(task);
      map.set(task.issue.parentId, list);
    }
    return map;
  }, [tasks]);

  const roots = useMemo(() => tasks.filter((task) => !task.issue.parentId), [tasks]);

  const counts = useMemo(() => {
    let active = 0;
    let inReview = 0;
    let blocked = 0;
    let done = 0;
    for (const task of tasks) {
      if (isActiveStatus(task.issue.status)) active += 1;
      else if (task.issue.status === "in_review") inReview += 1;
      else if (task.issue.status === "blocked") blocked += 1;
      else if (task.issue.status === "done") done += 1;
    }
    return { all: tasks.length, active, in_review: inReview, blocked, done };
  }, [tasks]);

  const visibleGroups = useMemo(() => {
    return roots.flatMap((root) => {
      const children = childrenByParent.get(root.issue.id) ?? [];
      const matchingChildren = children.filter(
        (child) => matchesFilter(child, filter) && matchesSearch(child, searchQuery),
      );
      const rootMatches = matchesFilter(root, filter) && matchesSearch(root, searchQuery);
      if (!rootMatches && matchingChildren.length === 0) return [];
      const displayedChildren = filter === "all" && !searchQuery.trim() ? children : matchingChildren;
      return [{ root, allChildren: children, visibleChildren: displayedChildren }];
    });
  }, [roots, childrenByParent, filter, searchQuery]);

  const completionPct = tasks.length > 0 ? Math.round((counts.done / tasks.length) * 100) : 0;

  const filterOptions: Array<{ id: TaskStatusFilter; label: string; count: number }> = [
    { id: "all", label: "All", count: counts.all },
    { id: "active", label: "Active", count: counts.active },
    { id: "in_review", label: "Review", count: counts.in_review },
    { id: "blocked", label: "Blocked", count: counts.blocked },
    { id: "done", label: "Done", count: counts.done },
  ];

  return (
    <section className="space-y-4" aria-label="Delegated tasks and subtasks" data-testid="cos-tasks-panel">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Delegated tasks</h3>
            <p className="text-xs text-muted-foreground">
              {counts.done} of {tasks.length} complete across {workspaceAgents.length - 1} specialist agents
            </p>
          </div>
          <Button type="button" variant="outline" size="xs" onClick={onCreateTask}>
            <Plus className="size-3" aria-hidden />
            New task
          </Button>
        </div>
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Delegated task completion"
          aria-valuenow={completionPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="h-full rounded-full bg-foreground transition-all" style={{ width: `${completionPct}%` }} />
        </div>
      </div>

      <div className="space-y-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            placeholder="Filter by task, ID, or agent…"
            aria-label="Filter delegated tasks"
            className="h-8 pl-8 pr-7 text-xs"
          />
          {searchQuery ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Clear task filter"
              onClick={() => onSearchQueryChange("")}
              className="absolute top-1/2 right-1 -translate-y-1/2"
            >
              <X aria-hidden />
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Task status filter">
          {filterOptions.map((option) => {
            const pressed = filter === option.id;
            return (
              <Button
                key={option.id}
                type="button"
                size="xs"
                variant={pressed ? "secondary" : "ghost"}
                aria-pressed={pressed}
                onClick={() => onFilterChange(option.id)}
                className={cn(
                  "h-6 px-2 text-xs",
                  option.id === "blocked" && option.count > 0 && !pressed && "text-destructive hover:text-destructive",
                )}
              >
                <span>{option.label}</span>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">{option.count}</span>
              </Button>
            );
          })}
        </div>
      </div>

      {visibleGroups.length === 0 ? (
        <div className="rounded-lg border border-border bg-card p-4 text-center text-xs text-muted-foreground">
          No tasks match the current filter. Reset the filter to inspect all delegated work.
        </div>
      ) : (
        <div className="space-y-0" data-testid="cos-task-tree">
          {visibleGroups.map(({ root, allChildren, visibleChildren }) => {
            const hasChildren = allChildren.length > 0;
            const hasVisibleChildren = visibleChildren.length > 0;
            const isExpanded = hasVisibleChildren && !collapsedParents.has(root.issue.id);
            const doneSubtasks = allChildren.filter((child) => child.issue.status === "done").length;
            const rootSelected = selectedTaskId === root.issue.id;

            return (
              <TaskRowGroup key={root.issue.id} className="border-t border-border last:border-b">
                <div
                  className={cn(
                    "group flex items-start gap-2 rounded-md px-2 py-2.5 transition-colors",
                    rootSelected ? "bg-muted" : "hover:bg-muted/60",
                  )}
                  data-testid={`task-row-${root.issue.identifier}`}
                >
                  <div className="mt-0.5 flex shrink-0 items-center gap-1">
                    {hasVisibleChildren ? (
                      <button
                        type="button"
                        onClick={() => onToggleParent(root.issue.id)}
                        aria-expanded={isExpanded}
                        aria-label={`${isExpanded ? "Collapse" : "Expand"} subtasks for ${root.issue.identifier}`}
                        className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {isExpanded ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
                      </button>
                    ) : (
                      <span className="inline-block size-4 shrink-0" aria-hidden />
                    )}
                    <StatusIcon
                      {...taskStatusIconProps(root.issue)}
                      size="md"
                      onChange={(nextStatus) => onStatusChange(root.issue.id, nextStatus as Issue["status"])}
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => onSelectTask(root.issue.id)}
                    className="min-w-0 flex-1 space-y-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span
                      className={cn(
                        "block text-sm leading-snug",
                        root.issue.status === "done" ? "font-normal text-muted-foreground" : "font-semibold text-foreground",
                      )}
                    >
                      {root.issue.title}
                    </span>
                    <span className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="font-mono">{root.issue.identifier}</span>
                        {hasChildren ? (
                          <span className="font-mono tabular-nums">· {doneSubtasks}/{allChildren.length}</span>
                        ) : null}
                        {root.issue.status === "blocked" ? (
                          <span className="text-destructive">· Blocked</span>
                        ) : null}
                      </span>
                      <TaskAssigneeInline record={root} />
                    </span>
                  </button>
                </div>

                {isExpanded && visibleChildren.length > 0 ? (
                  <div
                    className="mb-2 ml-4 space-y-0.5 border-l border-border pl-3"
                    role="list"
                    aria-label={`Subtasks of ${root.issue.identifier}`}
                  >
                    {visibleChildren.map((child) => {
                      const childSelected = selectedTaskId === child.issue.id;
                      return (
                        <div
                          key={child.issue.id}
                          role="listitem"
                          data-testid={`subtask-row-${child.issue.identifier}`}
                          className={cn(
                            "flex items-start gap-2 rounded-md px-2 py-2 transition-colors",
                            childSelected ? "bg-muted" : "hover:bg-muted/60",
                          )}
                        >
                          <div className="mt-0.5 shrink-0">
                            <StatusIcon
                              {...taskStatusIconProps(child.issue)}
                              size="md"
                              onChange={(nextStatus) => onStatusChange(child.issue.id, nextStatus as Issue["status"])}
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => onSelectTask(child.issue.id)}
                            className="min-w-0 flex-1 space-y-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span
                              className={cn(
                                "block text-sm leading-snug",
                                child.issue.status === "done"
                                  ? "font-normal text-muted-foreground"
                                  : "font-normal text-foreground",
                              )}
                            >
                              {child.issue.title}
                            </span>
                            <span className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                              <span className="inline-flex items-center gap-1.5">
                                <span className="font-mono">{child.issue.identifier}</span>
                                {child.issue.status === "blocked" ? (
                                  <span className="text-destructive">· Needs decision</span>
                                ) : null}
                              </span>
                              <TaskAssigneeInline record={child} />
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </TaskRowGroup>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function TaskDetailPanel({
  task,
  allTasks,
  onSelectTask,
  onStatusChange,
  onAskChiefOfStaff,
}: {
  task: DelegatedTaskRecord;
  allTasks: DelegatedTaskRecord[];
  onSelectTask: (taskId: string) => void;
  onStatusChange: (taskId: string, status: Issue["status"]) => void;
  onAskChiefOfStaff: (prompt: string) => void;
}) {
  const parent = task.issue.parentId ? allTasks.find((candidate) => candidate.issue.id === task.issue.parentId) : null;
  const subtasks = allTasks.filter((candidate) => candidate.issue.parentId === task.issue.id);

  return (
    <article className="space-y-4" data-testid={`task-detail-${task.issue.identifier}`}>
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-muted-foreground">{task.issue.identifier}</span>
          <IssueStatusBadge {...taskStatusIconProps(task.issue)} />
        </div>
        <h3 className="text-base font-semibold text-foreground">{task.issue.title}</h3>
        {parent ? (
          <button
            type="button"
            onClick={() => onSelectTask(parent.issue.id)}
            className="inline-flex items-center gap-1.5 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>Parent:</span>
            <span className="font-mono">{parent.issue.identifier}</span>
            <span className="truncate">{parent.issue.title}</span>
          </button>
        ) : null}
      </header>

      <Card elevation="low" className="gap-3 py-3">
        <CardContent className="space-y-3 px-4">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="shrink-0 text-muted-foreground">Assignee</span>
            <TaskAssigneeInline record={task} avatarSize={20} emphasize className="text-foreground" />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">Status</span>
            <StatusIcon
              {...taskStatusIconProps(task.issue)}
              showLabel
              size="md"
              onChange={(nextStatus) => onStatusChange(task.issue.id, nextStatus as Issue["status"])}
            />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">Last activity</span>
            <CoordinatorRelativeTime value={task.issue.updatedAt} className="font-mono text-xs text-muted-foreground" />
          </div>
        </CardContent>
      </Card>

      {task.issue.status === "blocked" && task.blockedReason ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-foreground" role="status">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
          <div className="space-y-1">
            <p className="font-semibold">Waiting on operator decision</p>
            <p className="text-muted-foreground">{task.blockedReason}</p>
          </div>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Scope</h4>
        <p className="text-sm leading-relaxed text-foreground">{task.summary}</p>
      </div>

      <div className="space-y-1.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Latest agent update</h4>
        <p className="text-sm leading-relaxed text-muted-foreground">{task.latestUpdate}</p>
      </div>

      {subtasks.length > 0 ? (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Subtasks ({subtasks.filter((item) => item.issue.status === "done").length}/{subtasks.length})
          </h4>
          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            {subtasks.map((subtask) => (
              <button
                key={subtask.issue.id}
                type="button"
                onClick={() => onSelectTask(subtask.issue.id)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <StatusIcon {...taskStatusIconProps(subtask.issue)} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-foreground">{subtask.issue.title}</span>
                  <span className="font-mono text-xs text-muted-foreground">{subtask.issue.identifier}</span>
                </span>
                <TaskAssigneeAvatarOnly record={subtask} />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-full"
        onClick={() => {
          const ownerLabel = task.assignee?.name ?? task.assigneeUser?.name ?? null;
          onAskChiefOfStaff(
            ownerLabel
              ? `Give me a quick status check on ${task.issue.identifier} (${task.issue.title}) and whether ${ownerLabel} needs anything.`
              : `Give me a quick status check on ${task.issue.identifier} (${task.issue.title}) and who should pick it up.`,
          );
        }}
      >
        <Sparkles className="size-3.5" aria-hidden />
        Ask Chief of Staff about {task.issue.identifier}
      </Button>
    </article>
  );
}

export function ContextPanel({
  instructions,
  onSaveInstructions,
  tasks,
}: {
  instructions: string;
  onSaveInstructions: (next: string) => void;
  tasks: DelegatedTaskRecord[];
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(instructions);

  const openEditor = () => {
    setDraft(instructions);
    setEditing(true);
  };

  const handleSave = () => {
    onSaveInstructions(draft.trim() || instructions);
    setEditing(false);
  };

  return (
    <section className="space-y-5" aria-label="Workspace context and instructions" data-testid="cos-context-panel">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Project instructions</h3>
            <p className="text-xs text-muted-foreground">Shared guidance for Chief of Staff and delegated agents.</p>
          </div>
          {!editing ? (
            <Button type="button" variant="ghost" size="xs" onClick={openEditor}>
              <Pencil className="size-3" aria-hidden />
              Edit
            </Button>
          ) : null}
        </div>

        {editing ? (
          <Card elevation="low" className="gap-3 py-3">
            <CardContent className="space-y-3 px-4">
              <Textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label="Edit project instructions"
                rows={10}
                className="font-mono text-xs"
              />
              <div className="flex items-center justify-between gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button type="button" variant="cta" size="sm" onClick={handleSave}>
                  Save instructions
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card elevation="low" className="gap-3 py-4">
            <CardContent className="px-4 text-sm text-muted-foreground">
              <MarkdownBody softBreaks>{instructions}</MarkdownBody>
            </CardContent>
          </Card>
        )}
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-foreground">Delegated team</h3>
        <div className="divide-y divide-border rounded-lg border border-border bg-card">
          {workspaceAgents.map((agent) => {
            const assignedCount = tasks.filter((item) => item.assignee?.id === agent.id).length;
            return (
              <div key={agent.id} className="flex items-center gap-2.5 px-3 py-2.5">
                <AgentAvatar agent={agent} size={24} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-foreground">{agent.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{agent.title}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground">
                    {agent.id === chiefOfStaffAgent.id ? "Lead" : `${assignedCount} ${assignedCount === 1 ? "task" : "tasks"}`}
                  </span>
                  <AgentStatusCapsule status={agent.status} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function FilesPanel({
  documents,
  onOpenDocument,
}: {
  documents: WorkspaceDocumentRecord[];
  onOpenDocument: (docId: string) => void;
}) {
  return (
    <section className="space-y-3" aria-label="Project files and documents" data-testid="cos-files-panel">
      <div>
        <h3 className="text-sm font-semibold text-foreground">Project files</h3>
        <p className="text-xs text-muted-foreground">Briefs, specs, and deliverables shared across this workspace.</p>
      </div>
      <div className="space-y-2">
        {documents.map((doc) => (
          <Card
            key={doc.id}
            elevation="low"
            interactive
            className="gap-2 py-3"
            role="button"
            tabIndex={0}
            data-testid={`file-card-${doc.id}`}
            onClick={() => onOpenDocument(doc.id)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpenDocument(doc.id);
              }
            }}
          >
            <CardContent className="space-y-2 px-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="truncate text-sm font-semibold text-foreground">{doc.title}</span>
                </div>
                <Badge variant="secondary">{doc.category}</Badge>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">{doc.summary}</p>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <AgentAvatar agent={doc.author} size={16} />
                  <span>{doc.author.name}</span>
                </span>
                <span className="font-mono">
                  v{doc.revision} · {doc.sizeLabel} · <CoordinatorRelativeTime value={doc.updatedAtIso} />
                </span>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>
    </section>
  );
}

export function DocumentDetailPanel({
  document,
  onReferenceInChat,
}: {
  document: WorkspaceDocumentRecord;
  onReferenceInChat: (doc: WorkspaceDocumentRecord) => void;
}) {
  return (
    <article className="space-y-4" data-testid={`document-detail-${document.id}`}>
      <header className="space-y-2 border-b border-border pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{document.category}</Badge>
          <span className="font-mono text-xs text-muted-foreground">{document.filename}</span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <AgentAvatar agent={document.author} size={16} />
            <span>{document.author.name}</span>
          </span>
          <span className="font-mono">
            Revision {document.revision} · {document.sizeLabel}
          </span>
        </div>
      </header>
      <div className="text-sm text-foreground">
        <MarkdownBody softBreaks>{document.body}</MarkdownBody>
      </div>
      <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => onReferenceInChat(document)}>
        <Sparkles className="size-3.5" aria-hidden />
        Reference {document.title} in chat
      </Button>
    </article>
  );
}

export function TeamPanel({
  tasks,
  onSelectTask,
}: {
  tasks: DelegatedTaskRecord[];
  onSelectTask: (taskId: string) => void;
}) {
  const specialists = workspaceAgents.filter((agent) => agent.id !== chiefOfStaffAgent.id);
  return (
    <section className="space-y-4" aria-label="Agent workload breakdown" data-testid="cos-team-panel">
      <div>
        <h3 className="text-sm font-semibold text-foreground">Specialist workload</h3>
        <p className="text-xs text-muted-foreground">Every active task and subtask grouped by assigned agent.</p>
      </div>
      <div className="space-y-3">
        {specialists.map((agent) => {
          const owned = tasks.filter((record) => record.assignee?.id === agent.id);
          return (
            <Card key={agent.id} elevation="low" className="gap-2 py-3">
              <CardContent className="space-y-2.5 px-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <AgentAvatar agent={agent} size={20} />
                    <span className="truncate text-sm font-semibold text-foreground">{agent.name}</span>
                  </div>
                  <AgentStatusCapsule status={agent.status} />
                </div>
                <div className="space-y-1">
                  {owned.map((record) => (
                    <button
                      key={record.issue.id}
                      type="button"
                      onClick={() => onSelectTask(record.issue.id)}
                      className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <StatusIcon {...taskStatusIconProps(record.issue)} size="sm" />
                      <span className="shrink-0 font-mono text-muted-foreground">{record.issue.identifier}</span>
                      <span className="truncate text-foreground">{record.issue.title}</span>
                    </button>
                  ))}
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </section>
  );
}
