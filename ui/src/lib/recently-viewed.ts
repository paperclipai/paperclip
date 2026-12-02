export const RECENTLY_VIEWED_LIMIT = 15;

export type ViewedEntity = {
  kind: "Issue" | "Project" | "Agent" | "Chat" | "Session" | "Routine" | "File";
  id: string;
  title: string;
  to: string;
  label?: string;
};

function entityKind(kind: ViewedEntity["kind"]) {
  // The task page, Sessions, and Chat can all open the same stored issue.
  return kind === "Session" || kind === "Chat" ? "Issue" : kind;
}

export function addRecentlyViewed(entries: readonly ViewedEntity[], entry: ViewedEntity) {
  return [entry, ...entries.filter(item => entityKind(item.kind) !== entityKind(entry.kind) || item.id !== entry.id)]
    .slice(0, RECENTLY_VIEWED_LIMIT);
}
