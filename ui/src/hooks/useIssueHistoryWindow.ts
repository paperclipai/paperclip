import { useCallback, useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue, IssueComment } from "@paperclipai/shared";
import { isConversationSessionStartComment } from "@/lib/chat-session-order";
import { getIssueRecentCommentsQueryOptions, mergeWindowComments, sessionBoundaryQuery } from "@/lib/issue-comment-window-query";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "@/lib/issueChatBootstrapCache";
import { queryKeys } from "@/lib/queryKeys";

export { mergeWindowComments } from "@/lib/issue-comment-window-query";

export function useWindowSessionBoundary(comments: IssueComment[], boundaryId?: string | null) {
  const { reply, loaded, needsLookup } = useMemo(() => {
    if (!boundaryId) return {};
    const ids = new Set<string>();
    let loaded: IssueComment | undefined;
    for (const row of comments) {
      ids.add(row.id);
      if (row.deletedAt || !isConversationSessionStartComment(row)) continue;
      if (!loaded || row.conversationSessionGeneration! < loaded.conversationSessionGeneration!) loaded = row;
    }
    if (!ids.has(boundaryId)) loaded = undefined;
    if (loaded?.conversationSessionGeneration === 1) return {};
    const end = loaded ? new Date(loaded.conversationSessionStartedAt ?? loaded.createdAt).getTime() : Infinity;
    let reply: IssueComment | undefined;
    let needsLookup = false;
    for (const row of comments) {
      if (row.deletedAt || row.authorType !== "agent") continue;
      const time = new Date(row.createdAt).getTime();
      if (time > end) continue;
      if (!row.replyToCommentId || !ids.has(row.replyToCommentId)) needsLookup = true;
      if (!reply || time < new Date(reply.createdAt).getTime()) reply = row;
    }
    return { reply, loaded, needsLookup };
  }, [comments, boundaryId]);
  const { data: starts, error, refetch } = useQuery({
    ...sessionBoundaryQuery(reply, boundaryId, loaded),
    enabled: !!needsLookup,
  });
  const windowComments = useMemo(() => {
    if (!reply || !starts?.length) return comments;
    const first = comments.reduce((time, row) => !row.deletedAt && row.authorType === "agent"
      ? Math.min(time, new Date(row.createdAt).getTime()) : time, Infinity);
    const visible = starts.filter(row => new Date(row.conversationSessionStartedAt!).getTime() >= first);
    return visible.length ? mergeWindowComments(visible, comments) : comments;
  }, [comments, starts, reply]);
  return { comments: windowComments, error, refetch };
}

/** Freeze the cold-open window, then retain every message observed while open. */
export function useIssueHistoryWindow(
  issueRef: string | undefined,
  showFullHistory: boolean,
  issue?: Pick<Issue, "id" | "identifier">,
  continuous = false,
) {
  const queryClient = useQueryClient();
  const expansionKey = ["issues", "history-expanded", issueRef] as const;
  const { data: expanded = false } = useQuery({
    queryKey: expansionKey,
    queryFn: () => false,
    enabled: false,
    initialData: false,
    gcTime: Infinity,
  });
  const historyExpanded = !continuous && (showFullHistory || expanded);
  const expandHistory = useCallback(() => {
    for (const ref of new Set([issueRef, issue?.id, issue?.identifier])) {
      if (ref) queryClient.setQueryData(["issues", "history-expanded", ref], true);
    }
  }, [issueRef, issue?.id, issue?.identifier, queryClient]);
  useEffect(() => {
    // Keep identifier and UUID navigation on the same expansion preference.
    if (!continuous && (showFullHistory || expanded)) expandHistory();
  }, [continuous, showFullHistory, expanded, expandHistory]);
  const recent = useQuery({
    ...getIssueRecentCommentsQueryOptions(queryClient, issueRef ?? ""),
    enabled: Boolean(issueRef) && !historyExpanded,
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
  });
  const { data: acknowledgedComments = [] } = useQuery<IssueComment[]>({
    queryKey: queryKeys.issues.acknowledgedComments(issueRef ?? ""),
    queryFn: () => [],
    enabled: false,
    initialData: [],
  });
  const retainComment = useCallback((comment: IssueComment) => {
    for (const ref of new Set([issueRef, issue?.id, issue?.identifier, comment.issueId])) {
      if (!ref) continue;
      queryClient.setQueryData<IssueComment[]>(queryKeys.issues.acknowledgedComments(ref), current =>
        mergeWindowComments(current ?? [], [comment]),
      );
    }
  }, [issueRef, issue?.id, issue?.identifier, queryClient]);
  useEffect(() => {
    if (!recent.data) return;
    const observed = new Set(recent.data.comments.map(comment => comment.id));
    for (const ref of new Set([issueRef, issue?.id, issue?.identifier])) {
      if (!ref) continue;
      queryClient.setQueryData<IssueComment[]>(queryKeys.issues.acknowledgedComments(ref), current => {
        if (!current?.some(comment => observed.has(comment.id))) return current;
        return current.filter(comment => !observed.has(comment.id));
      });
    }
  }, [recent.data, issueRef, issue?.id, issue?.identifier, queryClient]);
  return {
    acknowledgedComments,
    retainComment,
    historyExpanded,
    expandHistory,
    recent,
  };
}
