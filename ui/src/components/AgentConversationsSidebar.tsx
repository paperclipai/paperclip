import { useCallback, useEffect, useMemo, useRef } from "react";
import type { Agent, Issue } from "@paperclipai/shared";
import { AgentConversationSidebar } from "./AgentConversationSidebar";
import { queryViewKind } from "./QueryView";
import { useAgentChatNavigation, useOpenAgentChat } from "@/hooks/useAgentChatNavigation";
import { topTaskTargets, usePreloadTaskChats } from "@/hooks/usePreloadTaskChats";
import { loadIssueChatBootstraps, startIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isColdIssueChat } from "@/lib/issueDetailCache";
import { useLocation, useNavigate } from "@/lib/router";
import { useSidebar } from "@/context/SidebarContext";
import { agentRouteRef } from "@/lib/utils";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";
import { resourceMembershipState, useResourceMemberships } from "@/hooks/useResourceMemberships";
import { useDialogActions } from "@/context/DialogContext";
import { AgentChatPin, agentChatPinKey, useAgentChatPins } from "./AgentChatPin";

const EMPTY_AGENTS: Agent[] = [];
const CONVERSATION_HOVER_PREFETCH_DWELL_MS = 120;
const AGENT_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

/** Account- and company-scoped data for the secondary chat navigation. */
export function AgentConversationsSidebar({ compact = false, mobileSwitcher = false }: { compact?: boolean; mobileSwitcher?: boolean } = {}) {
  const queryClient = useQueryClient();
  const { companyId, userId, agents, chats, session } = useAgentChatNavigation();
  const agentChatPins = useAgentChatPins();
  const chatByAgentId = useMemo(
    () =>
      new Map(
        (chats.data ?? []).flatMap((chat) =>
          chat.conversationAgentId ? [[chat.conversationAgentId, chat] as const] : [],
        ),
      ),
    [chats.data],
  );
  const unreadMessageCounts = useMemo(() => new Map((chats.data ?? [])
    .flatMap(chat => chat.conversationAgentId && chat.unreadMessageCount
      ? [[chat.conversationAgentId, chat.unreadMessageCount] as const] : [])), [chats.data]);
  const openChat = useOpenAgentChat(companyId, userId);
  const navigate = useNavigate();
  const { openNewAgent } = useDialogActions();
  const memberships = useResourceMemberships(companyId);
  const { isMobile, setSidebarOpen } = useSidebar();
  const { pathname } = useLocation();
  const isChatsRoute = /(?:^|\/)chats(?:\/|$)/.test(pathname);
  const activeRef = pathname.split("/chats/")[1]?.split("/")[0];
  const roster = agents.data ?? EMPTY_AGENTS;
  const missingIds = useMemo(() => {
    if (!agents.isSuccess) return [];
    const rosterIds = new Set(roster.map(agent => agent.id));
    return [...new Set((chats.data ?? [])
      .flatMap(chat => chat.conversationAgentId && !rosterIds.has(chat.conversationAgentId) ? [chat.conversationAgentId] : []))];
  }, [agents.isSuccess, chats.data, roster]);
  const historyAgents = useQueries({ queries: missingIds.map(id => ({
    queryKey: queryKeys.agents.detail(id),
    queryFn: ({ signal }: { signal?: AbortSignal }) => agentsApi.get(id, companyId!, { signal }),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })) });
  const historyAgentsSignature = historyAgents
    .map(result => `${result.data?.id ?? ""}:${String(result.data?.updatedAt ?? "")}`)
    .join("|");
  const { active, orderedAgents } = useMemo(() => {
    const byId = new Map(roster.map(agent => [agent.id, agent]));
    for (const result of historyAgents) if (result.data) byId.set(result.data.id, result.data);
    let resolvedActive: Agent | undefined;
    if (activeRef) {
      resolvedActive = byId.get(activeRef);
      if (!resolvedActive) {
        for (const agent of byId.values()) {
          if (agent.status !== "terminated" && encodeURIComponent(agentRouteRef(agent)) === activeRef) {
            resolvedActive = agent;
            break;
          }
        }
      }
    }
    const conversations = (chats.data ?? []).flatMap(chat => {
      const agent = chat.conversationAgentId ? byId.get(chat.conversationAgentId) : undefined;
      return agent ? [agent] : [];
    });
    const listedIds = new Set(conversations.map(agent => agent.id));
    if (resolvedActive && !listedIds.has(resolvedActive.id)) {
      conversations.unshift(resolvedActive);
      listedIds.add(resolvedActive.id);
    }
    const teammates = roster
      .filter(agent => !listedIds.has(agent.id) && agent.status !== "terminated"
        && (!memberships.isSuccess || resourceMembershipState(memberships.data, "agent", agent.id) !== "left"))
      .sort((left, right) => AGENT_NAME_COLLATOR.compare(left.name, right.name));
    return {
      active: resolvedActive,
      orderedAgents: [...conversations, ...teammates],
    };
  }, [roster, chats.data, activeRef, historyAgentsSignature, memberships.isSuccess, memberships.data]);
  const activeId = active?.id;
  const existingChatAgentIds = useMemo(() => {
    const ids = (chats.data ?? []).flatMap(chat => chat.conversationAgentId ? [chat.conversationAgentId] : []);
    if (activeId && !chatByAgentId.has(activeId)) ids.unshift(activeId);
    return ids;
  }, [chats.data, chatByAgentId, activeId]);
  const unreadAgentIds = useMemo(() => (chats.data ?? [])
    .flatMap(chat => chat.isUnreadForMe && chat.conversationAgentId ? [chat.conversationAgentId] : []), [chats.data]);
  const previews = useMemo(() => Object.fromEntries((chats.data ?? []).filter(chat => chat.conversationState === "active")
    .map(chat => [chat.conversationAgentId!, "Working…"])), [chats.data]);
  const pinnedAgentIds = useMemo(() => {
    const prefix = `agent-chat:${companyId}:`;
    return agentChatPins.orderedKeys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  }, [companyId, agentChatPins.orderedKeys]);
  const preloadTargets = useMemo(() => {
    if (!isChatsRoute || !chats.data?.length) return [];
    const chatsData: Issue[] = chats.data;
    function* orderedConversationChats(): Iterable<Issue> {
      const seenChatIds = new Set<string>();
      const takeChat = (chat: Issue | undefined): Issue | null => {
        if (!chat?.id || seenChatIds.has(chat.id)) return null;
        seenChatIds.add(chat.id);
        return chat;
      };
      for (const agentId of pinnedAgentIds) {
        const chat = takeChat(chatByAgentId.get(agentId));
        if (chat) yield chat;
      }
      for (const agent of orderedAgents) {
        const chat = takeChat(chatByAgentId.get(agent.id));
        if (chat) yield chat;
      }
      for (const chat of chatsData) {
        const taken = takeChat(chat);
        if (taken) yield taken;
      }
    }
    return topTaskTargets(orderedConversationChats(), (chat) => ({ id: chat.id, identifier: chat.identifier ?? null }));
  }, [isChatsRoute, chats.data, chatByAgentId, orderedAgents, pinnedAgentIds]);
  usePreloadTaskChats(
    companyId,
    preloadTargets,
    Boolean(isChatsRoute && companyId && chats.isSuccess && preloadTargets.length > 0),
    { cooldownScope: "agent-conversations" },
  );

  const agentByEncodedRef = useMemo(
    () =>
      new Map(
        orderedAgents.map((agent) => [
          encodeURIComponent(agent.status === "terminated" ? agent.id : agentRouteRef(agent)),
          agent,
        ] as const),
      ),
    [orderedAgents],
  );
  const warmConversation = useCallback(
    (agent: Agent | undefined, options?: { foreground?: boolean }) => {
      if (!agent || !companyId) return;
      const existing = chatByAgentId.get(agent.id);
      if (!existing?.id) return;
      if (!isColdIssueChat(queryClient, [existing.id, existing.identifier])) return;
      if (options?.foreground) {
        void startIssueChatBootstrap(queryClient, companyId, existing.id, [existing.id, existing.identifier]);
      } else {
        void loadIssueChatBootstraps(queryClient, companyId, [{ id: existing.id, identifier: existing.identifier ?? null }]);
      }
    },
    [chatByAgentId, companyId, queryClient],
  );
  const hoverStateRef = useRef<{ timer: number | null; link: HTMLAnchorElement | null }>({
    timer: null,
    link: null,
  });
  const clearHoverTimer = useCallback(() => {
    if (hoverStateRef.current.timer !== null) {
      window.clearTimeout(hoverStateRef.current.timer);
      hoverStateRef.current.timer = null;
    }
    hoverStateRef.current.link = null;
  }, []);
  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const resolveLinkAgent = useCallback(
    (target: EventTarget | null): { link: HTMLAnchorElement; agent: Agent } | null => {
      if (!(target instanceof Element)) return null;
      const link = target.closest<HTMLAnchorElement>('a[href*="/chats/"]');
      if (!link) return null;
      const rawHref = link.getAttribute("href") ?? "";
      const encodedRef = rawHref.split("/chats/")[1]?.split(/[/?#]/)[0];
      if (!encodedRef) return null;
      const agent = agentByEncodedRef.get(encodedRef);
      return agent ? { link, agent } : null;
    },
    [agentByEncodedRef],
  );

  const sidebar = <AgentConversationSidebar key={`${companyId}:${userId}`} agents={orderedAgents} availableAgents={roster}
    compact={compact}
    mobileSwitcher={mobileSwitcher}
    existingChatAgentIds={existingChatAgentIds}
    activeId={active?.id}
    activeAgent={active}
    previews={previews}
    unreadAgentIds={unreadAgentIds}
    unreadMessageCounts={unreadMessageCounts}
    pinnedAgentIds={pinnedAgentIds}
    pinError={agentChatPins.error}
    onReorderPins={ids => agentChatPins.reorder(ids.map(id => agentChatPinKey(companyId!, id)))}
    onCreateAgent={openNewAgent}
    onConfigureAgent={isMobile ? () => setSidebarOpen(false) : undefined}
    renderAgentAction={agent => <AgentChatPin agent={agent} pins={agentChatPins} inline />}
    // Loaded chats stay listed through an outage (the banner covers it); an
    // outage before the first load is a skeleton, and only a real failure is an error.
    loading={[agents, chats, session].some(query => { const kind = queryViewKind(query); return kind === "loading" || kind === "reconnecting"; })}
    error={[agents, chats, session].find(query => queryViewKind(query) === "error")?.error ?? null}
    onRetry={() => { void agents.refetch(); void chats.refetch(); void session.refetch(); }}
    historyLoading={historyAgents.some(result => result.isPending)}
    historyError={historyAgents.find(result => queryViewKind(result) === "error")?.error}
    onRetryHistory={() => { historyAgents.filter(result => result.isError).forEach(result => { void result.refetch(); }); }}
    onAddChat={compact || mobileSwitcher ? undefined : openChat}
    onSelect={agent => {
      clearHoverTimer();
      warmConversation(agent, { foreground: true });
      navigate(`/chats/${encodeURIComponent(agent.status === "terminated" ? agent.id : agentRouteRef(agent))}`);
      if (isMobile) setSidebarOpen(false);
    }} />;

  if (compact || mobileSwitcher) return sidebar;
  return (
    <div
      className="contents"
      onMouseOver={(event) => {
        const match = resolveLinkAgent(event.target);
        if (!match) return;
        if (hoverStateRef.current.link === match.link) return;
        clearHoverTimer();
        hoverStateRef.current.link = match.link;
        hoverStateRef.current.timer = window.setTimeout(() => {
          hoverStateRef.current.timer = null;
          warmConversation(match.agent);
        }, CONVERSATION_HOVER_PREFETCH_DWELL_MS);
      }}
      onMouseOut={(event) => {
        const activeLink = hoverStateRef.current.link;
        if (!activeLink) return;
        if (event.relatedTarget instanceof Node && activeLink.contains(event.relatedTarget)) return;
        clearHoverTimer();
      }}
      onPointerDown={(event) => {
        const match = resolveLinkAgent(event.target);
        if (!match) return;
        clearHoverTimer();
        warmConversation(match.agent, { foreground: true });
      }}
    >
      {sidebar}
    </div>
  );
}
