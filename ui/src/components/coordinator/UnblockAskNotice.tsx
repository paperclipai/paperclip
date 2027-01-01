import { Fragment, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import { ISSUE_PRIORITIES, type AttentionHeldUpTask, type AttentionItem, type IssueLockedStub, type IssueRelationIssueSummary } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { IssueReferencePill } from "@/components/IssueReferencePill";
import { isLockedIssueStub } from "@/components/LockedIssueChip";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { unblockHeldUp } from "@/lib/coordinator-attention";
import { cn } from "@/lib/utils";
import { getIssueDetailQueryOptions } from "@/lib/issueDetailCache";

type BlockerDetail = Extract<NonNullable<AttentionItem["detail"]>, { kind: "blocker" }>;

function inSentence(parts: ReactNode[]): ReactNode {
  return parts.map((part, index) => (
    <Fragment key={index}>
      {index === 0 ? null : index === parts.length - 1 ? " and " : ", "}
      {part}
    </Fragment>
  ));
}

export const HELD_UP_LIST_BATCH = 20;

const isOpen = (status: string | null | undefined) => status !== "done" && status !== "cancelled";

const priorityRank = (priority: string | null | undefined) => {
  const index = (ISSUE_PRIORITIES as readonly string[]).indexOf(priority ?? "");
  return index === -1 ? ISSUE_PRIORITIES.length : index;
};
const createdTime = (createdAt: Date | string | null | undefined) => {
  const time = createdAt ? new Date(createdAt).getTime() : Number.NaN;
  return Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
};

export function openHeldUpTasks(tasks: ReadonlyArray<IssueRelationIssueSummary | IssueLockedStub>): IssueRelationIssueSummary[] {
  const keyed: Array<{ task: IssueRelationIssueSummary; rank: number; created: number }> = [];
  for (const entry of tasks) {
    if (isLockedIssueStub(entry) || entry.hidden || !isOpen(entry.status)) continue;
    keyed.push({ task: entry, rank: priorityRank(entry.priority), created: createdTime(entry.createdAt) });
  }
  keyed.sort((left, right) => left.rank - right.rank || left.created - right.created || left.task.id.localeCompare(right.task.id));
  return keyed.map((entry) => entry.task);
}

function HeldUpMore({ issueId, issueLabel, moreCount, behindCount }: { issueId: string; issueLabel: string; moreCount: number; behindCount: number }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(HELD_UP_LIST_BATCH);
  const issue = useQuery({ ...getIssueDetailQueryOptions(queryClient, issueId), enabled: open });
  const loadedBlocks = issue.data?.blocks;
  const blocks = useMemo(() => openHeldUpTasks(loadedBlocks ?? []), [loadedBlocks]);
  const heldUpCount = issue.data ? blocks.length : moreCount;
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setShown(HELD_UP_LIST_BATCH);
  };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-unblock-held-up-more
          className="text-foreground underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {moreCount} more
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className={cn("w-80 p-0", ANALYTICS_MASK_CLASS)} data-unblock-held-up-list>
        <p data-unblock-held-up-heading className="border-b border-border px-3 py-2 text-sm font-medium">
          {issueLabel} holds up {heldUpCount} {heldUpCount === 1 ? "task" : "tasks"}
        </p>
        <div className="max-h-64 overflow-y-auto py-1">
          {issue.isLoading ? <p className="px-3 py-2 text-xs text-muted-foreground">Loading…</p> : null}
          {issue.data && blocks.length === 0 ? <p className="px-3 py-2 text-xs text-muted-foreground">None of them are open now.</p> : null}
          {blocks.slice(0, shown).map((entry) => (
            <div key={entry.id} data-unblock-held-up-row className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-sm">
              <IssueReferencePill issue={entry} />
              <span className="min-w-0 truncate">{entry.title}</span>
            </div>
          ))}
          {blocks.length > shown ? (
            <button
              type="button"
              data-unblock-held-up-show-more
              onClick={() => setShown((count) => count + HELD_UP_LIST_BATCH)}
              className="w-full px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Show more
            </button>
          ) : null}
        </div>
        {issue.error ? (
          <p role="alert" className="border-t border-border px-3 py-2 text-xs text-destructive">
            {issue.data ? "Couldn't refresh this list, so it may be out of date. " : "Couldn't load the list. "}
            {describeError(issue.error, { action: issue.data ? "refresh the list" : "load the list" }).body} Open {issueLabel} to see it.
          </p>
        ) : null}
        {behindCount > 0 ? (
          <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
            {behindCount} more {behindCount === 1 ? "task is" : "tasks are"} waiting behind these (tasks they block, and their subtasks).
          </p>
        ) : null}
        <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">The same list is in {issueLabel} → Properties → Blocking.</p>
      </PopoverContent>
    </Popover>
  );
}

export function UnblockAskNotice({ item, detail, assignee }: { item: AttentionItem; detail: BlockerDetail; assignee: string | null }) {
  const task = {
    id: item.subject.id,
    identifier: item.subject.identifier ?? null,
    title: item.subject.title ?? item.subject.identifier ?? "Task",
    status: item.subject.status ?? undefined,
  };
  const taskLabel = task.identifier ?? "this task";
  const { named, moreCount, behindCount } = unblockHeldUp(detail);
  const heldUp: ReactNode[] = named.map((entry: AttentionHeldUpTask) => <IssueReferencePill key={entry.id} issue={entry} />);
  if (moreCount > 0) {
    heldUp.push(<HeldUpMore key="more" issueId={task.id} issueLabel={taskLabel} moreCount={moreCount} behindCount={behindCount} />);
  }
  return (
    <div className={cn("overflow-hidden rounded-md border border-destructive/20", ANALYTICS_MASK_CLASS)}>
      <div className="flex gap-2.5 bg-destructive/10 px-3.5 py-3 text-sm text-foreground">
        <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
        <div data-unblock-ask className="min-w-0 flex-1">
          <span className="font-semibold">Needed from you:</span>{" "}
          <MarkdownBody>{detail.unblockAction ?? ""}</MarkdownBody>
        </div>
      </div>
      <p data-unblock-ask-context className="border-t border-destructive/15 bg-background py-2 pl-10 pr-3.5 text-xs leading-6 text-muted-foreground">
        Asked in <IssueReferencePill issue={task} />
        {assignee ? ` · assigned to ${assignee}` : null}
        {heldUp.length > 0 ? <> · holds up {inSentence(heldUp)}</> : null}
        {heldUp.length > 0 && behindCount > 0 ? ` · ${behindCount} more waiting behind ${(detail.heldUpDirectCount ?? 0) === 1 ? "it" : "those"}` : null}
      </p>
    </div>
  );
}
