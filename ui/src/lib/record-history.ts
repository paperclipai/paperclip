import type { RecordChangeEntryDiff, RecordHistoryEntry } from "@paperclipai/shared";
import { isSameEditingSession } from "./document-revisions";

type DocumentChange = Extract<RecordChangeEntryDiff, { field: "document" }>;

export interface RecordHistoryItem {
  entry: RecordHistoryEntry;
  editorIds: string[];
}

function plainDocumentEdit({ eventKind, actorUserId, actorRunId, changes }: RecordHistoryEntry): DocumentChange | null {
  const [change] = changes;
  if (eventKind !== "document_updated" || !actorUserId || actorRunId || changes.length !== 1) return null;
  if (!change || !("field" in change) || change.field !== "document") return null;
  return change.restoredFromRevisionNumber == null && !change.changeSummary ? change : null;
}

export function groupRecordHistory(entries: readonly RecordHistoryEntry[]): RecordHistoryItem[] {
  const items: RecordHistoryItem[] = [];
  let next: { change: DocumentChange; createdAt: string } | null = null;
  for (const entry of entries) {
    const change = plainDocumentEdit(entry);
    if (!change) {
      items.push({ entry, editorIds: [] });
      next = null;
      continue;
    }
    const editorIds = change.contributorUserIds?.length ? change.contributorUserIds : [entry.actorUserId!];
    const item = items.at(-1);
    if (item && next && isSameEditingSession(entry.createdAt, next.createdAt)) {
      const merged: DocumentChange = { ...next.change, fromRevisionNumber: change.fromRevisionNumber };
      items[items.length - 1] = {
        entry: { ...item.entry, changes: [merged] },
        editorIds: [...new Set([...editorIds, ...item.editorIds])],
      };
      next = { change: merged, createdAt: entry.createdAt };
    } else {
      items.push({ entry, editorIds });
      next = { change, createdAt: entry.createdAt };
    }
  }
  return items;
}
