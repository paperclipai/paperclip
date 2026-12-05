import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue, IssueComment } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { activityApi } from "@/api/activity";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { TaskChatThread } from "@/components/TaskChatThread";
import { FileViewerProvider, type FileViewerUrlState, type FileViewerFolderState } from "@/context/FileViewerContext";
import { useCompanyLiveEvent, useHasCompanyLiveConnection, useTaskRunLiveUpdates } from "@/context/LiveUpdatesProvider";
import { useConversationHistoryPages } from "@/hooks/useConversationHistoryPages";
import { fetchRecentIssueRunWindow, recentIssueRunWindowQueryKey } from "@/lib/issue-chat-history-queries";
import { getIssueRecentCommentsQueryOptions, mergeWindowComments } from "@/lib/issue-comment-window-query";
import { resolveIssueActiveRun, shouldTrackIssueActiveRun } from "@/lib/issueActiveRun";
import { liveRunRefetchInterval } from "@/lib/live-runs-cache";
import { useCompany } from "@/context/CompanyContext";
import { Link } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import type { TaskConversationTarget } from "@/lib/task-conversation-target";
import { nativeConversationCandidateRunIds, nativeConversationContinuationStarted, nativeConversationIsWaiting } from "@/lib/task-conversation-continuation";

const EMPTY_COMMENTS: IssueComment[] = [];

export function TaskConversationPanel({ issue, target, requestId, currentUserId, onResponse, onOpenFile, onOpenFolder }: {
  issue: Issue;
  target?: TaskConversationTarget;
  requestId?: number;
  currentUserId: string | null;
  onResponse?: () => void;
  onOpenFile?: (file: FileViewerUrlState) => void;
  onOpenFolder?: (folder: FileViewerFolderState) => void;
}) {
  const { id, companyId } = issue;
  const { companies } = useCompany();
  const companyPrefix = companies.find(company => company.id === companyId)?.issuePrefix ?? target?.companyPrefix;
  const sourceHref = `${companyPrefix ? `/${encodeURIComponent(companyPrefix)}` : ""}/issues/${encodeURIComponent(issue.identifier ?? id)}`;
  const client = useQueryClient();
  const container = useRef<HTMLDivElement>(null);
  const [responseId, setResponseId] = useState<string | undefined>(target?.interactionId);
  const hasLiveConnection = useHasCompanyLiveConnection(companyId);
  const conversationRefetchInterval = hasLiveConnection ? false : 5000;
  const comments = useQuery({
    ...getIssueRecentCommentsQueryOptions(client, id),
    refetchInterval: conversationRefetchInterval,
  });
  const recentComments = comments.data?.comments ?? EMPTY_COMMENTS;
  const earlier = useConversationHistoryPages(id, Boolean(comments.data), comments.data?.oldestCommentId, recentComments);
  const commentId = target?.commentId;
  const visibleComments = useMemo(
    () => mergeWindowComments(recentComments, ...(earlier.data?.pages.map(page => page.comments) ?? [])),
    [recentComments, earlier.data],
  );
  const linkedComment = useQuery({
    queryKey: [...queryKeys.issues.comments(id), "comment", commentId],
    queryFn: ({ signal }) => issuesApi.getComment(id, commentId!, { signal }),
    enabled: Boolean(commentId && comments.data && !visibleComments.some(comment => comment.id === commentId)),
  });
  const history = useMemo(
    () => linkedComment.data ? mergeWindowComments(visibleComments, [linkedComment.data]) : visibleComments,
    [visibleComments, linkedComment.data],
  );
  const hasEarlier = earlier.data ? earlier.hasNextPage : comments.data?.hasMore;
  const historyError = earlier.error ? describeError(earlier.error, { action: "load earlier messages" }) : null;
  const interactions = useQuery({
    queryKey: queryKeys.issues.interactions(id),
    queryFn: () => issuesApi.listInteractions(id),
    refetchInterval: conversationRefetchInterval,
  });
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
  });
  const agentMap = useMemo(() => new Map(agents.data?.map(agent => [agent.id, agent])), [agents.data]);
  const anchor = target?.interactionId ? `interaction-${target.interactionId}`
    : target?.commentId ? `comment-${target.commentId}` : null;
  const response = interactions.data?.find(card => card.id === responseId &&
    ["answered", "accepted", "rejected"].includes(card.status));
  const checkContinuation = Boolean(response && response.continuationPolicy !== "none");
  const liveIssue = useQuery({
    queryKey: queryKeys.issues.detail(id),
    queryFn: () => issuesApi.get(id),
    refetchInterval: checkContinuation ? 5000 : false,
  });
  const source = liveIssue.data ?? issue;
  const connected = useTaskRunLiveUpdates({ companyId, issueId: id, issueQueryRef: id, assigneeAgentId: source.assigneeAgentId });
  const liveRuns = useQuery({
    queryKey: queryKeys.issues.liveRuns(id),
    queryFn: () => heartbeatsApi.liveRunsForIssue(id),
    refetchInterval: query => liveRunRefetchInterval(connected, query.state, 3000),
  });
  const activeRun = useQuery({
    queryKey: queryKeys.issues.activeRun(id),
    queryFn: () => heartbeatsApi.activeRunForIssue(id),
    enabled: shouldTrackIssueActiveRun(source),
    refetchInterval: query => liveRuns.data?.length ? false : liveRunRefetchInterval(connected, query.state, 3000),
  });
  const linkedRuns = useQuery({
    queryKey: recentIssueRunWindowQueryKey(id),
    queryFn: () => fetchRecentIssueRunWindow(client, id, { conversationMode: true }),
    refetchInterval: connected ? false : 5000,
  });
  useCompanyLiveEvent(event => {
    if (event.companyId !== companyId || event.payload.issueId !== id ||
      (event.type !== "heartbeat.run.queued" && event.type !== "heartbeat.run.status")) return;
    void client.invalidateQueries({ queryKey: recentIssueRunWindowQueryKey(id) });
    if (event.type === "heartbeat.run.status") void comments.refetch();
  });
  const relatedRuns = useQuery({
    queryKey: queryKeys.issues.runs(id),
    queryFn: () => activityApi.runsForIssue(id),
    enabled: checkContinuation,
    refetchInterval: checkContinuation ? 5000 : false,
  });
  const relatedActivity = useQuery({
    queryKey: queryKeys.issues.activity(id),
    queryFn: () => activityApi.forIssue(id),
    enabled: checkContinuation && response?.kind === "ask_user_questions",
    refetchInterval: checkContinuation ? 5000 : false,
  });
  const delivery = relatedActivity.data?.find(event => event.action === "issue.question_response_delivered" &&
    event.details?.interactionId === response?.id);
  const deliveredRunId = typeof delivery?.details?.targetRunId === "string" ? delivery.details.targetRunId : null;
  const resolvedAt = response?.resolvedAt ? new Date(response.resolvedAt).getTime() : Number.NaN;
  const runIds = useMemo(() => nativeConversationCandidateRunIds(
    relatedRuns.data ?? [], source.assigneeAgentId, resolvedAt, deliveredRunId,
  ), [deliveredRunId, relatedRuns.data, resolvedAt, source.assigneeAgentId]);
  const continuation = useQuery({
    queryKey: ["task-conversation", "continuation", id, response?.id, source.assigneeAgentId, runIds],
    enabled: checkContinuation && Boolean(liveIssue.data) && runIds.length > 0,
    queryFn: async () => {
      if (!response || !liveIssue.data) return false;
      const detail = await Promise.allSettled(runIds.map(runId => heartbeatsApi.get(runId)));
      return detail.some(result => result.status === "fulfilled" &&
        nativeConversationContinuationStarted(result.value, source, response, deliveredRunId));
    },
    refetchInterval: query => query.state.data ? false : 5000,
  });
  const consumed = useRef<number | undefined>(undefined);

  useEffect(() => {
    const root = container.current;
    if (!root || !anchor || requestId === undefined || consumed.current === requestId) return;
    const locate = () => {
      const element = root.querySelector<HTMLElement>(`#${CSS.escape(anchor)}`);
      if (!element) return false;
      consumed.current = requestId;
      element.scrollIntoView({ block: "nearest" });
      if (element instanceof HTMLButtonElement) element.focus({ preventScroll: true });
      return true;
    };
    if (locate()) return;
    const observer = new MutationObserver(() => {
      if (locate()) observer.disconnect();
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [anchor, requestId, comments.isPending, interactions.isPending]);

  useEffect(() => {
    setResponseId(target?.interactionId);
  }, [requestId, target?.interactionId]);

  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.issues.comments(id) }),
      client.invalidateQueries({ queryKey: queryKeys.issues.interactions(id) }),
      client.invalidateQueries({ queryKey: queryKeys.issues.detail(id) }),
    ]);
  };
  const resolve = async (interactionId: string, write: Promise<unknown>) => {
    await write;
    setResponseId(interactionId);
    onResponse?.();
    await refresh();
  };
  const sourceDenied = liveIssue.error instanceof ApiError && [401, 403, 404].includes(liveIssue.error.status);
  const unavailable = comments.isError || interactions.isError || sourceDenied;

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={`Conversation ${issue.identifier ?? id}`}>
      <div className="shrink-0 border-b px-4 py-2 text-sm">
        <Link to={sourceHref}>{issue.identifier ?? "Open task"} · {issue.title}</Link>
        {response && (
          <div role="status" className="mt-1 text-xs text-muted-foreground">
            <div>Response recorded</div>
            <div>{!checkContinuation ? "No continuation requested" :
              continuation.data ? "Task continuation started" :
              liveIssue.data && nativeConversationIsWaiting(liveIssue.data, Date.now())
                ? "Task is waiting for a recorded dependency or next check" : "Task continuation not yet verified"}</div>
          </div>
        )}
      </div>
      {unavailable ? (
        <p role="alert" className="p-4 text-sm">
          Could not load task conversation.{" "}
          <button className="underline" type="button" onClick={() => { void refresh(); }}>Retry</button>
        </p>
      ) : (
        <div ref={container} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <FileViewerProvider issueId={id} enabled={Boolean(onOpenFile)} taskPath={sourceHref} onOpenFile={onOpenFile} onOpenFolder={onOpenFolder}>
            <TaskChatThread
              issueId={id}
              companyId={companyId}
              projectId={issue.projectId}
              issueStatus={source.status}
              issueAssigneeAgentId={source.assigneeAgentId}
              currentUserId={currentUserId}
              agentMap={agentMap}
              comments={history}
              linkedRuns={linkedRuns.data?.runs}
              liveRuns={liveRuns.data}
              activeRun={resolveIssueActiveRun(source, activeRun.data ?? null, liveRuns.data)}
              onRefreshLatestComments={() => { void comments.refetch(); }}
              threadHeader={hasEarlier || historyError ? (
                <div className="text-center text-sm">
                  {historyError && <p role="alert" className="text-destructive">{historyError.title}. {historyError.body}</p>}
                  <button type="button" className="rounded px-3 py-2 hover:underline" disabled={earlier.isFetching}
                    onClick={() => { void (historyError && !earlier.isFetchNextPageError ? earlier.refetch() : earlier.load()); }}>
                    {earlier.isFetching ? "Loading earlier messages…" : historyError ? "Retry earlier messages" : "Load earlier messages"}
                  </button>
                </div>
              ) : undefined}
              interactions={interactions.data ?? []}
              openInteraction={target?.interactionId && requestId !== undefined ? { id: target.interactionId, requestId } : undefined}
              initialHistoryPending={comments.isPending || interactions.isPending}
              draftKey={`paperclip:issue-comment-draft:${id}`}
              onAdd={async (body, reopen, _reassignment, attachmentIds, requestId, _runSettings, nativeCommand) => {
                await issuesApi.addComment(id, body, reopen, undefined, attachmentIds, requestId, nativeCommand);
                await refresh();
              }}
              onAcceptInteraction={(card, selectedClientKeys, selectedOptionIds) =>
                resolve(card.id, issuesApi.acceptInteraction(id, card.id, { selectedClientKeys, selectedOptionIds }))}
              onSkipInteraction={card => resolve(card.id, issuesApi.skipInteraction(id, card.id))}
              onDismissInteraction={card => resolve(card.id, issuesApi.dismissInteraction(id, card.id))}
              onRejectInteraction={(card, reason) => resolve(card.id, issuesApi.rejectInteraction(id, card.id, reason))}
              onSubmitInteractionAnswers={(card, answers) =>
                resolve(card.id, issuesApi.respondToInteraction(id, card.id, { answers }))}
              onSubmitInteractionVerdicts={(card, verdicts) =>
                resolve(card.id, issuesApi.submitInteractionVerdicts(id, card.id, verdicts))}
            />
          </FileViewerProvider>
        </div>
      )}
    </section>
  );
}
