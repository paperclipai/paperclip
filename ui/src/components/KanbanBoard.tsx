import { uiStyle } from "@/lib/ui-refresh";
import { AgentIdentity } from "@/components/AgentIdentity";
import { useMemo, useState } from "react";
import { Link } from "@/lib/router";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragStartEvent,
  type DragEndEvent,
  type DragOverEvent,
} from "@dnd-kit/core";
import { useDroppable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { StatusIcon } from "./StatusIcon";
import { PriorityIcon } from "./PriorityIcon";
import { SHOW_TASK_PRIORITY_UI } from "../lib/ui-flags";
import { Identity } from "./Identity";
import type { Issue, IssueDisplayStatus, IssueStatus, Project } from "@paperclipai/shared";
import { AlertTriangle } from "lucide-react";
import { isSuccessfulRunHandoffRequired } from "../lib/successful-run-handoff";
import { collectSubtreeLiveCounts, issueWaitingOf, type IssueWaiting } from "../lib/liveIssueIds";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "../lib/utils";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { brandChipBadge, issueStatusColor, issueStatusText } from "@/lib/status-colors";
import { HorizontalScrollViewport } from "./HorizontalScrollViewport";
import { AgentQueueWaitChip } from "./AgentQueueWait";

export const KANBAN_BOARD_HIGH_VOLUME_THRESHOLD = 100;
export const KANBAN_COLUMN_PAGE_SIZE_OPTIONS = [10, 25, 50] as const;
export type KanbanColumnPageSize = (typeof KANBAN_COLUMN_PAGE_SIZE_OPTIONS)[number];
export const KANBAN_COLUMN_DEFAULT_PAGE_SIZE: KanbanColumnPageSize = 10;
export const KANBAN_COLUMN_INITIAL_VISIBLE_LIMIT = KANBAN_COLUMN_DEFAULT_PAGE_SIZE;
export const KANBAN_COLUMN_REVEAL_INCREMENT = KANBAN_COLUMN_DEFAULT_PAGE_SIZE;
export const KANBAN_COLD_STATUSES = ["backlog", "done", "cancelled"] as const;

export const boardStatuses = [
  "backlog",
  "todo",
  "in_progress",
  "monitoring",
  "in_review",
  "blocked",
  "done",
  "cancelled",
] as const satisfies readonly IssueDisplayStatus[];

const defaultKanbanColumnTone = {
  rail: "border-border bg-muted/20",
  railOver: "bg-accent/50 ring-1 ring-primary/20",
  header: "text-muted-foreground",
  count: uiStyle("text-muted-foreground/60", "text-muted-foreground"),
  body: "bg-muted/20",
  bodyOver: "bg-accent/40",
  card: "",
};

// Every column carries a status-hued tint (matching the app-wide status
// vocabulary: gray backlog, amber todo, blue in-progress, violet review,
// red blocked, green done) so no column reads as accidentally unstyled.
export const kanbanColumnTones: Partial<Record<IssueDisplayStatus, typeof defaultKanbanColumnTone>> = {
  backlog: {
    rail: "border-border bg-muted/30",
    railOver: uiStyle("bg-muted/50 ring-1 ring-neutral-400/25", "bg-muted/50 ring-1 ring-muted-foreground/30"),
    header: "text-muted-foreground",
    count: uiStyle("text-muted-foreground/60", "text-muted-foreground"),
    body: "bg-muted/30 ring-1 ring-inset ring-border/50",
    bodyOver: uiStyle("bg-muted/50 ring-1 ring-inset ring-neutral-400/25", "bg-muted/50 ring-1 ring-inset ring-muted-foreground/30"),
    card: "",
  },
  todo: {
    rail: uiStyle("border-amber-500/25 bg-amber-50/60 dark:bg-amber-950/20", "border-warning/25 bg-warning-surface"),
    railOver: uiStyle("bg-amber-100/70 ring-1 ring-amber-500/25 dark:bg-amber-950/35", "bg-warning/15 ring-1 ring-warning/50"),
    header: uiStyle("text-amber-700 dark:text-amber-300", issueStatusText.todo),
    count: uiStyle("text-amber-700/65 dark:text-amber-300/65", issueStatusText.todo),
    body: uiStyle("bg-amber-50/45 ring-1 ring-inset ring-amber-500/15 dark:bg-amber-950/15", "bg-warning-surface/60 ring-1 ring-inset ring-warning/15"),
    bodyOver: uiStyle("bg-amber-100/70 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-950/30", "bg-warning/15 ring-1 ring-inset ring-warning/50"),
    card: "",
  },
  in_progress: {
    rail: uiStyle("border-blue-500/25 bg-blue-50/60 dark:bg-blue-950/20", "border-info/25 bg-info-surface"),
    railOver: uiStyle("bg-blue-100/70 ring-1 ring-blue-500/25 dark:bg-blue-950/35", "bg-info/15 ring-1 ring-info/50"),
    header: uiStyle("text-blue-700 dark:text-blue-300", issueStatusText.in_progress),
    count: uiStyle("text-blue-700/65 dark:text-blue-300/65", issueStatusText.in_progress),
    body: uiStyle("bg-blue-50/45 ring-1 ring-inset ring-blue-500/15 dark:bg-blue-950/15", "bg-info-surface/60 ring-1 ring-inset ring-info/15"),
    bodyOver: uiStyle("bg-blue-100/70 ring-1 ring-inset ring-blue-500/25 dark:bg-blue-950/30", "bg-info/15 ring-1 ring-inset ring-info/50"),
    card: "",
  },
  blocked: {
    rail: uiStyle("border-red-500/25 bg-red-50/60 dark:bg-red-950/20", "border-destructive/25 bg-danger-surface"),
    railOver: uiStyle("bg-red-100/70 ring-1 ring-red-500/25 dark:bg-red-950/35", "bg-destructive/15 ring-1 ring-destructive/50"),
    header: uiStyle("text-red-700 dark:text-red-300", issueStatusText.blocked),
    count: uiStyle("text-red-700/65 dark:text-red-300/65", issueStatusText.blocked),
    body: uiStyle("bg-red-50/45 ring-1 ring-inset ring-red-500/15 dark:bg-red-950/15", "bg-danger-surface/60 ring-1 ring-inset ring-destructive/15"),
    bodyOver: uiStyle("bg-red-100/70 ring-1 ring-inset ring-red-500/25 dark:bg-red-950/30", "bg-destructive/15 ring-1 ring-inset ring-destructive/50"),
    card: "",
  },
  in_review: {
    rail: uiStyle("border-violet-500/25 bg-violet-50/60 dark:bg-violet-950/20", "border-review/25 bg-review-surface"),
    railOver: uiStyle("bg-violet-100/70 ring-1 ring-violet-500/25 dark:bg-violet-950/35", "bg-review/15 ring-1 ring-review/50"),
    header: uiStyle("text-violet-700 dark:text-violet-300", issueStatusText.in_review),
    count: uiStyle("text-violet-700/65 dark:text-violet-300/65", issueStatusText.in_review),
    body: uiStyle("bg-violet-50/45 ring-1 ring-inset ring-violet-500/15 dark:bg-violet-950/15", "bg-review-surface/60 ring-1 ring-inset ring-review/15"),
    bodyOver: uiStyle("bg-violet-100/70 ring-1 ring-inset ring-violet-500/25 dark:bg-violet-950/30", "bg-review/15 ring-1 ring-inset ring-review/50"),
    card: "",
  },
  done: {
    rail: uiStyle("border-green-500/25 bg-green-50/60 dark:bg-green-950/20", "border-success/25 bg-success-surface"),
    railOver: uiStyle("bg-green-100/70 ring-1 ring-green-500/25 dark:bg-green-950/35", "bg-success/15 ring-1 ring-success/50"),
    header: uiStyle("text-green-700 dark:text-green-300", issueStatusText.done),
    count: uiStyle("text-green-700/65 dark:text-green-300/65", issueStatusText.done),
    body: uiStyle("bg-green-50/45 ring-1 ring-inset ring-green-500/15 dark:bg-green-950/15", "bg-success-surface/60 ring-1 ring-inset ring-success/15"),
    bodyOver: uiStyle("bg-green-100/70 ring-1 ring-inset ring-green-500/25 dark:bg-green-950/30", "bg-success/15 ring-1 ring-inset ring-success/50"),
    card: "",
  },
  cancelled: {
    rail: uiStyle("border-neutral-300/70 bg-muted/25 opacity-80 dark:border-neutral-700/70 dark:bg-neutral-900/20", "border-border bg-muted/25"),
    railOver: uiStyle("bg-muted/45 opacity-90 ring-1 ring-neutral-400/25 dark:bg-neutral-900/35", "bg-muted/45 ring-1 ring-muted-foreground/30"),
    header: uiStyle("text-muted-foreground/80", "text-muted-foreground"),
    count: uiStyle("text-muted-foreground/50", "text-muted-foreground"),
    body: "bg-muted/25 ring-1 ring-inset ring-border/50",
    bodyOver: uiStyle("bg-muted/45 ring-1 ring-inset ring-neutral-400/25", "bg-muted/45 ring-1 ring-inset ring-muted-foreground/30"),
    card: uiStyle("bg-muted/35 text-muted-foreground opacity-80 hover:shadow-none", "bg-muted/35 text-muted-foreground hover:shadow-none"),
  },
};

export function getKanbanColumnTone(status: IssueDisplayStatus) {
  return kanbanColumnTones[status === "monitoring" ? "in_progress" : status] ?? defaultKanbanColumnTone;
}

function statusLabel(status: string): string {
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function resolveKanbanTargetStatus(overId: string, issues: Issue[]): IssueStatus | null {
  if ((boardStatuses as readonly string[]).includes(overId)) {
    return overId === "monitoring" ? null : overId as IssueStatus;
  }
  const target = issues.find((issue) => issue.id === overId);
  return target?.displayStatus === "monitoring" ? null : target?.status ?? null;
}

interface Agent {
  id: string;
  name: string;
}

interface KanbanBoardProps {
  issues: Issue[];
  agents?: Agent[];
  projectById?: ReadonlyMap<string, Pick<Project, "name" | "color">>;
  showProjects?: boolean;
  liveIssueIds?: Set<string>;
  compactCards?: boolean;
  collapsedStatuses?: string[];
  initialVisibleCount?: number;
  revealIncrement?: number;
  /** Proposed clipping indicators, with a single horizontal scroll owner. */
  showOverflowFades?: boolean;
  onUpdateIssue: (id: string, data: Record<string, unknown>) => void;
}

/* ── Droppable Column ── */

function KanbanColumn({
  status,
  issues,
  agents,
  projectById,
  liveIssueIds,
  subtreeLiveCounts,
  compactCards = false,
  collapsed = false,
  visibleCount,
  revealIncrement,
  onShowMore,
}: {
  status: IssueDisplayStatus;
  issues: Issue[];
  agents?: Agent[];
  projectById?: KanbanBoardProps["projectById"];
  liveIssueIds?: Set<string>;
  subtreeLiveCounts?: ReadonlyMap<string, number>;
  compactCards?: boolean;
  collapsed?: boolean;
  visibleCount: number;
  revealIncrement: number;
  onShowMore: () => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: status, disabled: status === "monitoring" });

  const isEmpty = issues.length === 0;
  const visibleIssues = collapsed ? [] : issues.slice(0, visibleCount);
  const hiddenCount = Math.max(issues.length - visibleIssues.length, 0);
  const nextRevealCount = Math.min(revealIncrement, hiddenCount);
  const tone = getKanbanColumnTone(status);

  if (collapsed) {
    return (
      <div
        ref={setNodeRef}
        className={cn(
          "flex min-h-(--sz-220px) w-(--sz-52px) shrink-0 flex-col items-center rounded-md border px-1.5 py-2 transition-colors",
          tone.rail,
          isOver && tone.railOver,
        )}
        title={`${statusLabel(status)}: ${issues.length}`}
      >
        <StatusIcon status={status} />
        <span className={cn("mt-2 [writing-mode:vertical-rl] rotate-180 text-(length:--text-nano) font-semibold uppercase tracking-wide", tone.header)}>
          {statusLabel(status)}
        </span>
        <Badge variant="ghost" className={cn("count-status mt-auto bg-background px-1.5 text-(length:--text-nano) tabular-nums", tone.header)}>
          {issues.length}
        </Badge>
      </div>
    );
  }

  return (
    <div className="flex flex-col shrink-0 min-w-(--sz-260px) w-(--sz-260px)">
      <div className="flex items-center gap-2 px-3 py-2 mb-1">
        <StatusIcon status={status} />
        <span className={cn("text-xs font-semibold uppercase tracking-wide", tone.header)}>
          {statusLabel(status)}
        </span>
        <span className={cn("count-badge count-status ml-auto text-xs tabular-nums", uiStyle(tone.count, brandChipBadge[issueStatusColor[status] ?? "gray"]))}>
          {issues.length}
        </span>
      </div>
      <div
        ref={setNodeRef}
        className={cn(
          "flex-1 min-h-(--sz-120px) rounded-md p-2 space-y-1 transition-colors",
          isOver ? tone.bodyOver : tone.body,
        )}
      >
        {/* Hidden cards are intentionally excluded from sort targets until revealed. */}
        <SortableContext
          items={visibleIssues.map((i) => i.id)}
          strategy={verticalListSortingStrategy}
        >
          {visibleIssues.map((issue) => (
            <KanbanCard
              key={issue.id}
              issue={issue}
              agents={agents}
              project={issue.projectId ? projectById?.get(issue.projectId) : undefined}
              isLive={liveIssueIds?.has(issue.id)}
              waiting={issueWaitingOf(liveIssueIds, issue.id)}
              subtreeLiveCount={subtreeLiveCounts?.get(issue.id) ?? 0}
              compact={compactCards}
              className={tone.card}
            />
          ))}
        </SortableContext>
        {hiddenCount > 0 ? (
          <button
            type="button"
            className="mt-1 flex w-full items-center justify-center rounded-md border border-dashed border-border bg-background/70 px-2 py-2 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
            onClick={onShowMore}
          >
            Show {nextRevealCount} more
          </button>
        ) : null}
        {issues.length > 0 && (hiddenCount > 0 || issues.length >= visibleCount) ? (
          <p className="px-1 pt-1 text-(length:--text-micro) text-muted-foreground">
            Showing {visibleIssues.length} of {issues.length}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/* ── Draggable Card ── */

function KanbanCard({
  issue,
  agents,
  project,
  isLive,
  waiting,
  subtreeLiveCount = 0,
  isOverlay,
  compact = false,
  className,
}: {
  issue: Issue;
  agents?: Agent[];
  project?: Pick<Project, "name" | "color">;
  isLive?: boolean;
  waiting?: IssueWaiting | null;
  subtreeLiveCount?: number;
  isOverlay?: boolean;
  compact?: boolean;
  className?: string;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: issue.id, data: { issue } });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const agentName = (id: string | null) => {
    if (!id || !agents) return null;
    return agents.find((a) => a.id === id)?.name ?? null;
  };

  return (
    <Card
      ref={setNodeRef}
      data-issue-row-details={issue.id}
      style={style}
      {...attributes}
      {...listeners}
      className={cn(
        "block cursor-grab active:cursor-grabbing transition-shadow",
        isDragging && !isOverlay ? "opacity-30" : "",
        isOverlay ? "shadow-lg ring-1 ring-primary/20" : "hover:shadow-sm",
        compact ? "p-2" : "p-2.5",
        className,
      )}
    >
      <Link
        to={`/issues/${issue.identifier ?? issue.id}`}
        disableIssueQuicklook
        className="block no-underline text-inherit"
        onClick={(e) => {
          // Prevent navigation during drag
          if (isDragging) e.preventDefault();
        }}
      >
        <div className={`flex items-start gap-1.5 ${compact ? "mb-1" : "mb-1.5"}`}>
          <span className="text-xs text-muted-foreground font-mono shrink-0">
            {issue.identifier ?? issue.id.slice(0, 8)}
          </span>
          {isSuccessfulRunHandoffRequired(issue) ? (
            <Badge variant="outline"
              className={uiStyle("border-amber-400/45 bg-amber-50/60 px-1.5 text-(length:--text-nano) text-amber-700 dark:border-amber-300/35 dark:bg-amber-400/10 dark:text-amber-300", "border-warning/30 bg-warning-surface px-1.5 text-(length:--text-nano) text-warning")}
              title="This task needs a next step"
              aria-label="Needs next step"
            >
              <AlertTriangle className="h-3 w-3" />
              Next step
            </Badge>
          ) : null}
          {isLive && waiting ? <AgentQueueWaitChip queue={waiting.queue} /> : isLive && (
            <span className={`inline-flex shrink-0 items-center gap-1 text-(length:--text-nano) font-medium ${uiStyle("text-blue-600 dark:text-blue-400", "text-info")}`}>
              <span className="relative flex h-2 w-2">
                <span className={`animate-pulse absolute inline-flex h-full w-full rounded-full ${uiStyle("bg-blue-400", "bg-interactive")} opacity-75`} />
                <span className={uiStyle("relative inline-flex rounded-full h-2 w-2 bg-blue-500", "relative inline-flex rounded-full h-2 w-2 bg-interactive")} />
              </span>
              {compact ? "Live" : null}
            </span>
          )}
          {!isLive && subtreeLiveCount > 0 && (
            <Badge variant="outline"
              className="border-border px-1.5 text-(length:--text-nano) text-muted-foreground"
              title={`${subtreeLiveCount} sub-task${subtreeLiveCount === 1 ? "" : "s"} running below`}
            >
              <span className="h-2 w-2 shrink-0 rounded-full border border-muted-foreground/60" aria-hidden="true" />
              {subtreeLiveCount} live below
            </Badge>
          )}
        </div>
        <p className={cn(compact ? "mb-1.5 text-xs" : "mb-2 text-sm", "leading-snug line-clamp-2", ANALYTICS_WORK_CONTENT_CLASS)}>{issue.title}</p>
        <div className="flex items-center gap-2 min-w-0">
          {/* PAP-411: priority UI hidden behind SHOW_TASK_PRIORITY_UI. */}
          {SHOW_TASK_PRIORITY_UI && <PriorityIcon priority={issue.priority} />}
          {issue.assigneeAgentId && (() => {
            const name = agentName(issue.assigneeAgentId);
            return name ? (
              <AgentIdentity agent={agents?.find((agent) => agent.id === issue.assigneeAgentId) ?? { id: issue.assigneeAgentId, name }} size="xs" />
            ) : (
              <span className="text-xs text-muted-foreground font-mono">
                {issue.assigneeAgentId.slice(0, 8)}
              </span>
            );
          })()}
        </div>
        {project ? (
          <Badge variant="outline" className={cn(brandChipBadge.gray, "mt-2 max-w-full min-w-0")} title={project.name}>
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: project.color ?? "var(--muted-foreground)" }}
            />
            <span className="truncate">{project.name}</span>
          </Badge>
        ) : null}
      </Link>
    </Card>
  );
}

/* ── Main Board ── */

export function KanbanBoard({
  issues,
  agents,
  projectById,
  showProjects = false,
  liveIssueIds,
  compactCards = false,
  collapsedStatuses = [],
  initialVisibleCount = KANBAN_COLUMN_INITIAL_VISIBLE_LIMIT,
  revealIncrement = KANBAN_COLUMN_REVEAL_INCREMENT,
  showOverflowFades = false,
  onUpdateIssue,
}: KanbanBoardProps) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const paginationKey = `${initialVisibleCount}:${revealIncrement}`;
  const [visibleState, setVisibleState] = useState<{
    paginationKey: string;
    counts: Record<string, number>;
  }>({ paginationKey, counts: {} });
  const visibleCountByStatus = visibleState.paginationKey === paginationKey ? visibleState.counts : {};
  const collapsedStatusSet = useMemo(() => new Set(collapsedStatuses), [collapsedStatuses]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  );

  const columnIssues = useMemo(() => {
    const grouped: Record<IssueDisplayStatus, Issue[]> = {} as Record<IssueDisplayStatus, Issue[]>;
    for (const status of boardStatuses) {
      grouped[status] = [];
    }
    for (const issue of issues) {
      const status = issue.displayStatus ?? issue.status;
      if (grouped[status]) {
        grouped[status].push(issue);
      }
    }
    return grouped;
  }, [issues]);

  const activeIssue = useMemo(
    () => (activeId ? issues.find((i) => i.id === activeId) : null),
    [activeId, issues]
  );

  const subtreeLiveCounts = useMemo(
    () => collectSubtreeLiveCounts(issues, liveIssueIds ?? new Set<string>(), { startedOnly: true }),
    [issues, liveIssueIds],
  );

  function handleDragStart(event: DragStartEvent) {
    setActiveId(event.active.id as string);
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveId(null);
    const { active, over } = event;
    if (!over) return;

    const issueId = active.id as string;
    const issue = issues.find((i) => i.id === issueId);
    if (!issue) return;

    // Determine target status: the "over" could be a column id (status string)
    // or another card's id. Find which column the "over" belongs to.
    const targetStatus = resolveKanbanTargetStatus(over.id as string, issues);

    if (targetStatus && targetStatus !== issue.status) {
      onUpdateIssue(issueId, { status: targetStatus });
    }
  }

  function handleDragOver(_event: DragOverEvent) {
    // Could be used for visual feedback; keeping simple for now
  }

  const columns = boardStatuses.map((status) => (
    <KanbanColumn
      key={status}
      status={status}
      projectById={showProjects ? projectById : undefined}
      issues={columnIssues[status] ?? []}
      agents={agents}
      liveIssueIds={liveIssueIds}
      subtreeLiveCounts={subtreeLiveCounts}
      compactCards={compactCards}
      // Compact mode also collapses empty lanes to labeled rails.
      collapsed={collapsedStatusSet.has(status) || (collapsedStatusSet.size > 0 && columnIssues[status].length === 0)}
      visibleCount={visibleCountByStatus[status] ?? initialVisibleCount}
      revealIncrement={revealIncrement}
      onShowMore={() => {
        setVisibleState((current) => {
          const counts = current.paginationKey === paginationKey ? current.counts : {};
          return { paginationKey, counts: { ...counts, [status]: (counts[status] ?? initialVisibleCount) + revealIncrement } };
        });
      }}
    />
  ));

  return (
    <DndContext
      sensors={sensors}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
    >
      {showOverflowFades
        ? <HorizontalScrollViewport label="Task board columns" contentClassName="flex gap-3 pb-4 px-2">{columns}</HorizontalScrollViewport>
        : <div className="flex gap-3 overflow-x-auto pb-4 -mx-2 px-2">{columns}</div>}
      <DragOverlay>
        {activeIssue ? (
          <KanbanCard
            issue={activeIssue}
            agents={agents}
            project={showProjects && activeIssue.projectId ? projectById?.get(activeIssue.projectId) : undefined}
            isLive={liveIssueIds?.has(activeIssue.id)}
            waiting={issueWaitingOf(liveIssueIds, activeIssue.id)}
            subtreeLiveCount={subtreeLiveCounts.get(activeIssue.id)}
            isOverlay
            compact={compactCards}
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
