import { useMemo } from "react";
import { AgentRecipientPicker } from "@/components/AgentRecipientPicker";
import { PROJECT_CHAT_PEOPLE, useProjectChatIdentity, useProjectChatRecipient } from "./project-chat-room";

export function ProjectChatRecipientPicker({ compact = false, onOpenChange }: {
  compact?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const recipient = useProjectChatRecipient();
  const agentById = useProjectChatIdentity()?.agentById;
  const agents = useMemo(() => (recipient?.agents ?? []).map((agent) => ({
    id: agent.id,
    name: agent.name,
    title: agent.title,
    status: agentById?.get(agent.id)?.status,
    avatar: agentById?.get(agent.id) ?? agent,
  })), [agentById, recipient?.agents]);
  if (!recipient) return null;
  return (
    <AgentRecipientPicker
      agents={agents}
      agentId={recipient.value === PROJECT_CHAT_PEOPLE ? null : recipient.value.slice(6)}
      onChange={(agentId) => recipient.select(agentId ? `agent:${agentId}` : PROJECT_CHAT_PEOPLE)}
      compact={compact}
      onOpenChange={onOpenChange}
      triggerTestId="project-chat-recipient"
    />
  );
}
