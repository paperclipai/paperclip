import { isAgentStatusInvokable, type Agent } from "@paperclipai/shared";

export function agentChatUnavailableReason(agent: Agent): string | null {
  switch (agent.status) {
    case "paused":
      if (agent.pauseReason === "setup") return "This agent is still being set up. Finish setup in Agent settings to send a message.";
      if (agent.pauseReason === "budget") return "This agent reached its budget limit. Update its budget to resume messaging.";
      return "This agent is paused. Resume it to send a message.";
    case "terminated":
      return "This agent is offline. Choose another agent to send a message.";
    case "pending_approval":
      return "This agent is waiting for approval. Approve it to send a message.";
    case "error":
      return "This agent is unavailable. Check its adapter in Agent settings.";
  }

  if (agent.orgChainHealth?.status === "invalid_org_chain") {
    return "This agent is unavailable. Fix its reporting line in Agent settings.";
  }
  if (!isAgentStatusInvokable(agent.status)) {
    return "This agent is unavailable. Check its status in Agent settings.";
  }
  const adapterSetting = agent.adapterType === "process" ? "command"
    : agent.adapterType === "http" ? "url" : null;
  if (!agent.adapterType || (adapterSetting && !agent.adapterConfig?.[adapterSetting])) {
    return "This agent has no working adapter. Configure it in Agent settings.";
  }
  return null;
}
