export type OutageSignal = {
  id: string;
  companyId: string;
  agentId: string;
  finishedAt: number;
  automatic: boolean;
  outcome: 'unreachable' | 'success' | 'other';
  failureKey: string | null;
};

// failureKey must come from a structured, reviewed unreachable classifier.
// Never use raw provider text, authentication errors or safeguard refusals.
export function matchingOutage(
  rows: OutageSignal[], companyId: string, agentId: string,
  now: number, windowMs: number,
): { failureKey: string; runIds: [string, string] } | null {
  const ordered = rows.filter(row => row.companyId === companyId && row.agentId === agentId
    && Number.isFinite(row.finishedAt) && row.finishedAt <= now && row.finishedAt >= now - windowMs)
    .sort((a, b) => b.finishedAt - a.finishedAt || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  let first: OutageSignal | null = null;
  for (const row of ordered) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    // A successful ordinary run is recovery evidence too; other agents are excluded above.
    if (row.outcome === 'success') return null;
    if (!row.automatic || row.outcome !== 'unreachable' || !row.failureKey) continue;
    if (!first) { first = row; continue; }
    if (row.failureKey !== first.failureKey) return null;
    return { failureKey: first.failureKey!, runIds: [first.id, row.id] };
  }
  return null;
}
