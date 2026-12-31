import { and, asc, eq, type SQL } from "drizzle-orm";
import { documentAnnotationAnchorSnapshots, documentAnnotationThreads as threads } from "@paperclipai/db";
import { anchorSnapshotToSelector, type DocumentAnnotationThread } from "@paperclipai/shared";
import { remapThreadAnchor } from "./document-annotation-anchors.js";
import { threadSelect } from "./document-annotations-read.js";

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
  const changed = [];
  const now = new Date();
  for (const thread of open) {
    if (thread.currentRevisionId === input.nextRevisionId) continue;
    const { previousAnchor, nextAnchor, suggestion, anchorState, anchorConfidence, failureReason } = remapThreadAnchor(thread, input.nextBody);
    const [updated] = await tx
      .update(threads)
      .set({
        currentRevisionId: input.nextRevisionId,
        currentRevisionNumber: input.nextRevisionNumber,
        anchorState,
        anchorConfidence,
        ...(nextAnchor ?? {}),
        anchorSelector: nextAnchor ? anchorSnapshotToSelector(nextAnchor) : thread.anchorSelector,
        suggestion,
        updatedAt: now,
      })
      .where(eq(threads.id, thread.id))
      .returning(threadSelect);
    const [snapshot] = await tx
      .insert(documentAnnotationAnchorSnapshots)
      .values({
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
      })
      .returning();
    changed.push({ thread: updated, snapshot });
  }
  return changed;
}
