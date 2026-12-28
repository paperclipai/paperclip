
export const AGENT_HOST_COMMAND_GRANT_KEY = "agents:configure_host_commands" as const;

export const AGENT_HOST_COMMAND_GRANT_SCOPE_FLAG = "agentPatchHostCommandGrant" as const;

export type AgentHostCommandGrantActor = {
  type: string;
  agentId?: string | null;
  keyScope?: { kind: string } | null;
  onBehalfOfUserId?: string | null;
};

export async function agentHostCommandGrantApplies(input: {
  actor: AgentHostCommandGrantActor;
  grant: { grantedByUserId?: string | null; scope?: Record<string, unknown> | null } | null | undefined;
  isInstanceAdmin: (userId: string) => Promise<boolean>;
}): Promise<boolean> {
  const { actor, grant } = input;
  if (actor.type !== "agent" || !actor.agentId || !grant) return false;
  if (actor.keyScope && actor.keyScope.kind !== "standard") return false;
  // The grant covers every agent in the company, so a scoped copy never applies.
  if (grant.scope && Object.keys(grant.scope).length > 0) return false;
  if (!grant.grantedByUserId || !(await input.isInstanceAdmin(grant.grantedByUserId))) return false;
  const responsibleUserId = actor.onBehalfOfUserId?.trim();
  if (responsibleUserId && !(await input.isInstanceAdmin(responsibleUserId))) return false;
  return true;
}
