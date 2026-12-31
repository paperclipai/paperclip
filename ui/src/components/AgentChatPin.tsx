import { useMemo } from "react";
import { Pin, PinOff } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { agentsApi } from "@/api/agents";
import { authApi } from "@/api/auth";
import { useCompany } from "@/context/CompanyContext";
import { usePinnedNavigation } from "@/hooks/usePinnedNavigation";
import { agentChatPinKey } from "@/lib/navigation-pin-keys";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { getPinButtonState } from "./NavigationPinButton";

export { agentChatPinKey };

export function useAgentChatPins() {
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const userId = session.data?.user?.id ?? session.data?.session?.userId;
  const { selectedCompanyId } = useCompany();
  const agents = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const activeAgentIds = useMemo(() => {
    if (!agents.data) return null;
    const ids = new Set<string>();
    for (const agent of agents.data) {
      if (agent.status !== "terminated") ids.add(agent.id);
    }
    return ids;
  }, [agents.data]);
  const navigation = usePinnedNavigation(selectedCompanyId, userId, { activeAgentIds });
  return { ...navigation, orderedKeys: navigation.pins };
}

export function AgentChatPin({ agent, pins, className, inline = false, showError = !inline }: {
  agent: { id: string; companyId: string; name: string }; pins: ReturnType<typeof useAgentChatPins>; className?: string; inline?: boolean; showError?: boolean;
}) {
  const key = agentChatPinKey(agent.companyId, agent.id);
  const { pinned, action, disabled, title } = getPinButtonState(pins, key, agent.name);
  const Icon = pinned ? PinOff : Pin;
  return <>
    <button type="button" aria-label={action} aria-pressed={pinned}
      title={title}
      disabled={disabled}
      onClick={event => { event.preventDefault(); event.stopPropagation(); if (!disabled) pins.toggle(key); }}
      className={cn(
        inline
          ? "flex size-8 pointer-coarse:size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
          : "agent-chat-pin absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/agent-pin:opacity-100 group-focus-within/agent-pin:opacity-100 pointer-coarse:opacity-100 disabled:opacity-40",
        className,
      )}>
      <Icon aria-hidden className="size-4" />
    </button>
    {showError && pins.error && <span role="alert" className="text-xs text-destructive">{pins.error}</span>}
  </>;
}
