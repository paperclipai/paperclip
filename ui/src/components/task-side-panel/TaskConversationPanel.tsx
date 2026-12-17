import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND, type Issue, type IssueComment } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { activityApi } from "@/api/activity";
import { classifyError, describeError } from "@/api/errors";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { TaskChatThread } from "@/components/TaskChatThread";
import { FileViewerProvider, type FileViewerUrlState, type FileViewerFolderState } from "@/context/FileViewerContext";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import { useCompanyLiveEvent, useHasCompanyLiveConnection, useTaskRunLiveUpdates } from "@/context/LiveUpdatesProvider";
import { useConversationHistoryPages } from "@/hooks/useConversationHistoryPages";
import { useIssueWorkProducts } from "@/hooks/useIssueWorkProducts";
import { fetchRecentIssueRunWindow, recentIssueRunWindowQueryKey } from "@/lib/issue-chat-history-queries";
import { getIssueRecentCommentsQueryOptions, mergeWindowComments } from "@/lib/issue-comment-window-query";
import { resolveIssueActiveRun, shouldTrackIssueActiveRun } from "@/lib/issueActiveRun";
import { liveRunRefetchInterval } from "@/lib/live-runs-cache";
import { useCompany } from "@/context/CompanyContext";
import { Link } from "@/lib/router";
import { retryTransientOnly } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { linkedCommentVisibility, type TaskConversationTarget } from "@/lib/task-conversation-target";
import { nativeConversationCandidateRunIds, nativeConversationContinuationStarted, nativeConversationIsWaiting } from "@/lib/task-conversation-continuation";

const EMPTY_COMMENTS: IssueComment[] = [];

function isReadDenied(error: Error | null | undefined): error is Error {
  return Boolean(error && ["auth", "forbidden", "not_found"].includes(classifyError(error)));
}

export function TaskConversationPanel({ issue, target, requestId, currentUserId, onResponse, onOpenFile, onOpenFolder, onOpenTextAttachment }: {
  issue: Issue;
  target?: TaskConversationTarget;
  requestId?: number;
  currentUserId: string | null;
  onResponse?: () => void;
  onOpenFile?: (file: FileViewerUrlState) => void;
  onOpenFolder?: (folder: FileViewerFolderState) => void;
  /** Opens one of this task's text attachments; never inherit the host task's handler. */
  onOpenTextAttachment?: (attachmentId: string, title: string) => void;
}) {
  const { id, companyId } = issue;
  const { companies } = useCompany();
  const companyPrefix = companies.find(company => company.id === companyId)?.issuePrefix ?? target?.companyPrefix;
  const taskBase = `${companyPrefix ? `/${encodeURIComponent(companyPrefix)}` : ""}/issues`;
  const sourceHref = `${taskBase}/${encodeURIComponent(issue.identifier ?? id)}`;
  const client = useQueryClient();
  const readKeys = useMemo(() => ({
    comments: getIssueRecentCommentsQueryOptions(client, id),
    interactions: queryKeys.issues.interactions(id),
    detail: queryKeys.issues.detail(id),
    pause: ["issues", "tree-control-state", id] as const,
  }), [client, id]);
  const [deniedReads, setDeniedReads] = useState(() => new Map<string, Error>());
  useEffect(() => {
    const cache = client.getQueryCache();
    const keys = [readKeys.comments.queryKey, readKeys.interactions, readKeys.detail, readKeys.pause];
    const hashes = new Set(keys.map(hashKey));
    const store = (hash: string, error?: Error) => {
      setDeniedReads(previous => {
        if (previous.get(hash) === error) return previous;
        const next = new Map(previous);
        if (error) next.set(hash, error);
        else next.delete(hash);
        return next;
      });
    };
    for (const key of keys) {
      const error = client.getQueryState(key)?.error;
      if (isReadDenied(error)) store(hashKey(key), error);
    }
    return cache.subscribe(event => {
      if (event.type !== "updated" || !hashes.has(event.query.queryHash)) return;
      const { action } = event;
      if (action.type === "error" && isReadDenied(action.error)) store(event.query.queryHash, action.error);
      if (action.type === "success" && !action.manual) store(event.query.queryHash);
    });
  }, [client, readKeys]);
  const container = useRef<HTMLDivElement>(null);
  const [responseId, setResponseId] = useState<string | undefined>(target?.interactionId);
  const hasLiveConnection = useHasCompanyLiveConnection(companyId);
  const conversationRefetchInterval = hasLiveConnection ? false : 5000;
  const comments = useQuery({
    ...readKeys.comments,
    refetchInterval: conversationRefetchInterval,
  });
  const recentComments = comments.data?.comments ?? EMPTY_COMMENTS;
  const earlier = useConversationHistoryPages(id, Boolean(comments.data), comments.data?.oldestCommentId, recentComments);
  const commentId = target?.commentId;
  const visibleComments = useMemo(
    () => mergeWindowComments(recentComments, ...(earlier.data?.pages.map(page => page.comments) ?? [])),
    [recentComments, earlier.data],
  );
  const windowTarget = commentId ? visibleComments.find(comment => comment.id === commentId) : undefined;
  const linkedComment = useQuery<IssueComment, Error>({
    queryKey: [...queryKeys.issues.comments(id), "comment", commentId],
    queryFn: ({ signal }) => issuesApi.getComment(id, commentId!, { signal }),
    enabled: Boolean(commentId && comments.data && !windowTarget),
    retry: retryTransientOnly(0),
  });
  const { error: targetError, deleted: targetDeleted, hidden: hideTarget } = linkedCommentVisibility(windowTarget, linkedComment);
  const retryTarget = Boolean(targetError && !isReadDenied(targetError) && describeError(targetError).retryable);
  const history = useMemo(() => {
    if (hideTarget) return visibleComments.filter(comment => comment.id !== commentId);
    return linkedComment.data && !windowTarget
      ? mergeWindowComments(visibleComments, [linkedComment.data])
      : visibleComments;
  }, [commentId, hideTarget, linkedComment.data, visibleComments, windowTarget]);
  const hasEarlier = earlier.data ? earlier.hasNextPage : comments.data?.hasMore;
  const historyError = earlier.error ? describeError(earlier.error, { action: "load earlier messages" }) : null;
  const interactions = useQuery({
    queryKey: readKeys.interactions,
    queryFn: () => issuesApi.listInteractions(id),
    refetchInterval: conversationRefetchInterval,
  });
  const attachments = useQuery({
    queryKey: queryKeys.issues.attachments(id),
    queryFn: () => issuesApi.listAttachments(id),
    refetchInterval: conversationRefetchInterval,
  });
  const workProducts = useIssueWorkProducts(id, { refetchInterval: conversationRefetchInterval });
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
    queryKey: readKeys.detail,
    queryFn: () => issuesApi.get(id),
    refetchInterval: checkContinuation ? 5000 : conversationRefetchInterval,
  });
  const pause = useQuery({
    queryKey: readKeys.pause,
    queryFn: () => issuesApi.getTreeControlState(id),
    refetchInterval: conversationRefetchInterval,
  });
  const activePause = pause.data?.activePauseHold;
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
  const reads = [
    [readKeys.comments.queryKey, comments],
    [readKeys.interactions, interactions],
    [readKeys.detail, liveIssue],
    [readKeys.pause, pause],
  ] as const;
  const denials = reads.map(([key, query]) => isReadDenied(query.error) ? query.error : deniedReads.get(hashKey(key)));
  const accessDenied = denials.find(Boolean);
  const failedReads: Array<{ error: Error | null; isFetching: boolean; refetch: () => Promise<unknown> }> = [
    ...reads.flatMap(([, query], index) => query.error || denials[index] ? [query] : []),
    ...[attachments, workProducts].filter(query => query.error),
  ];
  const readFailure = accessDenied ?? failedReads[0]?.error;
  const readError = readFailure ? describeError(readFailure, { action: "load task conversation" }) : null;
  const consumed = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    const root = container.current;
    if (!root || !anchor || requestId === undefined || consumed.current === requestId || (commentId && hideTarget)) return;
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
  }, [accessDenied, anchor, commentId, hideTarget, requestId, comments.isPending, interactions.isPending]);

  useEffect(() => {
    setResponseId(target?.interactionId);
  }, [requestId, target?.interactionId]);

  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.issues.comments(id) }),
      client.invalidateQueries({ queryKey: queryKeys.issues.interactions(id) }),
      client.invalidateQueries({ queryKey: queryKeys.issues.detail(id) }),
      client.invalidateQueries({ queryKey: queryKeys.issues.attachments(id) }),
      client.invalidateQueries({ queryKey: queryKeys.issues.workProducts(id) }),
    ]);
  };
  const briefAgent = source.createdByAgentId ? agentMap.get(source.createdByAgentId) : undefined;
  const issueBrief = !source.conversationAgentId && source.originKind !== ONBOARDING_FIRST_TASK_ORIGIN_KIND ? {
    description: source.description ?? "",
    author: source.createdByAgentId ? "agent" as const : "human" as const,
    authorName: source.createdByAgentId ? briefAgent?.name ?? "Agent" : undefined,
    agent: source.createdByAgentId ? briefAgent ?? { id: source.createdByAgentId } : undefined,
    agentIcon: briefAgent?.icon,
    createdAt: source.createdAt,
    schemaBlocks: source.schemaBlocks,
    onSave: async (description: string) => {
      await issuesApi.update(id, { description });
      await refresh();
    },
  } : undefined;
  const resolve = async (interactionId: string, write: Promise<unknown>) => {
    await write;
    setResponseId(interactionId);
    onResponse?.();
    await refresh();
  };

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={accessDenied ? "Task conversation" : `Conversation ${issue.identifier ?? id}`}>
      {!accessDenied && <div className="shrink-0 border-b px-4 py-2 text-sm">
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
      </div>}
      {readError && (
        <p role="alert" className="shrink-0 px-4 py-2 text-sm text-destructive">
          {readError.title}. {readError.body}{" "}
          <button className="underline disabled:opacity-50" type="button"
            disabled={failedReads.some(query => query.isFetching)}
            onClick={() => { for (const query of failedReads) void query.refetch(); }}>
            Retry
          </button>
        </p>
      )}
      {!accessDenied && commentId && (targetError || targetDeleted) && (
        <p role="alert" className="shrink-0 px-4 py-2 text-sm text-destructive">
          {targetDeleted ? "Original comment was deleted." : "Original comment is unavailable."}{" "}
          {retryTarget && (
            <button className="underline disabled:opacity-50" type="button"
              disabled={linkedComment.isFetching}
              onClick={() => { void linkedComment.refetch(); }}>
              Retry
            </button>
          )}
        </p>
      )}
      {!accessDenied && (
        <div ref={container} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <TextAttachmentContext.Provider value={onOpenTextAttachment ?? null}><FileViewerProvider issueId={id} enabled={Boolean(onOpenFile)} taskPath={sourceHref} onOpenFile={onOpenFile} onOpenFolder={onOpenFolder}>
            <TaskChatThread
              issueId={id}
              companyId={companyId}
              projectId={issue.projectId}
              issueStatus={source.status}
              issueAssigneeAgentId={source.assigneeAgentId}
              currentUserId={currentUserId}
              agentMap={agentMap}
              comments={history}
              attachments={attachments.data ?? []}
              workProducts={workProducts.data ?? []}
              linkedRuns={linkedRuns.data?.runs}
              liveRuns={liveRuns.data}
              activeRun={resolveIssueActiveRun(source, activeRun.data ?? null, liveRuns.data)}
              onRefreshLatestComments={() => { void comments.refetch(); }}
              issueBrief={issueBrief}
              threadHeader={hasEarlier || historyError ? (
                <div className="text-center text-sm">
                  {historyError && <p role="alert" className="text-destructive">{historyError.title}. {historyError.body}</p>}
                  <button type="button" className="rounded px-3 py-2 hover:underline" disabled={earlier.isFetching}
                    onClick={() => { void (historyError && !earlier.isFetchNextPageError ? earlier.refetch() : earlier.load()); }}>
                    {earlier.isFetching ? "Loading earlier messages…" : historyError ? "Retry earlier messages" : "Load earlier messages"}
                  </button>
                </div>
              ) : undefined}
              composerPause={activePause ? {
                scope: activePause.isRoot ? undefined : "subtree",
                resumeHref: activePause.isRoot ? sourceHref : `${taskBase}/${encodeURIComponent(activePause.rootIssueId)}`,
              } : null}
              composerDisabledReason={pause.error
                ? "Couldn’t check whether this task is paused."
                : !pause.data ? "Checking whether this task is paused…" : null}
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
          </FileViewerProvider></TextAttachmentContext.Provider>
        </div>
      )}
    </section>
  );
}
