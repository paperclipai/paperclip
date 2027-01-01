import { useMemo, useRef } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { ConversationTaskHandoff, ConversationTaskHandoffPage, IssueThreadInteraction } from "@paperclipai/shared";
import { api, detachInflightGet } from "@/api/client";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { resolveCanonicalIssueId } from "@/lib/issue-chat-bootstrap";
import { Button } from "@/components/ui/button";

export const COORDINATOR_CHAT_PROJECTION_STALE_TIME_MS = 30_000;
const inflightViewerByPath = new Map<string, { userId: string; count: number }>();

/**
 * Coalesce concurrent GETs for the same viewer while detaching any in-flight
 * URL-only request that started under a different viewer's session.
 */
export function getViewerScopedChatProjection<T>(
  path: string,
  viewer: string,
  signal?: AbortSignal,
): Promise<T> {
  const active = inflightViewerByPath.get(path);
  let slot: { userId: string; count: number };
  if (active && active.userId === viewer) {
    active.count += 1;
    slot = active;
  } else {
    if (active) detachInflightGet(path);
    slot = { userId: viewer, count: 1 };
    inflightViewerByPath.set(path, slot);
  }
  return api.get<T>(path, { signal, cache: "no-store" }).finally(() => {
    slot.count -= 1;
    if (slot.count <= 0 && inflightViewerByPath.get(path) === slot) {
      inflightViewerByPath.delete(path);
    }
  });
}

/** All tasks of a chat's Tasks list, and of those the handoffs: the work that the chat itself started or sent.
 * The other tasks only asked something in the chat, so its messages do not show them as its work. */
export function splitChatTasks(pages: readonly ConversationTaskHandoffPage[], onVisit?: () => void) {
  const tasks = new Map<string, ConversationTaskHandoff>();
  const handoffs = new Map<string, ConversationTaskHandoff>();
  for (const page of pages) {
    for (const item of page.items) {
      onVisit?.();
      tasks.set(item.id, item);
      if (item.origin !== "asked") handoffs.set(item.id, item);
    }
  }
  return { tasks: [...tasks.values()], handoffs: [...handoffs.values()] };
}

/** Bounded, viewer-scoped source-chat projection, shared by chat and its Tasks tab. */
export function useCoordinatorChatTaskHandoffs(issueId: string | null, conversationMode = true) {
  const queryClient = useQueryClient();
  const canonicalIssueId = resolveCanonicalIssueId(queryClient, issueId);
  const { enabled, userId } = useCoordinatorWorkspaceEnabled();
  const active = enabled && !!canonicalIssueId && !!userId && conversationMode;
  const query = useInfiniteQuery({
    queryKey: ["issues", "chat-handoffs", canonicalIssueId, userId],
    enabled: active,
    staleTime: COORDINATOR_CHAT_PROJECTION_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: "100" });
      if (pageParam) params.set("cursor", pageParam);
      const path = `/issues/${canonicalIssueId}/chat-handoffs?${params}`;
      return getViewerScopedChatProjection<ConversationTaskHandoffPage>(path, userId!, signal);
    },
    getNextPageParam: page => page.nextCursor,
    });
  const accessUnavailable = !!query.error && "status" in query.error && [401, 403, 404].includes(Number(query.error.status));
  const { tasks, handoffs } = useMemo(
    () => splitChatTasks(!enabled || !conversationMode || accessUnavailable ? [] : query.data?.pages ?? []),
    [enabled, conversationMode, query.data, accessUnavailable],
  );
  return { ...query, tasks, handoffs, enabled: active };
}

export function standaloneChatHandoffs(handoffs: ConversationTaskHandoff[], interactions: IssueThreadInteraction[]) {
  const renderedSuggestions = new Set(interactions.filter(item => item.kind === "suggest_tasks" && item.status === "accepted").map(item => item.id));
  return handoffs.filter(item => item.origin !== "followed").filter(item => !item.suggestionInteractionId || !renderedSuggestions.has(item.suggestionInteractionId));
}

/** First load and loading older pages are historical, not new task events. */
export function useLiveChatHandoffIds(scope: string, handoffs: ConversationTaskHandoff[], fetched: boolean) {
  const observed = useRef<{ scope: string; initialized: boolean; ids: Set<string>; live: Set<string>; newest: number }>({ scope, initialized: false, ids: new Set(), live: new Set(), newest: 0 });
  return useMemo(() => {
    if (observed.current.scope !== scope) observed.current = { scope, initialized: false, ids: new Set(), live: new Set(), newest: 0 };
    const state = observed.current;
    if (!fetched) return state.live;
    for (const handoff of handoffs) {
      if (state.initialized && !state.ids.has(handoff.id) && new Date(handoff.createdAt).getTime() > state.newest) state.live.add(handoff.id);
      state.ids.add(handoff.id);
    }
    state.newest = Math.max(state.newest, ...handoffs.map(item => new Date(item.createdAt).getTime()));
    state.initialized = true;
    return new Set(state.live);
  }, [scope, handoffs, fetched]);
}

export function CoordinatorChatHandoffStatus({ query, scroll = false }: { scroll?: boolean; query: ReturnType<typeof useCoordinatorChatTaskHandoffs> }) {
  if (!query.enabled) return null;
  if (query.isError) return <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
    <span>Created tasks couldn’t load.</span><Button size="sm" variant="ghost" onClick={() => void query.refetch()}>Retry</Button>
  </div>;
  if (!scroll && query.hasNextPage) return <Button size="sm" variant="ghost" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
    {query.isFetchingNextPage ? "Loading earlier tasks…" : "Load earlier tasks"}
  </Button>;
  return null;
}
