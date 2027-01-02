import { and, asc, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import { documentAnnotationAnchorSnapshots, documentAnnotationThreads as threads } from "@paperclipai/db";
import { anchorSnapshotToSelector, type DocumentAnnotationThread } from "@paperclipai/shared";
import { remapThreadAnchor } from "./document-annotation-anchors.js";
import { threadSelect } from "./document-annotations-read.js";

const WRITE_BATCH = 500;
const columns = getTableColumns(threads);
const REMAPPED_COLUMNS = Object.fromEntries(([
  "currentRevisionId", "currentRevisionNumber", "anchorState", "anchorConfidence", "anchorSelector", "suggestion", "updatedAt",
  "selectedText", "prefixText", "suffixText", "normalizedStart", "normalizedEnd", "markdownStart", "markdownEnd",
] as const).map((name) => [name, sql`excluded.${sql.identifier(columns[name].name)}`]));

export async function remapOpenThreads(
  tx: any,
  owner: SQL,
  input: { documentId: string; nextRevisionId: string | null; nextRevisionNumber: number; nextBody: string },
) {
  const open: DocumentAnnotationThread[] = await tx
    .select(threadSelect)
    .from(threads)
    .where(and(owner, eq(threads.documentId, input.documentId), eq(threads.status, "open")))
    .orderBy(asc(threads.id))
    .for("update");
  const now = new Date();
  const remapped = open.filter((thread) => thread.currentRevisionId !== input.nextRevisionId).map((thread) => {
    const { previousAnchor, nextAnchor, suggestion, anchorState, anchorConfidence, failureReason } = remapThreadAnchor(thread, input.nextBody);
    return {
      thread: {
        ...thread,
        currentRevisionId: input.nextRevisionId,
        currentRevisionNumber: input.nextRevisionNumber,
        anchorState,
        anchorConfidence,
        ...(nextAnchor ?? {}),
        anchorSelector: nextAnchor ? anchorSnapshotToSelector(nextAnchor) : thread.anchorSelector,
        suggestion,
        updatedAt: now,
      },
      snapshot: {
        companyId: thread.companyId,
        threadId: thread.id,
        documentId: thread.documentId,
        fromRevisionId: thread.currentRevisionId,
        fromRevisionNumber: thread.currentRevisionNumber,
        toRevisionId: input.nextRevisionId,
        toRevisionNumber: input.nextRevisionNumber,
        previousAnchor,
        nextAnchor,
        anchorState,
        anchorConfidence,
        failureReason,
        createdAt: now,
      },
    };
  });
  const saved = new Map<string, { thread: DocumentAnnotationThread; snapshot: typeof documentAnnotationAnchorSnapshots.$inferSelect }>();
  for (let start = 0; start < remapped.length; start += WRITE_BATCH) {
    const batch = remapped.slice(start, start + WRITE_BATCH);
    const updated: DocumentAnnotationThread[] = await tx
      .insert(threads)
      .values(batch.map(({ thread }) => thread))
      .onConflictDoUpdate({ target: threads.id, set: REMAPPED_COLUMNS })
      .returning(threadSelect);
    const snapshots: (typeof documentAnnotationAnchorSnapshots.$inferSelect)[] = await tx
      .insert(documentAnnotationAnchorSnapshots)
      .values(batch.map(({ snapshot }) => snapshot))
      .returning();
    const byThread = new Map(snapshots.map((snapshot) => [snapshot.threadId, snapshot]));
    for (const thread of updated) saved.set(thread.id, { thread, snapshot: byThread.get(thread.id)! });
  }
  return remapped.map(({ thread }) => saved.get(thread.id)!);
}
