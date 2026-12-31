import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { IssueComment, IssueRecentComments } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { isConversationSessionStartComment } from "./chat-session-order";
import { readFromIssueChatBootstrap } from "./issue-chat-bootstrap";
import { isRestoredSavedRead } from "./persisted-query-cache";
import { queryKeys } from "./queryKeys";

function retainSessionStart(comment: IssueComment, saved: IssueComment | undefined): IssueComment {
  if (!saved || !isConversationSessionStartComment(saved)) return comment;
  if (comment.id !== saved.id || comment.companyId !== saved.companyId || comment.issueId !== saved.issueId) return comment;
  if (saved.deletedAt || comment.deletedAt || comment.origin === "fast_response") return comment;
  if (isConversationSessionStartComment(comment) &&
      (comment.conversationSessionGeneration !== saved.conversationSessionGeneration || comment.conversationSessionStartedAt)) return comment;
  return {
    ...comment,
    conversationSessionGeneration: saved.conversationSessionGeneration,
    conversationSessionStartedAt: saved.conversationSessionStartedAt,
  };
}

export function mergeWindowComments(...windows: readonly IssueComment[][]): IssueComment[] {
  const byId = new Map<string, IssueComment>();
  for (const page of windows) {
    for (const comment of page) byId.set(comment.id, retainSessionStart(comment, byId.get(comment.id)));
  }
  return [...byId.values()]
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() || a.id.localeCompare(b.id));
}

async function earlierSessionStarts(boundary: IssueComment, signal: AbortSignal) {
  const generation = boundary.conversationSessionGeneration ?? 0;
  if (generation <= 1) return [];
  const page = await issuesApi.listComments(boundary.issueId, {
    view: "session_starts", order: "desc", after: boundary.id, limit: Math.min(generation - 1, 50),
  }, { signal, fresh: true });
  return page.filter(row => row.companyId === boundary.companyId && row.issueId === boundary.issueId &&
    !row.deletedAt && isConversationSessionStartComment(row) && row.conversationSessionStartedAt);
}

export function sessionBoundaryQuery(reply: IssueComment | undefined, boundaryId?: string | null, loaded?: IssueComment) {
  return queryOptions({
    queryKey: [...queryKeys.issues.comments(reply?.issueId ?? ""), "session-boundary",
      reply?.companyId, boundaryId, loaded?.id, loaded?.conversationSessionStartedAt, reply?.id],
    queryFn: async ({ signal }) => {
      if (!reply || !boundaryId) return [];
      const boundary = loaded ?? await issuesApi.getComment(reply.issueId, boundaryId, { signal, fresh: true });
      if ((!loaded && boundary.id !== boundaryId) || boundary.deletedAt ||
          boundary.companyId !== reply.companyId || boundary.issueId !== reply.issueId ||
          !isConversationSessionStartComment(boundary) || !boundary.conversationSessionStartedAt) return [];
      if (new Date(boundary.conversationSessionStartedAt).getTime() < new Date(reply.createdAt).getTime()) return [];
      const starts = await earlierSessionStarts(boundary, signal);
      if (!loaded) starts.push(boundary);
      return starts;
    },
    enabled: !!reply && !!boundaryId,
  });
}

export function getIssueRecentCommentsQueryOptions(queryClient: QueryClient, issueRef: string) {
  const recentKey = [...queryKeys.issues.comments(issueRef), "recent"] as const;
  return {
    queryKey: recentKey,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<IssueRecentComments> => {
      // A window restored from the saved read cache was never confirmed in this
      // page (a comment may have been deleted since): read it like a cold open
      // and replace it, never merge it.
      const previous = isRestoredSavedRead(queryClient, recentKey) ? undefined : queryClient.getQueryData<IssueRecentComments>(recentKey);
      // A cold open may already have this window in a loading bootstrap.
      if (!previous) {
        return readFromIssueChatBootstrap(queryClient, recentKey, issueRef, (item) => item.recentComments, () => issuesApi.recentComments(issueRef, { signal }));
      }
      const snapshot = await issuesApi.recentComments(issueRef, { signal });
      // A burst can contain more than the cold-open window. Catch up from the
      // saved cursor instead of dropping messages between two invalidations.
      let cursor = previous.latestCommentId;
      const incoming: IssueComment[] = [];
      // Canceling queued input deletes its comment, including a saved cursor.
      // Retry from an earlier observed row, then from the start if that row
      // was also deleted. Never advance to the preview past unread replies.
      const recoveryAnchors = [
        previous.comments.findLast((comment) => comment.id !== cursor)?.id ?? null,
        null,
      ];
      while (cursor !== snapshot.latestCommentId) {
        const page = await issuesApi.listComments(issueRef, {
          order: "asc",
          ...(cursor ? { after: cursor } : {}),
          limit: 50,
        }, { signal });
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (!page.length) {
          if (cursor && recoveryAnchors.length) {
            cursor = recoveryAnchors.shift() ?? null;
            continue;
          }
          break;
        }
        incoming.push(...page);
        const next = page.at(-1)!.id;
        if (next === cursor) break;
        cursor = next;
        if (page.length < 50 || page.some((comment) => comment.id === snapshot.latestCommentId)) break;
      }
      const comments = mergeWindowComments(previous.comments, incoming, snapshot.comments);
      const boundaryId = snapshot.conversationBoundaryCommentId;
      if (boundaryId) {
        const index = comments.findIndex(row => row.id === boundaryId);
        const boundary = comments[index];
        if (boundary && !boundary.deletedAt) {
          if (!boundary.conversationSessionStartedAt && !snapshot.comments.some(row => row.id === boundaryId)) {
            const current = await issuesApi.getComment(issueRef, boundary.id, { signal, fresh: true });
            comments[index] = retainSessionStart(boundary, current);
          }
          if (previous.conversationBoundaryCommentId !== boundaryId &&
              comments.some((row, i) => i < index && row.authorType === "user" && !row.deletedAt &&
                !row.conversationSessionStartedAt && row.body.trim() === "/new")) {
            const earlier = await earlierSessionStarts(comments[index]!, signal);
            const byId = new Map(earlier.map(row => [row.id, row]));
            for (let i = 0; i < index; i++) comments[i] = retainSessionStart(comments[i]!, byId.get(comments[i]!.id));
          }
        }
      }
      return {
        ...snapshot,
        hasMore: previous.hasMore,
        oldestCommentId: previous.oldestCommentId,
        latestCommentId: incoming.at(-1)?.id ?? snapshot.latestCommentId,
        comments,
      };
    },
  };
}
