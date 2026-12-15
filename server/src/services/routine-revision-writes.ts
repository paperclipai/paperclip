import { and, eq, inArray } from "drizzle-orm";
import { routineRevisions, routines, type Db } from "@paperclipai/db";
import { inSupportSessionScope } from "@paperclipai/db/work-origin";
import type { RoutineRevisionSnapshotV1 } from "@paperclipai/shared";

type RoutineRow = typeof routines.$inferSelect;
type RevisionWriter = Pick<Db, "insert" | "update" | "select">;
type RevisionParts = Pick<typeof routineRevisions.$inferSelect, "snapshot" | "supportSessionParts">;

/** The parts of a routine that tell its runs what to do or make them start. */
function directingParts(snapshot: RoutineRevisionSnapshotV1 | undefined): Map<string, string> {
  if (!snapshot) return new Map();
  const { title, description, assigneeAgentId, projectId, variables, env, status } = snapshot.routine;
  return new Map<string, unknown>([
    ...Object.entries({ title, description, assigneeAgentId, projectId, variables, env }),
    // A paused routine or a trigger that is off starts nothing.
    ...(status === "active" ? [["status", status] as const] : []),
    ...snapshot.triggers.filter((trigger) => trigger.enabled).map((trigger) => [`trigger:${trigger.id}`, trigger] as const),
  ].map(([part, value]) => [part, JSON.stringify(value ?? null)])) as Map<string, string>;
}

/**
 * The parts that a support session wrote and that still stand. Its save adds
 * what it changed. A person who rewrites the instructions takes the whole
 * routine back. Any other save by a person removes only what that person
 * changed, so a new schedule never releases instructions that support wrote. A
 * restored part keeps the origin it had in the restored version. Agents and
 * the system change nothing.
 */
export function supportWrittenParts(input: {
  previous?: RevisionParts;
  restored?: RevisionParts;
  next: RoutineRevisionSnapshotV1;
  support: boolean;
  byPerson: boolean;
}): string[] {
  const before = directingParts(input.previous?.snapshot);
  const after = directingParts(input.next);
  const written = new Set(input.previous?.supportSessionParts ?? []);
  for (const [part, value] of after) {
    if (before.get(part) === value) continue;
    if (input.support) written.add(part);
    else if (input.restored?.supportSessionParts.includes(part)) written.add(part);
    else if (input.byPerson) written.delete(part);
  }
  // Without a description, the title is the instruction.
  const instruction = input.next.routine.description?.trim() ? "description" : "title";
  if (!input.support && input.byPerson && before.get(instruction) !== after.get(instruction)
    && !input.restored?.supportSessionParts.includes(instruction)) {
    for (const part of written) if (!input.restored?.supportSessionParts.includes(part)) written.delete(part);
  }
  return [...written].filter((part) => after.has(part)).sort();
}

export async function persistRoutineRevision(
  db: RevisionWriter,
  routine: RoutineRow,
  snapshot: RoutineRevisionSnapshotV1,
  metadata: Partial<Pick<typeof routineRevisions.$inferInsert,
    "changeSummary" | "restoredFromRevisionId" | "createdByAgentId" | "createdByUserId" | "createdByRunId"
  >>,
  byPerson = Boolean(metadata.createdByUserId) && !metadata.createdByAgentId,
) {
  const nextRevisionNumber = routine.latestRevisionId ? routine.latestRevisionNumber + 1 : 1;
  const now = new Date();
  const revisionIds = [routine.latestRevisionId, metadata.restoredFromRevisionId].filter((id): id is string => Boolean(id));
  const revisions = revisionIds.length === 0 ? [] : await db.select({
    id: routineRevisions.id, snapshot: routineRevisions.snapshot, supportSessionParts: routineRevisions.supportSessionParts,
  }).from(routineRevisions).where(and(inArray(routineRevisions.id, revisionIds), eq(routineRevisions.routineId, routine.id)));
  const supportSessionParts = supportWrittenParts({
    previous: revisions.find((row) => row.id === routine.latestRevisionId),
    restored: revisions.find((row) => row.id === metadata.restoredFromRevisionId),
    next: snapshot,
    support: inSupportSessionScope(),
    byPerson,
  });
  const [revision] = await db.insert(routineRevisions).values({
    ...metadata,
    companyId: routine.companyId,
    routineId: routine.id,
    revisionNumber: nextRevisionNumber,
    title: snapshot.routine.title,
    description: snapshot.routine.description,
    snapshot,
    supportSessionParts,
    responsibleUserId: snapshot.routine.responsibleUserId ?? null,
    createdAt: now,
  }).returning();

  const [updatedRoutine] = await db.update(routines)
    .set({ latestRevisionId: revision.id, latestRevisionNumber: nextRevisionNumber, supportSession: supportSessionParts.length > 0, updatedAt: now })
    .where(eq(routines.id, routine.id))
    .returning();

  return {
    revision,
    routine: updatedRoutine ?? {
      ...routine, latestRevisionId: revision.id, latestRevisionNumber: nextRevisionNumber, supportSession: supportSessionParts.length > 0, updatedAt: now,
    },
  };
}

export async function reviseRoutineAfterSecretRemoval(db: RevisionWriter, routine: RoutineRow) {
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
  }, false);
}
