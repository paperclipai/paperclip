import type { Issue } from "@paperclipai/shared";

type Child = Pick<Issue, "companyId" | "parentId" | "status">
  & Partial<Pick<Issue, "displayStatus" | "hiddenAt" | "conversationAgentId" | "isArchivedForMe" | "archivedAt">>;

export function openSubtasks<T extends Child>(parent: Pick<Issue, "id" | "companyId">, rows: readonly T[]) {
  const reviews: T[] = [];
  const blocked: T[] = [];
  const other: T[] = [];
  for (const row of rows) {
    if (row.companyId !== parent.companyId || row.parentId !== parent.id
      || row.hiddenAt || row.conversationAgentId || (row.isArchivedForMe ?? !!row.archivedAt)) continue;
    // Match resolveTaskStatusPresentation. A stored transition away from in_progress
    // takes precedence over an older display projection.
    const { status, displayStatus } = row;
    switch (status === "in_progress" ? displayStatus ?? status : status) {
      case "done":
      case "cancelled": break;
      case "in_review": reviews.push(row); break;
      case "blocked": blocked.push(row); break;
      default: other.push(row);
    }
  }
  return reviews.concat(blocked, other);
}
