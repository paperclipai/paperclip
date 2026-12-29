import { useQueryView } from "@/components/QueryView";
import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { TASK_GROUPS, TASK_GROUP_LABELS, type ConversationTaskHandoff, type TaskGroup } from "@paperclipai/shared";
import { ChatUpdateLevelMenu } from "./ChatUpdateLevelMenu";
import { useCoordinatorChatTaskHandoffs } from "./CoordinatorChatTaskHandoffs";
import { CoordinatorCreatedTaskLink } from "./CoordinatorTaskCommitment";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

const COLLAPSED_GROUPS: ReadonlySet<TaskGroup> = new Set(["not_started", "resolved"]);
export const CHAT_TASKS_GROUP_PAGE_SIZE = 10;

function TaskGroupSection({
  group,
  tasks,
  searching,
  queryKey,
  hasMoreServerPages,
  isFetchingNextPage,
  onFetchNextPage,
}: {
  group: TaskGroup;
  tasks: ConversationTaskHandoff[];
  searching: boolean;
  queryKey: string;
  hasMoreServerPages: boolean;
  isFetchingNextPage: boolean;
  onFetchNextPage: () => Promise<unknown> | void;
}) {
  const [open, setOpen] = useState(!COLLAPSED_GROUPS.has(group));
  const [pagination, setPagination] = useState({ queryKey, visibleCount: CHAT_TASKS_GROUP_PAGE_SIZE });
  const visibleCount = pagination.queryKey === queryKey ? pagination.visibleCount : CHAT_TASKS_GROUP_PAGE_SIZE;
  const visibleTasks = tasks.slice(0, visibleCount);
  const remainingLoaded = Math.max(0, tasks.length - visibleTasks.length);
  const canLoadMoreFromServer = remainingLoaded === 0 && hasMoreServerPages && (group === "resolved" || tasks.length >= CHAT_TASKS_GROUP_PAGE_SIZE);
  const showGroupPagination = remainingLoaded > 0 || canLoadMoreFromServer;

  const handleLoadMore = () => {
    setPagination({ queryKey, visibleCount: visibleTasks.length + CHAT_TASKS_GROUP_PAGE_SIZE });
    if (remainingLoaded === 0 && hasMoreServerPages && !isFetchingNextPage) {
      void onFetchNextPage();
    }
  };

  return <Collapsible open={open || searching} onOpenChange={setOpen} data-testid={`conversation-tasks-${group}`}>
    <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate">{TASK_GROUP_LABELS[group]}</span>
        <span className="font-normal">{tasks.length}</span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden />
    </CollapsibleTrigger>
    <CollapsibleContent className="space-y-0.5 pt-0.5">
      {visibleTasks.map(task => <CoordinatorCreatedTaskLink key={task.id} task={task} variant="list" />)}
      {showGroupPagination && (
        <div className="pt-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 w-full justify-start px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
            disabled={remainingLoaded === 0 && isFetchingNextPage}
            data-testid={`conversation-tasks-${group}-load-more`}
            onClick={handleLoadMore}
          >
            {remainingLoaded > 0
              ? `Show more (${remainingLoaded}${hasMoreServerPages ? "+" : ""} remaining)`
              : isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
    </CollapsibleContent>
  </Collapsible>;
}

/** The task list is source-conversation scoped, independent of reassignment. */
export function CoordinatorConversationTasksPanel({ conversationIssueId }: { conversationIssueId: string }) {
  const tasks = useCoordinatorChatTaskHandoffs(conversationIssueId);
  const tasksView = useQueryView(tasks);
  const waiting = ["loading", "reconnecting"].includes(tasksView.kind);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const groups = useMemo(() => {
    const visible = tasks.handoffs
      .filter(task => !needle || `${task.identifier ?? ""} ${task.title}`.toLocaleLowerCase().includes(needle))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return TASK_GROUPS.map(group => ({ group, tasks: visible.filter(task => (task.group ?? "working") === group) })).filter(entry => entry.tasks.length);
  }, [tasks.handoffs, needle]);
  return <section className="space-y-3" aria-label="Tasks from this conversation">
    <div className="flex items-center justify-end gap-2">
      <ToolbarSearch expandable query={query} onQueryChange={setQuery} label="Search conversation tasks" placeholder="Search tasks or IDs…" />
      <ChatUpdateLevelMenu conversationIssueId={conversationIssueId} />
    </div>
    {waiting && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
    {(tasksView.kind === "error") && <div role="alert" className="space-y-2"><p className="text-sm">Tasks couldn’t load.</p><Button variant="outline" onClick={() => void tasks.refetch()}>Retry</Button></div>}
    {groups.length > 0 && (
      <div className="space-y-5 pt-1" data-testid="conversation-tasks-groups">
        {groups.map(entry => (
          <TaskGroupSection
            key={entry.group}
            {...entry}
            searching={!!needle}
            queryKey={`${conversationIssueId}:${needle}`}
            hasMoreServerPages={!!tasks.hasNextPage}
            isFetchingNextPage={!!tasks.isFetchingNextPage}
            onFetchNextPage={tasks.fetchNextPage}
          />
        ))}
      </div>
    )}
    {!waiting && !(tasksView.kind === "error") && !groups.length && <p className="py-4 text-sm text-muted-foreground">{needle ? "No loaded tasks match this search." : "Tasks created from this conversation will appear here."}</p>}
    {tasks.hasNextPage && <Button variant="outline" disabled={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>{tasks.isFetchingNextPage ? "Loading…" : "Load more tasks"}</Button>}
  </section>;
}
