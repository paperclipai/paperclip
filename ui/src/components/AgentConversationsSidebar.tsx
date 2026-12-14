import { useEffect, useMemo, useRef } from "react";
import type { Agent } from "@paperclipai/shared";
import { AgentConversationSidebar } from "./AgentConversationSidebar";
import { queryViewKind } from "./QueryView";
import { useAgentChatNavigation, useOpenAgentChat } from "@/hooks/useAgentChatNavigation";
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

/** Account- and company-scoped data for the secondary chat navigation. */
export function AgentConversationsSidebar({ compact = false, mobileSwitcher = false }: { compact?: boolean; mobileSwitcher?: boolean } = {}) {
  const { companyId, userId, agents, chats, session } = useAgentChatNavigation();
  const agentChatPins = useAgentChatPins();
  const unreadMessageCounts = useMemo(() => new Map((chats.data ?? [])
    .flatMap(chat => chat.conversationAgentId && chat.unreadMessageCount
      ? [[chat.conversationAgentId, chat.unreadMessageCount] as const] : [])), [chats.data]);
  const openChat = useOpenAgentChat(companyId, userId);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { openNewAgent } = useDialogActions();
  const memberships = useResourceMemberships(companyId);
  const { isMobile, setSidebarOpen } = useSidebar();
  const { pathname } = useLocation();
  const currentPath = useRef<string | undefined>(pathname);
  useEffect(() => {
    currentPath.current = pathname;
    return () => { currentPath.current = undefined; };
  }, [pathname]);
  const activeRef = pathname.split("/chats/")[1]?.split("/")[0];
  const roster = agents.data ?? EMPTY_AGENTS;
  const missingIds = useMemo(() => {
    if (!agents.isSuccess) return [];
    const rosterIds = new Set(roster.map(agent => agent.id));
    return [...new Set((chats.data ?? [])
      .flatMap(chat => chat.conversationAgentId && !rosterIds.has(chat.conversationAgentId) ? [chat.conversationAgentId] : []))];
  }, [agents.isSuccess, chats.data, roster]);
  const historyAgents = useQueries({ queries: missingIds.map(id => ({
    queryKey: queryKeys.agents.detail(id), queryFn: () => agentsApi.get(id, companyId!),
  })) });
  const historyAgentsSignature = historyAgents
    .map(result => `${result.data?.id ?? ""}:${String(result.data?.updatedAt ?? "")}`)
    .join("|");
  const { active, orderedAgents } = useMemo(() => {
    const byId = new Map(roster.map(agent => [agent.id, agent]));
    for (const result of historyAgents) if (result.data) byId.set(result.data.id, result.data);
    const resolvedActive = [...byId.values()].find(agent => agent.id === activeRef || (agent.status !== "terminated" && encodeURIComponent(agentRouteRef(agent)) === activeRef));
    const conversations = (chats.data ?? []).flatMap(chat => {
      const agent = chat.conversationAgentId ? byId.get(chat.conversationAgentId) : undefined;
      return agent ? [agent] : [];
    });
    const listedIds = new Set(conversations.map(agent => agent.id));
    const teammates = roster
      .filter(agent => !listedIds.has(agent.id) && (agent.id === resolvedActive?.id || agent.status !== "terminated"
        && (!memberships.isSuccess || resourceMembershipState(memberships.data, "agent", agent.id) !== "left")))
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
    const orderedAgents = [...conversations, ...teammates];
    if (resolvedActive && !orderedAgents.some(agent => agent.id === resolvedActive.id)) orderedAgents.push(resolvedActive);
    return { active: resolvedActive, orderedAgents };
  }, [roster, chats.data, activeRef, historyAgentsSignature, memberships.isSuccess, memberships.data]);
  const activeId = active?.id;
  const existingChatAgentIds = useMemo(() => {
    const ids = (chats.data ?? []).flatMap(chat => chat.conversationAgentId ? [chat.conversationAgentId] : []);
    if (activeId && !ids.includes(activeId)) ids.unshift(activeId);
    return ids;
  }, [chats.data, activeId]);
  const unreadAgentIds = useMemo(() => (chats.data ?? [])
    .flatMap(chat => chat.isUnreadForMe && chat.conversationAgentId ? [chat.conversationAgentId] : []), [chats.data]);
  const previews = useMemo(() => Object.fromEntries((chats.data ?? []).filter(chat => chat.conversationState === "active")
    .map(chat => [chat.conversationAgentId!, "Working…"])), [chats.data]);
  const pinnedAgentIds = useMemo(() => {
    const prefix = `agent-chat:${companyId}:`;
    return agentChatPins.orderedKeys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  }, [companyId, agentChatPins.orderedKeys]);
  return <AgentConversationSidebar key={`${companyId}:${userId}`} agents={orderedAgents} availableAgents={roster}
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
    onDeleteAgent={async agent => {
      const purge = agent.status === "terminated";
      const openPath = agent.id === activeId ? pathname : undefined;
      if (purge) await agentsApi.remove(agent.id, companyId!);
      else await agentsApi.terminate(agent.id, companyId!);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId!) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agentChats.list(companyId, userId) }),
      ]);
      if (purge) queryClient.removeQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      else void queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      if (openPath && currentPath.current === openPath) navigate(purge ? "/chats" : `/chats/${encodeURIComponent(agent.id)}`, { replace: true });
    }}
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
      navigate(`/chats/${encodeURIComponent(agent.status === "terminated" ? agent.id : agentRouteRef(agent))}`);
      if (isMobile) setSidebarOpen(false);
    }} />;
}
