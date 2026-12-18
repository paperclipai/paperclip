import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue, IssueComment } from "@paperclipai/shared";
import { ArrowUpRight } from "lucide-react";
import { issuesApi } from "@/api/issues";
import { AgentAvatar } from "@/components/AgentAvatar";
import { deriveInitials } from "@/components/Identity";
import { isLockedIssueStub } from "@/components/LockedIssueChip";
import { MarkdownBody } from "@/components/MarkdownBody";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { StatusIcon } from "@/components/StatusIcon";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { useTaskPanelPeople, type TaskPanelPerson } from "@/hooks/useTaskPanelPeople";
import { useOptionalCompany } from "@/context/CompanyContext";
import { workContentClassForCompany } from "@/lib/analytics/privacy";
import { taskPanelVisibleStatus } from "@/lib/task-panel-browse";
import { createIssueDetailPath, withIssueDetailHeaderSeed } from "@/lib/issueDetailBreadcrumb";
import { getIssueDetailQueryOptions, ISSUE_DETAIL_STALE_TIME_MS } from "@/lib/issueDetailCache";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { taskStatusIconProps, taskStatusLabel } from "@/lib/task-status-presentation";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";

export const TASK_PANEL_READER_UPDATE_LIMIT = 30;

interface TaskUpdate {
  id: string;
  author: TaskPanelPerson;
  at: Date | string;
  body: string;
  note?: string;
}

export function taskPanelReaderUpdates(
  issue: Pick<Issue, "id" | "description" | "createdAt" | "createdByAgentId" | "createdByUserId">,
  comments: readonly IssueComment[],
  person: (agentId: string | null | undefined, userId: string | null | undefined, fallback: string) => TaskPanelPerson,
): TaskUpdate[] {
  const updates: TaskUpdate[] = comments
    .filter((comment) => !comment.deletedAt && comment.body.trim().length > 0)
    .map((comment) => ({
      id: comment.id,
      author: person(comment.authorAgentId ?? comment.derivedAuthorAgentId, comment.authorUserId, "System"),
      at: comment.createdAt,
      body: comment.body,
    }))
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  if (issue.description?.trim() && comments.length < TASK_PANEL_READER_UPDATE_LIMIT) {
    updates.push({
      id: `${issue.id}:description`,
      author: person(issue.createdByAgentId, issue.createdByUserId, "Board"),
      at: issue.createdAt,
      body: issue.description,
      note: "Created the task",
    });
  }
  return updates;
}

function Update({ update }: { update: TaskUpdate }) {
  const { author } = update;
  return (
    <li className="flex min-w-0 flex-col gap-2.5 border-t border-border py-5 first:border-t-0 first:pt-0 last:pb-0">
      <header className="flex items-center gap-2 text-sm">
        {author.agent ? (
          <AgentAvatar agent={author.agent} size={24} />
        ) : (
          <Avatar size="sm">
            {author.image ? <AvatarImage src={author.image} alt="" /> : null}
            <AvatarFallback>{deriveInitials(author.name)}</AvatarFallback>
          </Avatar>
        )}
        <span className="min-w-0 truncate font-semibold">{author.name}</span>
        <time className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground" dateTime={new Date(update.at).toISOString()}>
          {timeAgo(update.at)}
        </time>
      </header>
      {update.note ? <p className="text-xs text-muted-foreground">{update.note}</p> : null}
      <MarkdownBody className="min-w-0 text-sm">{update.body}</MarkdownBody>
    </li>
  );
}

function OpenTaskPill({ issue, pathId }: { issue: Issue | null; pathId: string }) {
  return (
    <div className="sticky -bottom-4 -mb-4 bg-card pt-1 pb-4 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-4 before:bg-linear-to-t before:from-card before:to-transparent">
      <Button asChild variant="default" className="h-11 w-full rounded-full text-sm font-medium">
        <Link
          to={createIssueDetailPath(pathId)}
          state={issue ? withIssueDetailHeaderSeed(null, issue) : undefined}
          disableIssueQuicklook
        >
          Open task
          <ArrowUpRight aria-hidden />
        </Link>
      </Button>
    </div>
  );
}

export function TaskPanelReader({ taskRef }: { taskRef: string }) {
  const queryClient = useQueryClient();
  const issueQuery = useQuery({
    ...getIssueDetailQueryOptions(queryClient, taskRef),
    staleTime: ISSUE_DETAIL_STALE_TIME_MS,
  });
  const issue = issueQuery.data ?? null;
  const commentsQuery = useQuery({
    queryKey: [...queryKeys.issues.comments(issue?.id ?? taskRef), "side-panel-reader", TASK_PANEL_READER_UPDATE_LIMIT] as const,
    queryFn: ({ signal }) =>
      issuesApi.listComments(issue!.id, { order: "desc", limit: TASK_PANEL_READER_UPDATE_LIMIT }, { signal }),
    enabled: Boolean(issue),
  });
  const selectedCompanyId = useOptionalCompany()?.selectedCompanyId;
  const issueView = useQueryView(issueQuery);
  const commentsView = useQueryView(commentsQuery);
  const { person, assigneeName } = useTaskPanelPeople(issue?.companyId ?? "");

  if (!issue) {
    return (
      <div className="flex min-h-full flex-col">
        <div className="flex-1">
          {issueView.kind === "error" ? (
            <QueryErrorState error={issueView.error} action="load this task" onRetry={issueView.retry} retrying={issueView.isFetching} />
          ) : (
            <p role="status" className="text-sm text-muted-foreground">Loading task…</p>
          )}
        </div>
        <OpenTaskPill issue={null} pathId={taskRef} />
      </div>
    );
  }

  const pathId = issue.identifier ?? issue.id;
  const comments = commentsQuery.data;
  const updates = comments ? taskPanelReaderUpdates(issue, comments, person) : [];
  const capped = (comments?.length ?? 0) >= TASK_PANEL_READER_UPDATE_LIMIT;
  const parent = issue.parentId ? issue.ancestors?.[0] ?? null : null;
  const detailState = withIssueDetailHeaderSeed(null, issue);
  const status = taskPanelVisibleStatus(issue);

  return (
    <div className="flex min-h-full flex-col">
      <header className="flex flex-col gap-2.5 border-b border-border pb-4">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <StatusIcon {...taskStatusIconProps(issue)} size="sm" className="shrink-0" />
          <span className="text-foreground">{taskStatusLabel(status)}</span>
          <span aria-hidden>·</span>
          <span className="font-mono">{pathId === issue.id ? issue.id.slice(0, 8) : pathId}</span>
          <time className="ml-auto tabular-nums" dateTime={new Date(issue.updatedAt).toISOString()}>
            Updated {timeAgo(issue.updatedAt)}
          </time>
        </div>
        <h2 className="text-base font-semibold leading-6 text-balance">
          <Link
            to={createIssueDetailPath(pathId)}
            state={detailState}
            disableIssueQuicklook
            className={cn("rounded-sm text-inherit no-underline outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring", workContentClassForCompany(issue.companyId, selectedCompanyId))}
          >
            {issue.title}
          </Link>
        </h2>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {assigneeName(issue)}
            {parent && !isLockedIssueStub(parent) ? (
              <>
                {" · Subtask of "}
                <Link
                  to={createIssueDetailPath(parent.identifier ?? parent.id)}
                  className="rounded-sm font-mono text-inherit underline decoration-muted-foreground/60 underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {parent.identifier ?? parent.title}
                </Link>
              </>
            ) : null}
          </span>
          {updates.length > 1 ? (
            <span className="ml-auto shrink-0 tabular-nums">
              {capped ? `Latest ${updates.length} updates` : `${updates.length} updates, newest first`}
            </span>
          ) : null}
        </div>
      </header>
      <div className="flex-1 pt-5 pb-5">
        {!comments ? (
          commentsView.kind === "error" ? (
            <QueryErrorState error={commentsView.error} action="load this task's updates" onRetry={commentsView.retry} retrying={commentsView.isFetching} />
          ) : (
            <p role="status" className="text-sm text-muted-foreground">Loading updates…</p>
          )
        ) : updates.length > 0 ? (
          <ol className="flex list-none flex-col p-0" aria-label={`Updates on ${pathId}, newest first`}>
            {updates.map((update) => (
              <Update key={update.id} update={update} />
            ))}
          </ol>
        ) : (
          <p className="text-sm text-muted-foreground">No updates on this task yet.</p>
        )}
      </div>
      <OpenTaskPill issue={issue} pathId={pathId} />
    </div>
  );
}
