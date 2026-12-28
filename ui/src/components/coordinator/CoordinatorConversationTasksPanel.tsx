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

function TaskGroupSection({ group, tasks, searching }: { group: TaskGroup; tasks: ConversationTaskHandoff[]; searching: boolean }) {
  const [open, setOpen] = useState(!COLLAPSED_GROUPS.has(group));
  return <Collapsible open={open || searching} onOpenChange={setOpen} data-testid={`conversation-tasks-${group}`}>
    <CollapsibleTrigger className="group flex w-full items-center gap-1.5 rounded-md py-1 text-left text-sm font-medium hover:text-foreground">
      <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden />
      {TASK_GROUP_LABELS[group]}<span className="font-normal text-muted-foreground">{tasks.length}</span>
    </CollapsibleTrigger>
    <CollapsibleContent className="space-y-2 pt-1">
      {tasks.map(task => <div key={task.id} className="overflow-hidden rounded-xl border border-border bg-card"><CoordinatorCreatedTaskLink task={task} /></div>)}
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
  return <section className="space-y-4" aria-label="Tasks from this conversation">
    <div className="flex items-center justify-between gap-2"><h2 className="text-lg font-medium">Tasks</h2><ChatUpdateLevelMenu conversationIssueId={conversationIssueId} /></div>
    <ToolbarSearch query={query} onQueryChange={setQuery} label="Search conversation tasks" placeholder="Search tasks or IDs…" />
    {waiting && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
    {(tasksView.kind === "error") && <div role="alert" className="space-y-2"><p className="text-sm">Tasks couldn’t load.</p><Button variant="outline" onClick={() => void tasks.refetch()}>Retry</Button></div>}
    {groups.map(entry => <TaskGroupSection key={entry.group} {...entry} searching={!!needle} />)}
    {!waiting && !(tasksView.kind === "error") && !groups.length && <p className="py-4 text-sm text-muted-foreground">{needle ? "No loaded tasks match this search." : "Tasks created from this conversation will appear here."}</p>}
    {tasks.hasNextPage && <Button variant="outline" disabled={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>{tasks.isFetchingNextPage ? "Loading…" : "Load more tasks"}</Button>}
  </section>;
}
