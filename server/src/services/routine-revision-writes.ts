import { and, eq, inArray } from "drizzle-orm";
import { routineRevisions, routines, type Db } from "@paperclipai/db";
import { inSupportSessionScope } from "@paperclipai/db/work-origin";
import type { RoutineRevisionSnapshotV1 } from "@paperclipai/shared";

type RoutineRow = typeof routines.$inferSelect;
type RevisionWriter = Pick<Db, "insert" | "update" | "select">;
type RevisionParts = Pick<typeof routineRevisions.$inferSelect, "snapshot" | "supportSessionParts">;

const part = (value: unknown) => JSON.stringify(value ?? null);
const NOTHING = part(null);

/**
 * Every field of a routine that tells its runs what to do, or that makes them
 * start. Labels and other display text are not here, so editing one changes
 * nothing. A webhook secret has no value in a snapshot: `persistRoutineRevision`
 * says when it is replaced.
 */
function directingParts(snapshot: RoutineRevisionSnapshotV1 | undefined): Map<string, string> {
  if (!snapshot) return new Map();
  const { title, description, assigneeAgentId, projectId, goalId, parentIssueId, variables, env, status } = snapshot.routine;
  const fields = (prefix: string, values: Record<string, unknown>) =>
    Object.entries(values).map(([field, value]) => [`${prefix}${field}`, part(value)] as const);
  return new Map([
    ...fields("", { title, description, assigneeAgentId, projectId, goalId, parentIssueId }),
    // A paused routine or a trigger that is off starts nothing.
    ...(status === "active" ? fields("", { status }) : []),
    ...fields("env:", env ?? {}),
    ...variables.flatMap(({ name, type, defaultValue, required, options }) =>
      fields(`variable:${name}:`, { type, defaultValue, required, options })),
    ...snapshot.triggers.flatMap(({ id, kind, enabled, cronExpression, timezone, publicId, signingMode, replayWindowSec }) =>
      fields(`trigger:${id}:`, {
        cronExpression, timezone, signingMode, replayWindowSec,
        ...(enabled ? { enabled } : {}),
        ...(kind === "webhook" ? { secret: "set" } : {}),
        // Without a signature, the address alone starts the routine.
        ...(signingMode === "none" ? { publicId } : {}),
      })),
  ]);
}

/**
 * The fields that a support session wrote and that still stand. Its save adds
 * each field that it changed. A person's save removes only the fields that the
 * person replaced, so the routine is ordinary again when nothing that support
 * wrote is left. A restored field keeps the origin it had in the restored
 * version. Agents and the system change nothing.
 */
export function supportWrittenParts(input: {
  previous?: RevisionParts;
  restored?: RevisionParts;
  next: RoutineRevisionSnapshotV1;
  support: boolean;
  byPerson: boolean;
  /** Parts this save replaced whose value a snapshot does not hold. */
  replaced?: string[];
}): string[] {
  const before = directingParts(input.previous?.snapshot);
  const after = directingParts(input.next);
  const written = new Set(input.previous?.supportSessionParts ?? []);
  for (const [key, value] of after) {
    if ((before.get(key) ?? NOTHING) === value && !input.replaced?.includes(key)) continue;
    if (input.support || input.restored?.supportSessionParts.includes(key)) written.add(key);
    else if (input.byPerson) written.delete(key);
  }
  return [...written].filter((key) => after.has(key)).sort();
}

export async function persistRoutineRevision(
  db: RevisionWriter,
  routine: RoutineRow,
  snapshot: RoutineRevisionSnapshotV1,
  metadata: Partial<Pick<typeof routineRevisions.$inferInsert,
    "changeSummary" | "restoredFromRevisionId" | "createdByAgentId" | "createdByUserId" | "createdByRunId"
  >>,
  { byPerson = Boolean(metadata.createdByUserId) && !metadata.createdByAgentId, rotatedTriggerId }: {
    byPerson?: boolean;
    /** The webhook trigger whose secret this save replaced. */
    rotatedTriggerId?: string;
  } = {},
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
    replaced: rotatedTriggerId ? [`trigger:${rotatedTriggerId}:secret`] : [],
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
  }, { byPerson: false });
}
