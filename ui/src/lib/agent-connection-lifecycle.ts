import type { AgentLifecycleState } from "@paperclipai/shared";

const unavailable = "Connection setup is unavailable. Refresh to check this agent’s status.";

const guidance: Record<AgentLifecycleState, string> = {
  pending_approval: "Waiting for an administrator to approve this hire. Setup can continue after approval.",
  preparing: unavailable,
  verifying: unavailable,
  ready: unavailable,
  pausing: "Paperclip is pausing this agent. After it pauses, resume it to continue setup.",
  paused: "Resume this agent in Paperclip to continue setup.",
  resuming: "Paperclip is resuming this agent. Refresh to check when setup can continue.",
  terminating: "Paperclip is terminating this agent. Wait for cleanup to finish before inviting a new agent.",
  cleaning_up: "Paperclip is cleaning up this agent after termination. Wait for cleanup to finish before inviting a new agent.",
  terminated: "This agent has been terminated. Invite a new agent to set up a connection.",
  rejected: "This agent’s hire was rejected. Invite a new agent to set up a connection.",
};

export function connectionLifecycleBlock(connection?: {
  agentLifecycleState: AgentLifecycleState;
  canConfigureConnection: boolean;
}) {
  return connection?.canConfigureConnection === false ? connection.agentLifecycleState ?? "ready" : undefined;
}

export function agentConnectionLifecycleGuidance(state: AgentLifecycleState) {
  return guidance[state] ?? unavailable;
}
