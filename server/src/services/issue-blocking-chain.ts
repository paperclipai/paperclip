export function findBlockingChain(
  adjacency: Pick<ReadonlyMap<string, readonly string[]>, "get">,
  issueId: string,
  blockerIssueIds: readonly string[],
): string[] | null {
  const first = blockerIssueIds[0];
  if (first === undefined) return null;
  const previous = new Map<string, string>();
  const queue = [issueId];
  search: for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    for (const next of adjacency.get(current) ?? []) {
      if (next === issueId || previous.has(next)) continue;
      previous.set(next, current);
      if (next === first) break search;
      queue.push(next);
    }
  }

  const blocker = blockerIssueIds.find(id => previous.has(id));
  if (blocker === undefined) return null;
  const chain = [blocker];
  let current = blocker;
  while (current !== issueId) {
    current = previous.get(current)!;
    chain.push(current);
  }
  return chain.reverse();
}
