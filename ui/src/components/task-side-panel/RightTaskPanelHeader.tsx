import { Fragment, useMemo } from "react";
import type { Issue } from "@paperclipai/shared";
import {
  ArrowLeft,
  ArrowUpRight,
  Box,
  ChevronRight,
  FolderOpen,
  Lightbulb,
  ListTree,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { createIssueDetailPath, withIssueDetailHeaderSeed } from "@/lib/issueDetailBreadcrumb";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import {
  rightTaskBreadcrumbLabel,
  type EmbeddedTaskSubPanelContext,
  type RightTaskStackEntry,
} from "./right-task-types";

export type QuickSubViewKind = "properties" | "subtasks" | "artifacts" | "plan" | "files";

export interface RightTaskPanelHeaderProps {
  stack: readonly RightTaskStackEntry[];
  activeOwnerIndex: number;
  resolvedIssuesByRef: ReadonlyMap<string, Pick<Issue, "id" | "identifier" | "title">>;
  parentCrumb?: { label: string; onSelect: () => void };
  activeTaskCtx: EmbeddedTaskSubPanelContext | null;
  openTaskPathId: string;
  onPopOne: () => void;
  onPopTo: (index: number) => void;
  onOpenQuickSubView: (kind: QuickSubViewKind) => void;
}

export function RightTaskPanelHeader({
  stack,
  activeOwnerIndex,
  resolvedIssuesByRef,
  parentCrumb,
  activeTaskCtx,
  openTaskPathId,
  onPopOne,
  onPopTo,
  onOpenQuickSubView,
}: RightTaskPanelHeaderProps) {
  const topEntry = stack[stack.length - 1]!;
  const isDrilled = stack.length > 1;
  const topIsTask = topEntry.view.kind === "task";
  const previousEntry = isDrilled ? stack[stack.length - 2]! : null;
  const ancestorCount = (parentCrumb ? 1 : 0) + (stack.length - 1);
  const hasTrail = ancestorCount > 0;
  const hasMultiStepTrail = ancestorCount > 1;
  const previousLabel = previousEntry
    ? rightTaskBreadcrumbLabel(previousEntry, resolvedIssuesByRef)
    : parentCrumb?.label ?? "";
  const activeTaskIssue = activeTaskCtx?.issue ?? null;
  const activeOwnerView = stack[activeOwnerIndex]?.view;
  const activeTaskHash = activeOwnerView?.kind === "task" ? activeOwnerView.hash ?? "" : "";

  const taskSubPanelActions = useMemo(() => {
    const subtaskCount = activeTaskCtx?.tasksTab?.count ?? activeTaskCtx?.childIssues.length ?? 0;
    const hasPlan = Boolean(activeTaskCtx?.planDocument);
    const hasFiles = Boolean(activeTaskCtx?.fileTabsEnabled);
    return [
      { id: "properties" as const, label: "Properties", icon: <SlidersHorizontal className="size-3.5" aria-hidden /> },
      {
        id: "subtasks" as const,
        label: activeTaskCtx?.tasksTab ? "Tasks" : "Subtasks",
        count: subtaskCount > 0 ? subtaskCount : undefined,
        icon: <ListTree className="size-3.5" aria-hidden />,
      },
      { id: "artifacts" as const, label: "Artifacts", icon: <Box className="size-3.5" aria-hidden /> },
      ...(hasPlan ? [{ id: "plan" as const, label: "Plan", icon: <Lightbulb className="size-3.5" aria-hidden /> }] : []),
      ...(hasFiles ? [{ id: "files" as const, label: "Files", icon: <FolderOpen className="size-3.5" aria-hidden /> }] : []),
    ];
  }, [activeTaskCtx]);

  return (
    <header
      data-testid="right-task-topbar"
      className="@container flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 md:px-6"
    >
      {hasTrail ? (
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {hasMultiStepTrail ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={`Back to ${previousLabel}`}
              title={`Back to ${previousLabel}`}
              onClick={onPopOne}
            >
              <ArrowLeft className="size-3.5" aria-hidden />
            </Button>
          ) : null}
          <nav
            aria-label="Right panel breadcrumb"
            data-testid="right-task-breadcrumb"
            className="-mx-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {parentCrumb ? (
              hasMultiStepTrail ? (
                <button
                  type="button"
                  onClick={parentCrumb.onSelect}
                  className="shrink-0 rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {parentCrumb.label}
                </button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="h-7 shrink-0 gap-1.5 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                  aria-label={`Back to ${parentCrumb.label}`}
                  title={`Back to ${parentCrumb.label}`}
                  onClick={parentCrumb.onSelect}
                >
                  <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
                  <span>{parentCrumb.label}</span>
                </Button>
              )
            ) : null}
            {stack.map((entry, index) => {
              const label = rightTaskBreadcrumbLabel(entry, resolvedIssuesByRef);
              const isLast = index === stack.length - 1;
              const isTaskCrumb = entry.view.kind === "task";
              const isCombinedSingleBack = !hasMultiStepTrail && !parentCrumb && index === 0;
              return (
                <Fragment key={entry.id}>
                  {index > 0 || parentCrumb ? (
                    <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                  ) : null}
                  {isLast ? (
                    <span
                      aria-current="page"
                      title={label}
                      className={cn(
                        "truncate px-1 font-medium text-foreground",
                        isTaskCrumb ? "shrink-0 font-mono" : "min-w-0",
                      )}
                    >
                      {label}
                    </span>
                  ) : isCombinedSingleBack ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className={cn(
                        "h-7 max-w-44 shrink-0 gap-1.5 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground",
                        isTaskCrumb && "font-mono",
                      )}
                      aria-label={`Back to ${label}`}
                      title={`Back to ${label}`}
                      onClick={() => onPopTo(index)}
                    >
                      <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
                      <span className="truncate">{label}</span>
                    </Button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onPopTo(index)}
                      title={label}
                      className={cn(
                        "max-w-36 shrink-0 truncate rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isTaskCrumb && "font-mono",
                      )}
                    >
                      {label}
                    </button>
                  )}
                </Fragment>
              );
            })}
          </nav>
        </div>
      ) : (
        <div
          role="toolbar"
          aria-label="Task panel views"
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {taskSubPanelActions.map((action) => (
            <Tooltip key={action.id}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="shrink-0 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => onOpenQuickSubView(action.id)}
                >
                  {action.icon}
                  <span className="sr-only @xl:not-sr-only">{action.label}</span>
                  {action.count !== undefined ? (
                    <span className="tabular-nums text-muted-foreground/80">{action.count}</span>
                  ) : null}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={4}>
                {action.count !== undefined ? `${action.label} (${action.count})` : action.label}
              </TooltipContent>
            </Tooltip>
          ))}
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1">
        {hasTrail && topIsTask ? (
          <div className="flex items-center gap-0.5" role="toolbar" aria-label="Task panel views">
            {taskSubPanelActions.map((action) => (
              <Tooltip key={action.id}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    aria-label={action.label}
                    onClick={() => onOpenQuickSubView(action.id)}
                  >
                    {action.icon}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}>{action.label}</TooltipContent>
              </Tooltip>
            ))}
          </div>
        ) : null}
        <Button
          asChild
          variant="outline"
          size="xs"
          className="shrink-0 gap-1"
          data-testid="right-task-open-full"
        >
          <Link
            to={`${createIssueDetailPath(openTaskPathId)}${activeTaskHash}`}
            state={activeTaskIssue ? withIssueDetailHeaderSeed(null, activeTaskIssue) : undefined}
            disableIssueQuicklook
          >
            <span className="sr-only @lg:not-sr-only">Open task</span>
            <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        </Button>
      </div>
    </header>
  );
}
