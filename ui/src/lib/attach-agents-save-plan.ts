export type AttachAgentsSavePlan = {
  /** New "all agents" flag to save, when it changed. */
  appliesToAllAgents?: boolean;
  /** Per-agent assignment to save after the flag, if any. */
  attach?: { agentIds: string[]; versionId: string | null };
};

/**
 * What the "Add to agent" popover saves. While All agents is on, the agent rows and
 * version are locked, so only the flag can change; otherwise the selection is attached.
 */
export function planAttachAgentsSave(input: {
  savedAllAgents: boolean;
  draftAllAgents: boolean;
  agentIds: string[];
  versionId: string | null;
}): AttachAgentsSavePlan {
  const plan: AttachAgentsSavePlan = {};
  if (input.draftAllAgents !== input.savedAllAgents) plan.appliesToAllAgents = input.draftAllAgents;
  if (!input.draftAllAgents) plan.attach = { agentIds: input.agentIds, versionId: input.versionId };
  return plan;
}
