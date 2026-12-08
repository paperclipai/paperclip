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

/**
 * Runs a save plan in order. The attach waits for the flag update: while the flag is still on,
 * the server drops unpinned all-agents keys from an agent sync, so a concurrent attach is lost.
 * A failed flag update (reported by its own toast) skips the attach.
 */
export async function runAttachAgentsSave(
  plan: AttachAgentsSavePlan,
  handlers: {
    updateFlag?: (value: boolean) => Promise<boolean>;
    attach: (agentIds: string[], versionId: string | null) => unknown;
  },
): Promise<void> {
  if (plan.appliesToAllAgents !== undefined && handlers.updateFlag) {
    if (!(await handlers.updateFlag(plan.appliesToAllAgents))) return;
  }
  if (plan.attach) await handlers.attach(plan.attach.agentIds, plan.attach.versionId);
}
