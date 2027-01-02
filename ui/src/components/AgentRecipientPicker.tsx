import { ChevronDown, Users } from "lucide-react";
import { useMemo } from "react";
import { AgentAvatar, type AvatarAgent } from "@/components/AgentAvatar";
import { InlineEntitySelector, type InlineEntityOption } from "@/components/InlineEntitySelector";
import { cn } from "@/lib/utils";

export const PEOPLE_RECIPIENT = "people";

export interface AgentRecipient {
  id: string;
  name: string;
  title?: string | null;
  status?: string;
  avatar: AvatarAgent;
}

export function AgentRecipientPicker({ agents, agentId, onChange, compact = false, onOpenChange, triggerTestId, className }: {
  agents: readonly AgentRecipient[];
  agentId: string | null;
  onChange: (agentId: string | null) => void;
  compact?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerTestId?: string;
  className?: string;
}) {
  const options = useMemo<InlineEntityOption[]>(() => [
    ...agents.map((agent) => ({ id: agent.id, label: agent.name, searchText: `${agent.name} ${agent.title ?? ""}` })),
    { id: PEOPLE_RECIPIENT, label: "Only people", searchText: "only people everyone humans team" },
  ], [agents]);
  const value = agentId ?? PEOPLE_RECIPIENT;
  const find = (id: string) => agents.find((agent) => agent.id === id);
  const identity = (id: string) => id === PEOPLE_RECIPIENT
    ? <Users aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    : <AgentAvatar agent={find(id)?.avatar ?? { id }} size={16} />;
  return (
    <InlineEntitySelector
      value={value}
      options={options}
      placeholder="Send to"
      mobileTitle="Send to"
      noneLabel=""
      hideNone
      openOnFocus={false}
      searchPlaceholder="Send to…"
      emptyMessage="No matches."
      onOpenChange={onOpenChange}
      onChange={(next) => {
        if (next && next !== value) onChange(next === PEOPLE_RECIPIENT ? null : next);
      }}
      triggerTestId={triggerTestId}
      className={cn(
        "h-8 gap-1.5 border-0 bg-transparent text-xs shadow-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-0",
        compact ? "px-1.5" : "px-2.5",
        className,
      )}
      renderTriggerValue={() => (
        <>
          {identity(value)}
          <span className="max-w-40 truncate">{agentId ? `To ${find(agentId)?.name ?? "agent"}` : "Only people"}</span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        </>
      )}
      renderOption={(option) => {
        const status = find(option.id)?.status;
        return (
          <>
            {identity(option.id)}
            <span className="truncate">{option.label}</span>
            {option.id === PEOPLE_RECIPIENT ? (
              <span className="shrink-0 text-xs text-muted-foreground">No agent answers</span>
            ) : status === "paused" || status === "error" ? (
              <span className="shrink-0 text-xs text-muted-foreground">{status === "paused" ? "Paused" : "Error"}</span>
            ) : null}
          </>
        );
      }}
    />
  );
}
