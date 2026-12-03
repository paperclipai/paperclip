export function credentialAccessBadges<T extends { id: string }>(
  agents: readonly T[],
  selected: ReadonlySet<string>,
  allAgents: boolean,
) {
  const count = allAgents ? agents.length : selected.size;
  const visible: T[] = [];
  for (const agent of agents) {
    if (visible.length === Math.min(4, count)) break;
    if (allAgents || selected.has(agent.id)) visible.push(agent);
  }
  return { visible, remaining: count - visible.length };
}
