import { ChevronDown, Users } from "lucide-react";
import { useMemo } from "react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { InlineEntitySelector, type InlineEntityOption } from "@/components/InlineEntitySelector";
import { cn } from "@/lib/utils";
import { PROJECT_CHAT_PEOPLE, useProjectChatIdentity, useProjectChatRecipient, type ProjectChatRecipientValue } from "./project-chat-room";

export function ProjectChatRecipientPicker({ compact = false, onOpenChange }: {
  compact?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const recipient = useProjectChatRecipient();
  const agentById = useProjectChatIdentity()?.agentById;
  const options = useMemo<InlineEntityOption[]>(() => [
    ...(recipient?.agents ?? []).map((agent) => ({
      id: `agent:${agent.id}`, label: agent.name, searchText: `${agent.name} ${agent.title ?? ""}`,
    })),
    { id: PROJECT_CHAT_PEOPLE, label: "Only people", searchText: "only people everyone humans team" },
  ], [recipient?.agents]);
  if (!recipient) return null;
  const identity = (id: string, size: 16) => id === PROJECT_CHAT_PEOPLE
    ? <Users aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    : <AgentAvatar agent={agentById?.get(id.slice(6)) ?? { id: id.slice(6) }} size={size} />;
  return (
    <InlineEntitySelector
      value={recipient.value}
      options={options}
      placeholder="Send to"
      mobileTitle="Send to"
      noneLabel=""
      hideNone
      openOnFocus={false}
      searchPlaceholder="Send to…"
      emptyMessage="No matches."
      onOpenChange={onOpenChange}
      onChange={(value) => {
        if (value && value !== recipient.value) recipient.select(value as ProjectChatRecipientValue);
      }}
      triggerTestId="project-chat-recipient"
      className={cn(
        "h-8 gap-1.5 border-0 bg-transparent text-xs shadow-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-0",
        compact ? "px-1.5" : "px-2.5",
      )}
      renderTriggerValue={() => (
        <>
          {identity(recipient.value, 16)}
          <span className="max-w-40 truncate">{recipient.value === PROJECT_CHAT_PEOPLE ? "Only people" : `To ${recipient.label}`}</span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        </>
      )}
      renderOption={(option) => {
        const status = option.id === PROJECT_CHAT_PEOPLE ? null : agentById?.get(option.id.slice(6))?.status;
        return (
          <>
            {identity(option.id, 16)}
            <span className="truncate">{option.label}</span>
            {option.id === PROJECT_CHAT_PEOPLE ? (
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
