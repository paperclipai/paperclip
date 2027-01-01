import { useCallback, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import type { Agent, Issue, MinichatPageContextPayload } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { agentChatsApi } from "@/api/agentChats";
import { accountSessionQueryOptions, useAccountIdentity } from "@/api/companies-query";
import { issuesApi } from "@/api/issues";
import type { ComposerRunSettings } from "@/components/task-chat/composer-run-settings";
import { useCompany } from "@/context/CompanyContext";
import { useSidebar } from "@/context/SidebarContext";
import { agentChatsListQuery } from "@/lib/agent-chats-query";
import { queryKeys } from "@/lib/queryKeys";
import { recordAgentChatVisit } from "@/lib/recent-agent-chats";
import { startIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { useNavigate } from "@/lib/router";
import { agentRouteRef } from "@/lib/utils";
import { useAgentChatEnabled } from "./useAgentChatEnabled";
import { useChatInitialLoadSettled } from "./useChatInitialLoadSettled";

export function useAgentChatNavigation() {
  const { selectedCompanyId: companyId } = useCompany();
  const { enabled, loaded } = useAgentChatEnabled();
  const chatChromeReady = useChatInitialLoadSettled();
  const session = useQuery(accountSessionQueryOptions);
  const { current: sessionCurrent } = useAccountIdentity();
  const userId = session.data?.user?.id ?? session.data?.session?.userId ?? null;
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId!),
    queryFn: ({ signal }) => agentsApi.list(companyId!, { signal }),
    enabled: enabled && !!companyId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const chats = useQuery({
    ...agentChatsListQuery(companyId ?? "", userId),
    enabled: enabled && !!companyId && sessionCurrent && chatChromeReady,
  });
  return { companyId, userId, enabled, loaded, agents, chats, session };
}

/**
 * Count unread agent chats whose agent is still active (non-terminated) in the
 * company roster — matching the agents visible in the Chat surface and picker so
 * terminated or removed agents never leave phantom unread badges that cannot be
 * found or cleared.
 */
export function countVisibleUnreadChats(
  chats: readonly Pick<Issue, "conversationAgentId" | "isUnreadForMe">[] | undefined,
  agents: readonly Pick<Agent, "id" | "status">[] | undefined,
): number {
  if (!chats?.length || !agents?.length) return 0;
  const activeAgentIds = new Set<string>();
  for (const agent of agents) {
    if (agent.status !== "terminated") activeAgentIds.add(agent.id);
  }
  if (activeAgentIds.size === 0) return 0;
  let count = 0;
  for (const chat of chats) {
    if (chat.isUnreadForMe && chat.conversationAgentId && activeAgentIds.has(chat.conversationAgentId)) {
      count += 1;
    }
  }
  return count;
}

/** Puts a resolved chat where the Chat pages read it, newest first in the list. */
function rememberChat(client: QueryClient, companyId: string, userId: string | null, agentId: string, chat: Issue) {
  client.setQueryData(queryKeys.agentChats.detail(companyId, userId, agentId), chat);
  client.setQueryData(queryKeys.issues.detail(chat.id), chat);
  client.setQueryData<Issue[]>(queryKeys.agentChats.list(companyId, userId), previous =>
    [chat, ...(previous ?? []).filter(item => item.id !== chat.id)]
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime() || b.id.localeCompare(a.id)));
}

export interface StartAgentChatMessage {
  agent: Agent;
  body: string;
  /** Files to attach to the first message; uploaded once the chat exists. */
  files?: readonly File[];
  /** Model and effort chosen in the composer, saved on the chat before the message as the chat composer does. */
  runSettings?: ComposerRunSettings | null;
  /** Reused when the same message is sent again, so the server can tell it is the same one. */
  clientRequestId: string;
}

async function postAgentChatMessage(client: QueryClient, { companyId, userId, chat, body, attachmentIds, clientRequestId, pageContext }: {
  companyId: string;
  userId: string | null;
  chat: Issue;
  body: string;
  attachmentIds?: string[];
  clientRequestId: string;
  pageContext?: MinichatPageContextPayload;
}) {
  const reopen = chat.status === "done" || chat.status === "cancelled" || chat.status === "blocked" ? true : undefined;
  await issuesApi.addComment(chat.id, body, reopen, undefined, attachmentIds, clientRequestId, undefined, pageContext);
  void client.invalidateQueries({ queryKey: queryKeys.issues.comments(chat.id) });
  void client.invalidateQueries({ queryKey: queryKeys.agentChats.list(companyId, userId) });
}

export function useSendToAgentChat(companyId: string | null) {
  const client = useQueryClient();
  const session = useQuery(accountSessionQueryOptions);
  const userId = session.data?.user?.id ?? session.data?.session?.userId ?? null;
  return useCallback(async ({ agentId, body, pageContext, clientRequestId }: {
    agentId: string;
    body: string;
    pageContext: MinichatPageContextPayload;
    clientRequestId: string;
  }) => {
    if (!companyId) throw new Error("Choose a company first.");
    const chat = await agentChatsApi.ensure(companyId, agentId);
    rememberChat(client, companyId, userId, agentId, chat);
    await postAgentChatMessage(client, { companyId, userId, chat, body, clientRequestId, pageContext });
    recordAgentChatVisit(companyId, userId, agentId, chat.id);
  }, [client, companyId, userId]);
}

function escapeMarkdownLabel(name: string): string {
  return name.replace(/[[\]]/g, "\\$&");
}

/**
 * Start a chat from elsewhere with its first message: the same one-per-agent
 * resolver as opening a chat, then the ordered, idempotent comments endpoint
 * the chat composer uses, then the Chat section on that conversation.
 *
 * Files are uploaded once per message: a retry with the same
 * `clientRequestId` reuses the attachments already uploaded, so it sends the
 * same body and attachment ids the server may already have saved.
 */
export function useStartAgentChat(companyId: string | null, userId: string | null) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const uploads = useRef(new Map<string, Awaited<ReturnType<typeof issuesApi.uploadAttachment>>[]>());
  const scope = useRef({ companyId, userId, mounted: true });
  useEffect(() => {
    const current = { companyId, userId, mounted: true };
    scope.current = current;
    return () => { current.mounted = false; };
  }, [companyId, userId]);
  return useCallback(async ({ agent, body, files = [], runSettings, clientRequestId }: StartAgentChatMessage) => {
    if (!companyId || agent.companyId !== companyId) throw new Error("Choose an agent from this company.");
    const current = scope.current;
    const chat = await agentChatsApi.ensure(companyId, agent.id);
    rememberChat(client, companyId, userId, agent.id, chat);
    if (runSettings) {
      // Read the complete overrides first so unrelated options survive.
      const [{ mergeComposerRunSettings }, fresh] = await Promise.all([
        import("@/components/task-chat/composer-run-settings"),
        issuesApi.getCore(chat.id, { cache: "no-store", fresh: true }),
      ]);
      const updated = await issuesApi.update(chat.id, {
        assigneeAdapterOverrides: mergeComposerRunSettings(fresh.assigneeAdapterOverrides, agent.adapterType, runSettings),
      });
      client.setQueryData(queryKeys.issues.detail(chat.id), updated);
    }
    const uploadKey = `${chat.id}\n${clientRequestId}`;
    const uploaded = uploads.current.get(uploadKey) ?? [];
    uploads.current.set(uploadKey, uploaded);
    for (let index = uploaded.length; index < files.length; index += 1) {
      uploaded.push(await issuesApi.uploadAttachment(companyId, chat.id, files[index]!));
    }
    const refLines = uploaded
      .map((attachment, index) => {
        const name = files[index]?.name ?? attachment.originalFilename ?? "attachment";
        const image = attachment.contentType?.startsWith("image/") ? "!" : "";
        return `${image}[${escapeMarkdownLabel(name)}](${attachment.contentPath})`;
      })
      .join("\n");
    const fullBody = [body.trim(), refLines].filter(Boolean).join("\n\n");
    await postAgentChatMessage(client, {
      companyId, userId, chat, body: fullBody, attachmentIds: uploaded.map((attachment) => attachment.id), clientRequestId,
    });
    uploads.current.delete(uploadKey);
    // The message is sent either way; only follow it when the person is still where they sent it from.
    if (!current.mounted || scope.current !== current) return;
    navigate(`/chats/${encodeURIComponent(agentRouteRef(agent))}`);
  }, [client, companyId, userId, navigate]);
}

/** Navigate directly to the agent's conversation route without pre-creating an empty DB issue. */
export function useOpenAgentChat(companyId: string | null, userId: string | null) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { isMobile, setSidebarOpen } = useSidebar();
  return useCallback(async (agent: Agent, signal?: AbortSignal) => {
    if (!companyId || agent.companyId !== companyId) throw new Error("Choose an agent from this company.");
    if (signal?.aborted) return;
    const existing = client
      .getQueryData<Issue[]>(queryKeys.agentChats.list(companyId, userId))
      ?.find((item) => item.companyId === companyId && item.conversationAgentId === agent.id);
    if (existing?.id) {
      void startIssueChatBootstrap(client, companyId, existing.id, [existing.id, existing.identifier]);
    }
    const routeRef = agent.status === "terminated" ? agent.id : agentRouteRef(agent);
    navigate(`/chats/${encodeURIComponent(routeRef)}`);
    if (isMobile) setSidebarOpen(false);
  }, [client, companyId, userId, navigate, isMobile, setSidebarOpen]);
}
