import { Pin, PinOff } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { SIDEBAR_PINNED_AGENTS_MAX } from "@paperclipai/shared";
import { authApi } from "@/api/auth";
import { useCompany } from "@/context/CompanyContext";
import { usePinnedNavigation } from "@/hooks/usePinnedNavigation";
import { agentChatPinKey } from "@/lib/navigation-pin-keys";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

export { agentChatPinKey };

export function useAgentChatPins() {
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const userId = session.data?.user?.id ?? session.data?.session?.userId;
  const { selectedCompanyId } = useCompany();
  const navigation = usePinnedNavigation(selectedCompanyId, userId);
  return { ...navigation, orderedKeys: navigation.pins };
}

export function AgentChatPin({ agent, pins, className, inline = false, showError = !inline }: {
  agent: { id: string; companyId: string; name: string }; pins: ReturnType<typeof useAgentChatPins>; className?: string; inline?: boolean; showError?: boolean;
}) {
  const key = agentChatPinKey(agent.companyId, agent.id);
  const pinned = pins.keys.has(key);
  const atLimit = !pinned && pins.canPinAgent === false;
  const Icon = pinned ? PinOff : Pin;
  const action = `${pinned ? "Unpin" : "Pin"} ${agent.name}`;
  return <>
    <button type="button" aria-label={action} aria-pressed={pinned}
      title={atLimit ? `You can pin up to ${SIDEBAR_PINNED_AGENTS_MAX} agents` : action}
      disabled={!pins.canPin || atLimit}
      onClick={event => { event.preventDefault(); event.stopPropagation(); if (!atLimit) pins.toggle(key); }}
      className={cn(
        inline
          ? "flex size-8 pointer-coarse:size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:pointer-events-none"
          : "agent-chat-pin absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/agent-pin:opacity-100 group-focus-within/agent-pin:opacity-100 pointer-coarse:opacity-100 disabled:opacity-40 disabled:pointer-events-none",
        className,
      )}>
      <Icon aria-hidden className="size-4" />
    </button>
    {showError && pins.error && <span role="alert" className="text-xs text-destructive">{pins.error}</span>}
  </>;
}
