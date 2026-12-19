export function partitionCredentialAgents<T extends { id: string }>(agents: readonly T[], selectedIds: ReadonlySet<string>) {
  const selected: T[] = [];
  const available: T[] = [];
  for (const agent of agents) {
    if (selectedIds.has(agent.id)) selected.push(agent);
    else available.push(agent);
  }
  return { selected, available };
}
