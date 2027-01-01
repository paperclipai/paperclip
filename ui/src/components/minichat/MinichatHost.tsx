import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, IssueComment } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { accountSessionQueryOptions } from "@/api/companies-query";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { useCompany } from "@/context/CompanyContext";
import { useWindowSessionBoundary } from "@/hooks/useIssueHistoryWindow";
import {
  resolveMinichatDefaultAgentId,
  useOptionalMinichat,
} from "@/context/MinichatContext";
import { externalAgentProvider } from "@/lib/external-agent-provider";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { agentChatsListQuery } from "@/lib/agent-chats-query";
import { chatCommentPositions, isConversationSessionStartComment } from "@/lib/chat-session-order";
import { queryKeys } from "@/lib/queryKeys";
import {
  recordAgentChatVisit,
  useRecentAgentChats,
} from "@/lib/recent-agent-chats";
import { agentRouteRef } from "@/lib/utils";
import { MinichatExternalRunStatus } from "./MinichatExternalRunStatus";
import { MinichatWindow } from "./MinichatWindow";
import {
  toMinichatPageContextPayload,
  type MinichatMessage,
} from "./types";

const MINICHAT_RECENT_LIMIT = 40;

function formatShortTime(value: Date | string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function commentToMinichatMessage(comment: IssueComment): MinichatMessage | null {
  if (!comment.body || comment.body.trim().length === 0) return null;
  const isUser =
    comment.authorType === "user" ||
    (comment.authorType !== "agent" && comment.authorType !== "system" && Boolean(comment.authorUserId));
  if (comment.authorType === "system") return null;
  return {
    id: comment.id,
    sessionStart: isConversationSessionStartComment(comment),
    author: isUser ? "user" : "agent",
    agentId: comment.authorAgentId ?? undefined,
    body: comment.body,
    timestamp: formatShortTime(comment.createdAt),
    pageContext: comment.metadata?.pageContext ?? null,
  };
}

export function minichatMessages(comments: IssueComment[]): MinichatMessage[] {
  const visible = comments.filter(comment => !comment.deletedAt);
  const positions = chatCommentPositions(visible, "minichat");
  visible.sort((a, b) => {
    const left = positions.get(a.id)!;
    const right = positions.get(b.id)!;
    return left.ms - right.ms || left.order - right.order || a.id.localeCompare(b.id);
  });
  return visible.flatMap(comment => commentToMinichatMessage(comment) ?? []);
}

function createClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `minichat-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function orderMinichatAgents<T extends Pick<Agent, "id" | "name" | "status">>(
  agents: readonly T[],
  recentAgentIds: readonly string[],
): T[] {
  const active = agents.filter((a) => a.status !== "terminated");
  const recentRank = new Map(recentAgentIds.map((id, index) => [id, index]));
  return [...active].sort((a, b) => {
    const rankA = recentRank.get(a.id);
    const rankB = recentRank.get(b.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
}

/**
 * Lazy-loaded live Minichat host mounted inside `Layout.tsx` only when
 * Settings -> Experimental -> Minichat is enabled and Minichat is open.
 */
export function MinichatHost() {
  const minichat = useOptionalMinichat();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const queryClient = useQueryClient();
  const [optimisticMessages, setOptimisticMessages] = useState<MinichatMessage[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);

  // Never allow retained page context to cross a company boundary.
  useEffect(() => {
    if (
      minichat?.open &&
      minichat.companyId &&
      selectedCompanyId &&
      minichat.companyId !== selectedCompanyId
    ) {
      setOptimisticMessages([]);
      setSendError(null);
      minichat.closeMinichat();
    }
  }, [minichat, selectedCompanyId]);

  const sessionQuery = useQuery(accountSessionQueryOptions);
  const userId = sessionQuery.data?.user?.id ?? sessionQuery.data?.session?.userId ?? null;

  const agentsQuery = useQuery({
    ...companyAgentsQuery(selectedCompanyId ?? ""),
    enabled: Boolean(selectedCompanyId && minichat?.open),
  });

  const chatsListQuery = useQuery({
    ...agentChatsListQuery(selectedCompanyId ?? "", userId),
    enabled: Boolean(selectedCompanyId && minichat?.open),
  });

  const rawRecentAgentIds = useRecentAgentChats(selectedCompanyId ?? "", userId);
  const recentAgentIdsKey = rawRecentAgentIds.join(",");
  const recentAgentIds = useMemo(
    () => (recentAgentIdsKey ? recentAgentIdsKey.split(",") : []),
    [recentAgentIdsKey],
  );

  const orderedAgents = useMemo(
    () => orderMinichatAgents(agentsQuery.data ?? [], recentAgentIds),
    [agentsQuery.data, recentAgentIds],
  );

  const activeAgentId = useMemo(
    () =>
      resolveMinichatDefaultAgentId({
        agents: orderedAgents,
        selectedAgentId: minichat?.selectedAgentId ?? null,
        context: minichat?.context ?? null,
        companyId: selectedCompanyId,
        lastAgentByPage: minichat?.lastAgentByPage ?? {},
        recentAgentIds,
      }),
    [
      orderedAgents,
      minichat?.selectedAgentId,
      minichat?.context,
      selectedCompanyId,
      minichat?.lastAgentByPage,
      recentAgentIds,
    ],
  );

  const activeAgent = useMemo(
    () => orderedAgents.find((a) => a.id === activeAgentId) ?? null,
    [orderedAgents, activeAgentId],
  );

  const externalProvider = externalAgentProvider(activeAgent);

  const unreadByAgentId = useMemo(() => {
    const map = new Map<string, number>();
    for (const chat of chatsListQuery.data ?? []) {
      if (chat.conversationAgentId && chat.isUnreadForMe) {
        map.set(chat.conversationAgentId, (map.get(chat.conversationAgentId) ?? 0) + 1);
      }
    }
    return map;
  }, [chatsListQuery.data]);

  const ensureChatQuery = useQuery({
    queryKey: ["minichat", "ensure", selectedCompanyId, activeAgent?.id],
    queryFn: () => agentChatsApi.ensure(selectedCompanyId!, agentRouteRef(activeAgent!)),
    enabled: Boolean(selectedCompanyId && activeAgent && minichat?.open),
    staleTime: 30_000,
  });

  const chatIssue = ensureChatQuery.data ?? null;

  // Use a dedicated subkey so Minichat's bounded flat array never collides with
  // full chat's `{ pages, pageParams }` infinite-query cache under `issues.comments(id)`.
  const minichatCommentsKey = useMemo(
    () => [...queryKeys.issues.comments(chatIssue?.id ?? ""), "minichat"] as const,
    [chatIssue?.id],
  );

  const commentsQuery = useQuery({
    queryKey: minichatCommentsKey,
    queryFn: ({ signal }) =>
      issuesApi.listComments(
        chatIssue!.id,
        { order: "desc", limit: MINICHAT_RECENT_LIMIT },
        { signal },
      ),
    enabled: Boolean(chatIssue?.id && minichat?.open),
  });

  const raw = Array.isArray(commentsQuery.data) ? commentsQuery.data : [];
  const boundaryId = chatsListQuery.data?.find(chat => chat.id === chatIssue?.id)?.conversationBoundaryCommentId
    ?? chatIssue?.conversationBoundaryCommentId;
  const { comments: windowComments, error: boundaryError, refetch: retryBoundary } = useWindowSessionBoundary(
    raw, minichat?.open && raw.length === MINICHAT_RECENT_LIMIT ? boundaryId : null,
  );
  const serverMessages = useMemo(() => minichatMessages(windowComments), [windowComments]);

  const messages = useMemo(() => {
    if (optimisticMessages.length === 0) return serverMessages;
    return [...serverMessages, ...optimisticMessages];
  }, [serverMessages, optimisticMessages]);

  const sendMutation = useMutation({
    mutationFn: async ({
      body,
      clientRequestId,
      pageContext,
    }: {
      body: string;
      clientRequestId: string;
      pageContext: MinichatMessage["pageContext"];
      retryMessageId?: string;
    }) => {
      if (!selectedCompanyId || !activeAgent) {
        throw new Error("No active agent selected.");
      }
      if (minichat?.companyId && minichat.companyId !== selectedCompanyId) {
        throw new Error("Workspace changed. Re-open Minichat on this page to send.");
      }
      const ensured =
        chatIssue ??
        (await agentChatsApi.ensure(selectedCompanyId, agentRouteRef(activeAgent)));
      const created = await issuesApi.addComment(
        ensured.id,
        body,
        undefined,
        undefined,
        undefined,
        clientRequestId,
        undefined,
        pageContext ?? null,
      );
      recordAgentChatVisit(selectedCompanyId, userId, activeAgent.id, ensured.id);
      return { issueId: ensured.id, created };
    },
    onMutate: ({ body, clientRequestId, pageContext, retryMessageId }) => {
      setSendError(null);
      const tempId = retryMessageId ?? `optimistic-${clientRequestId}`;
      const pageContextSnapshot = pageContext ?? null;
      const nextMessage: MinichatMessage = {
        id: tempId,
        author: "user",
        body,
        timestamp: "Sending…",
        pageContext: pageContextSnapshot,
        optimistic: true,
        failed: false,
        retryPayload: {
          body,
          clientRequestId,
          pageContext: pageContextSnapshot,
        },
      };
      setOptimisticMessages((prev) =>
        retryMessageId
          ? prev.map((m) => (m.id === retryMessageId ? nextMessage : m))
          : [...prev, nextMessage],
      );
      return { tempId };
    },
    onSuccess: ({ issueId }, _vars, ctx) => {
      if (ctx?.tempId) {
        setOptimisticMessages((prev) => prev.filter((m) => m.id !== ctx.tempId));
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueId) });
      if (externalProvider) void queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(issueId), exact: true });
      if (selectedCompanyId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.agentChats.list(selectedCompanyId, userId),
        });
      }
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.tempId) {
        setOptimisticMessages((prev) =>
          prev.map((m) => (m.id === ctx.tempId ? { ...m, failed: true } : m)),
        );
      }
      setSendError(describeError(err).body);
    },
  });

  const handleRetryLoad = useCallback(() => {
    setSendError(null);
    if (agentsQuery.isError) void agentsQuery.refetch();
    if (ensureChatQuery.isError) void ensureChatQuery.refetch();
    if (commentsQuery.isError) void commentsQuery.refetch();
    if (boundaryError) void retryBoundary();
  }, [agentsQuery, ensureChatQuery, commentsQuery, boundaryError, retryBoundary]);

  if (!minichat || !minichat.open || !minichat.context) {
    return null;
  }

  // If the user switched companies, do not render stale context while the effect closes Minichat.
  if (minichat.companyId && selectedCompanyId && minichat.companyId !== selectedCompanyId) {
    return null;
  }

  const loadError = agentsQuery.error ?? ensureChatQuery.error ?? commentsQuery.error ?? boundaryError;
  const displayedError = sendError ?? (loadError ? describeError(loadError).body : null);

  const companyPrefix = selectedCompany?.issuePrefix;
  const fullChatHref = activeAgent
    ? companyPrefix
      ? `/${companyPrefix}/chats/${agentRouteRef(activeAgent)}`
      : `/chats/${agentRouteRef(activeAgent)}`
    : undefined;

  const chatStatus = externalProvider && activeAgent && fullChatHref && selectedCompanyId && userId
    && chatIssue?.companyId === selectedCompanyId && chatIssue.conversationAgentId === activeAgent.id
    && chatIssue.conversationUserId === userId
    ? <MinichatExternalRunStatus key={chatIssue.id} companyId={selectedCompanyId} issueId={chatIssue.id}
        agent={activeAgent} href={fullChatHref} onOpen={minichat.closeMinichat} />
    : null;

  return (
    <MinichatWindow
      open={minichat.open}
      minimized={minichat.minimized}
      agents={orderedAgents}
      activeAgentId={activeAgent?.id ?? ""}
      onSelectAgent={(nextAgentId) => {
        setSendError(null);
        setOptimisticMessages([]);
        minichat.selectAgent(nextAgentId, selectedCompanyId);
        if (selectedCompanyId) {
          recordAgentChatVisit(selectedCompanyId, userId, nextAgentId);
        }
      }}
      context={minichat.context}
      messages={messages}
      onSendMessage={(body) => {
        const pageContext = minichat.context
          ? toMinichatPageContextPayload(minichat.context)
          : null;
        sendMutation.mutate({
          body,
          clientRequestId: createClientRequestId(),
          pageContext,
        });
      }}
      onRetryMessage={(messageId, payload) => {
        sendMutation.mutate({
          body: payload.body,
          clientRequestId: payload.clientRequestId,
          pageContext: payload.pageContext,
          retryMessageId: messageId,
        });
      }}
      onRetryLoad={loadError ? handleRetryLoad : undefined}
      onMinimizeChange={minichat.setMinimized}
      onClose={minichat.closeMinichat}
      fullChatHref={fullChatHref}
      isAgentWorking={!externalProvider && activeAgent?.status === "running"}
      chatStatus={chatStatus}
      loading={agentsQuery.isLoading || ensureChatQuery.isLoading || commentsQuery.isLoading}
      sending={sendMutation.isPending}
      error={displayedError}
      unreadByAgentId={unreadByAgentId}
      recentAgentIds={recentAgentIds}
      offset={minichat.offset}
      onOffsetChange={minichat.setOffset}
      positioning="fixed"
    />
  );
}
