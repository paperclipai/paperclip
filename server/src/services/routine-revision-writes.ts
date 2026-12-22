import { and, eq } from "drizzle-orm";
import { routineRevisions, routines, type Db } from "@paperclipai/db";
import type { RoutineRevisionSnapshotV1 } from "@paperclipai/shared";

type RoutineRow = typeof routines.$inferSelect;
type RevisionWriter = Pick<Db, "insert" | "update">;

export async function persistRoutineRevision(
  db: RevisionWriter,
  routine: RoutineRow,
  snapshot: RoutineRevisionSnapshotV1,
  metadata: Partial<Pick<typeof routineRevisions.$inferInsert,
    "changeSummary" | "restoredFromRevisionId" | "createdByAgentId" | "createdByUserId" | "createdByRunId"
  >>,
) {
  const nextRevisionNumber = routine.latestRevisionId ? routine.latestRevisionNumber + 1 : 1;
  const now = new Date();
  const [revision] = await db.insert(routineRevisions).values({
    ...metadata,
    companyId: routine.companyId,
    routineId: routine.id,
    revisionNumber: nextRevisionNumber,
    title: snapshot.routine.title,
    description: snapshot.routine.description,
    snapshot,
    responsibleUserId: snapshot.routine.responsibleUserId ?? null,
    createdAt: now,
  }).returning();

  const [updatedRoutine] = await db.update(routines)
    .set({ latestRevisionId: revision.id, latestRevisionNumber: nextRevisionNumber, updatedAt: now })
    .where(eq(routines.id, routine.id))
    .returning();

  return {
    revision,
    routine: updatedRoutine ?? {
      ...routine, latestRevisionId: revision.id, latestRevisionNumber: nextRevisionNumber, updatedAt: now,
    },
  };
}

export async function reviseRoutineAfterSecretRemoval(db: RevisionWriter & Pick<Db, "select">, routine: RoutineRow) {
  if (!routine.latestRevisionId) return;
  const [previous] = await db.select().from(routineRevisions).where(and(
    eq(routineRevisions.id, routine.latestRevisionId),
    eq(routineRevisions.companyId, routine.companyId),
    eq(routineRevisions.routineId, routine.id),
  ));
  if (!previous) return;

  // New runs pin the current revision. Keep history and the authority this
  // routine runs under, and publish a new revision with its updated env.
  await persistRoutineRevision(db, routine, {
    ...previous.snapshot,
    routine: { ...previous.snapshot.routine, env: routine.env },
  }, {
    changeSummary: "Removed environment variables for a deleted secret",
    createdByAgentId: previous.createdByAgentId,
    createdByUserId: previous.createdByUserId,
    createdByRunId: previous.createdByRunId,
  });
}
