import type { Issue } from "@paperclipai/shared";

type Child = Pick<Issue, "companyId" | "parentId" | "status">
  & Partial<Pick<Issue, "id" | "displayStatus" | "hiddenAt" | "conversationAgentId" | "isArchivedForMe" | "archivedAt">>;

function tier({ status, displayStatus }: Child) {
  // Match resolveTaskStatusPresentation, including a completed task with a stale projection.
  switch (status === "in_progress" ? displayStatus ?? status : status) {
    case "in_review": return 0;
    case "blocked": return 1;
    case "done":
    case "cancelled": return 3;
    default: return 2;
  }
}

// Partition the entire readable sibling set before taking the first ten.
export function orderSubtasks<T extends Child>(parent: Pick<Issue, "id" | "companyId">, rows: readonly T[]) {
  const groups: T[][] = [[], [], [], []];
  for (const row of rows) {
    if (row.companyId !== parent.companyId || row.parentId !== parent.id || row.id === parent.id
      || row.hiddenAt || row.conversationAgentId || (row.isArchivedForMe ?? !!row.archivedAt)) continue;
    groups[tier(row)].push(row);
  }
  return groups.flat();
}

export function subtaskPreview<T extends Child>(ordered: readonly T[], selectedId?: string) {
  const preview = ordered.slice(0, 10);
  if (!selectedId || preview.some(row => row.id === selectedId)) return preview;
  const selected = ordered.find(row => row.id === selectedId);
  if (selected) {
    // Only swap a peer. A finished selection must never hide unfinished work.
    const last = preview.at(-1);
    if (last && tier(last) === tier(selected)) preview[preview.length - 1] = selected;
  }
  return preview;
}
