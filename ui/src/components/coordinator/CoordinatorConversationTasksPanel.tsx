import { useQueryView } from "@/components/QueryView";
import { useMemo, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import {
  TASK_GROUPS,
  TASK_GROUP_LABELS,
  type Agent,
  type CompactIssue,
  type ConversationTaskHandoff,
  type ProjectChatTask,
  type TaskGroup,
} from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { useOptionalCompany } from "@/context/CompanyContext";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { queryKeys } from "@/lib/queryKeys";
import { ChatUpdateLevelMenu } from "./ChatUpdateLevelMenu";
import { useCoordinatorChatTaskHandoffs } from "./CoordinatorChatTaskHandoffs";
import { CoordinatorCreatedTaskLink } from "./CoordinatorTaskCommitment";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

const COLLAPSED_GROUPS: ReadonlySet<TaskGroup> = new Set(["not_started", "resolved"]);
export const CHAT_TASKS_GROUP_PAGE_SIZE = 10;
const PROJECT_TASKS_PAGE_SIZE = 50;

export type SidebarTaskItem = Pick<
  ConversationTaskHandoff,
  "id" | "issueId" | "identifier" | "title" | "status" | "group" | "groupReason" | "assigneeAgentId"
> & {
  createdAt?: string;
  updatedAt?: string;
  displayStatus?: CompactIssue["displayStatus"];
  externalConversationState?: CompactIssue["externalConversationState"];
  blockerAttention?: CompactIssue["blockerAttention"];
};

export function groupSidebarTasks<T extends SidebarTaskItem>(
  items: readonly T[],
  onVisit?: (item: T) => void,
): Array<{ group: TaskGroup; tasks: T[] }> {
  const buckets = new Map<TaskGroup, T[]>();
  for (const item of items) {
    onVisit?.(item);
    const group = item.group ?? "working";
    const bucket = buckets.get(group);
    if (bucket) bucket.push(item);
    else buckets.set(group, [item]);
  }
  const result: Array<{ group: TaskGroup; tasks: T[] }> = [];
  for (const group of TASK_GROUPS) {
    const tasks = buckets.get(group);
    if (tasks && tasks.length > 0) {
      result.push({ group, tasks });
    }
  }
  return result;
}

function TaskGroupSection({
  group,
  tasks,
  searching,
  queryKey,
  hasMoreServerPages,
  isFetchingNextPage,
  onFetchNextPage,
  agentById,
  defaultOpen,
}: {
  group: TaskGroup;
  tasks: SidebarTaskItem[];
  searching: boolean;
  queryKey: string;
  hasMoreServerPages: boolean;
  isFetchingNextPage: boolean;
  onFetchNextPage: () => Promise<unknown> | void;
  agentById: ReadonlyMap<string, Agent>;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen ?? !COLLAPSED_GROUPS.has(group));
  const [pagination, setPagination] = useState({ queryKey, visibleCount: CHAT_TASKS_GROUP_PAGE_SIZE });
  const visibleCount = pagination.queryKey === queryKey ? pagination.visibleCount : CHAT_TASKS_GROUP_PAGE_SIZE;
  const visibleTasks = tasks.slice(0, visibleCount);
  const remainingLoaded = Math.max(0, tasks.length - visibleTasks.length);
  const canLoadMoreFromServer =
    remainingLoaded === 0 && hasMoreServerPages && (group === "resolved" || tasks.length >= CHAT_TASKS_GROUP_PAGE_SIZE);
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
      {visibleTasks.map(task => (
        <CoordinatorCreatedTaskLink
          key={task.id}
          task={task}
          assigneeAgent={task.assigneeAgentId ? agentById.get(task.assigneeAgentId) ?? null : null}
          variant="list"
        />
      ))}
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

function useCompanyAgentMap(companyId: string | null | undefined, enabled: boolean): ReadonlyMap<string, Agent> {
  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId ?? "__none__"),
    enabled: Boolean(companyId) && enabled,
  });
  return useMemo(
    () => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent])),
    [agentsQuery.data],
  );
}

/** The task list is source-conversation scoped, independent of reassignment. */
export function CoordinatorConversationTasksPanel({
  conversationIssueId,
  companyId: providedCompanyId,
}: {
  conversationIssueId: string;
  companyId?: string;
}) {
  const company = useOptionalCompany();
  const companyId = providedCompanyId ?? company?.selectedCompanyId ?? null;
  const tasks = useCoordinatorChatTaskHandoffs(conversationIssueId);
  const tasksView = useQueryView(tasks);
  const waiting = ["loading", "reconnecting"].includes(tasksView.kind);
  const hasAssignedAgents = useMemo(
    () => tasks.handoffs.some((task) => Boolean(task.assigneeAgentId)),
    [tasks.handoffs],
  );
  const agentById = useCompanyAgentMap(companyId, hasAssignedAgents);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const groups = useMemo(() => {
    const visible = tasks.handoffs
      .filter(task => !needle || `${task.identifier ?? ""} ${task.title}`.toLocaleLowerCase().includes(needle))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return groupSidebarTasks(visible);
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
            agentById={agentById}
          />
        ))}
      </div>
    )}
    {!waiting && !(tasksView.kind === "error") && !groups.length && <p className="py-4 text-sm text-muted-foreground">{needle ? "No loaded tasks match this search." : "Tasks created from this conversation will appear here."}</p>}
    {tasks.hasNextPage && <Button variant="outline" disabled={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>{tasks.isFetchingNextPage ? "Loading…" : "Load more tasks"}</Button>}
  </section>;
}

/**
 * Project-scoped task list matching the native CoordinatorConversationTasksPanel structure.
 * Uses server-computed task groups (reading real pending questions, blockers, runs, retries,
 * scheduled checks, and subtasks), cursor pagination across older pages, and server-side search.
 */
export function CoordinatorProjectTasksPanel({
  companyId,
  projectId,
  conversationIssueId,
}: {
  companyId: string;
  projectId: string;
  conversationIssueId?: string | null;
}) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const [query, setQuery] = useState("");
  const serverSearch = query.trim();
  const needle = serverSearch.toLocaleLowerCase();

  const tasksQuery = useInfiniteQuery({
    queryKey: [...queryKeys.issues.listByProject(companyId, projectId), "chat-tasks", userId ?? "", serverSearch] as const,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      projectsApi.listChatTasks(
        projectId,
        {
          companyId,
          cursor: pageParam ?? undefined,
          limit: PROJECT_TASKS_PAGE_SIZE,
          ...(serverSearch ? { q: serverSearch } : {}),
        },
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const tasksView = useQueryView(tasksQuery);
  const waiting = ["loading", "reconnecting"].includes(tasksView.kind);
  const loadedTasks = useMemo<ProjectChatTask[]>(() => {
    const byId = new Map<string, ProjectChatTask>();
    for (const page of tasksQuery.data?.pages ?? []) {
      for (const item of page.items) {
        if (!byId.has(item.id)) byId.set(item.id, item);
      }
    }
    return [...byId.values()];
  }, [tasksQuery.data]);

  const hasAssignedAgents = useMemo(
    () => loadedTasks.some((task) => Boolean(task.assigneeAgentId)),
    [loadedTasks],
  );
  const agentById = useCompanyAgentMap(companyId, hasAssignedAgents);

  const groups = useMemo(() => {
    const visible = needle
      ? loadedTasks.filter((task) => `${task.identifier ?? ""} ${task.title}`.toLocaleLowerCase().includes(needle))
      : loadedTasks;
    return groupSidebarTasks(visible);
  }, [loadedTasks, needle]);

  const hasActiveGroups = groups.some((entry) => !COLLAPSED_GROUPS.has(entry.group));
  const searchingServer = Boolean(serverSearch) && tasksQuery.isPlaceholderData && tasksQuery.isFetching;

  return (
    <section className="space-y-3" aria-label="Project tasks">
      <div className="flex items-center justify-end gap-2">
        <ToolbarSearch
          expandable
          query={query}
          onQueryChange={setQuery}
          label="Search project tasks"
          placeholder="Search tasks or IDs…"
        />
        {conversationIssueId ? <ChatUpdateLevelMenu conversationIssueId={conversationIssueId} /> : null}
      </div>
      {waiting && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
      {tasksView.kind === "error" && (
        <div role="alert" className="space-y-2">
          <p className="text-sm">Tasks couldn’t load.</p>
          <Button variant="outline" onClick={() => void tasksQuery.refetch()}>Retry</Button>
        </div>
      )}
      {groups.length > 0 && (
        <div className="space-y-5 pt-1" data-testid="conversation-tasks-groups">
          {groups.map((entry) => (
            <TaskGroupSection
              key={entry.group}
              {...entry}
              searching={!!needle}
              queryKey={`${projectId}:${needle}`}
              hasMoreServerPages={Boolean(tasksQuery.hasNextPage && !tasksQuery.isPlaceholderData)}
              isFetchingNextPage={tasksQuery.isFetchingNextPage}
              onFetchNextPage={tasksQuery.fetchNextPage}
              agentById={agentById}
              defaultOpen={entry.group === "not_started" && !hasActiveGroups ? true : undefined}
            />
          ))}
        </div>
      )}
      {!waiting && tasksView.kind !== "error" && !groups.length && (
        <p className="py-4 text-sm text-muted-foreground">
          {searchingServer
            ? "Searching project tasks…"
            : needle
              ? "No project tasks match this search."
              : "Tasks in this project will appear here."}
        </p>
      )}
      {tasksQuery.hasNextPage && !tasksQuery.isPlaceholderData && (
        <Button
          variant="outline"
          disabled={tasksQuery.isFetchingNextPage}
          onClick={() => void tasksQuery.fetchNextPage()}
        >
          {tasksQuery.isFetchingNextPage ? "Loading…" : "Load more tasks"}
        </Button>
      )}
    </section>
  );
}
