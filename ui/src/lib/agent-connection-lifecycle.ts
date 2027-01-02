import type { AgentLifecycleState } from "@paperclipai/shared";

export function agentConnectionLifecycleGuidance(connection: {
  agentLifecycleState: AgentLifecycleState;
  canConfigureConnection: boolean;
}) {
  if (connection.canConfigureConnection !== false) return;
  switch (connection.agentLifecycleState) {
    case "terminated":
      return "This agent has been terminated. Invite a new agent to set up a connection.";
    case "terminating":
      return "Paperclip is terminating this agent. Invite a new agent to set up a connection.";
    case "cleaning_up":
      return "Paperclip is cleaning up this agent after termination. Invite a new agent to set up a connection.";
    case "rejected":
      return "This agent’s hire was rejected. Invite a new agent to set up a connection.";
    case "pending_approval":
      return "Waiting for an administrator to approve this hire. Setup can continue after approval.";
    case "paused":
      return "Resume this agent in Paperclip to continue setup.";
    case "pausing":
      return "Paperclip is pausing this agent. After it pauses, resume it to continue setup.";
    case "resuming":
      return "Paperclip is resuming this agent. Refresh to check when setup can continue.";
    default:
      return "Connection setup is unavailable. Refresh to check this agent’s status.";
  }
}
