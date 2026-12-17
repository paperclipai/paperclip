function selectorRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function selectorListValues(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
  }
  return [];
}

function selectorGovernsAgent(
  selector: Record<string, unknown> | null | undefined,
  normalizedAgentId: string,
): boolean {
  if (!selector) return true;
  const singleAgent = typeof selector.agentId === "string" ? selector.agentId.trim() : "";
  if (singleAgent && singleAgent.toLowerCase() !== normalizedAgentId) return false;
  const manyAgents = selectorListValues(selector.agentIds);
  if (manyAgents.length > 0 && !manyAgents.some((id) => id.toLowerCase() === normalizedAgentId)) {
    return false;
  }
  const singleActor = typeof selector.actorType === "string" ? selector.actorType.trim() : "";
  if (singleActor && singleActor !== "agent") return false;
  const manyActors = selectorListValues(selector.actorTypes);
  if (manyActors.length > 0 && !manyActors.includes("agent")) return false;
  return true;
}

/**
 * Returns true when a tool policy's selectors and actor/context conditions can
 * match the given agent. Mirrors the gateway's conjunctive singular+plural
 * selector semantics (`agentId` AND `agentIds`, `actorType` AND `actorTypes`)
 * across `selectors`, `conditions.actor`, and `conditions.context`.
 */
export function policyGovernsAgent(
  policy: {
    selectors?: Record<string, unknown> | null;
    conditions?: Record<string, unknown> | null;
  },
  agentId: string,
): boolean {
  const normalizedAgentId = agentId.trim().toLowerCase();
  if (!selectorGovernsAgent(selectorRecord(policy.selectors), normalizedAgentId)) return false;
  const conditions = selectorRecord(policy.conditions);
  if (conditions) {
    if (!selectorGovernsAgent(selectorRecord(conditions.actor), normalizedAgentId)) return false;
    if (!selectorGovernsAgent(selectorRecord(conditions.context), normalizedAgentId)) return false;
  }
  return true;
}
