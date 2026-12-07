import { routineRevisions, routineRuns, routines, type Db } from "@paperclipai/db";
import type { RoutineRevisionSnapshotV1 } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";

export function mergeExecutionEnv<T>(scopes: {
  environment: Record<string, T>;
  agent: Record<string, T>;
  project: Record<string, T>;
  routine: Record<string, T>;
}): Record<string, T> {
  return { ...scopes.environment, ...scopes.agent, ...scopes.project, ...scopes.routine };
}

export async function readRoutineExecutionEnvironment(
  db: Pick<Db, "select">,
  companyId: string,
  issueContext: { originKind: string | null; originId: string | null; originRunId: string | null } | null,
) {
  if (
    !issueContext ||
    issueContext.originKind !== "routine_execution" ||
    !issueContext.originId
  ) {
    return { routineId: null, env: null, responsibleUserId: null };
  }

  const routineRun = issueContext.originRunId
    ? await db
        .select({
          routineRevisionId: routineRuns.routineRevisionId,
          responsibleUserId: routineRuns.responsibleUserId,
        })
        .from(routineRuns)
        .where(
          and(
            eq(routineRuns.id, issueContext.originRunId),
            eq(routineRuns.companyId, companyId),
            eq(routineRuns.routineId, issueContext.originId),
          ),
        )
        .then((rows) => rows[0] ?? null)
    : null;

  if (routineRun?.routineRevisionId) {
    const revision = await db
      .select({
        snapshot: routineRevisions.snapshot,
        responsibleUserId: routineRevisions.responsibleUserId,
      })
      .from(routineRevisions)
      .where(
        and(
          eq(routineRevisions.id, routineRun.routineRevisionId),
          eq(routineRevisions.companyId, companyId),
          eq(routineRevisions.routineId, issueContext.originId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const snapshot = revision?.snapshot as
      RoutineRevisionSnapshotV1 | undefined;
    if (snapshot?.version === 1) {
      return {
        routineId: issueContext.originId,
        env: snapshot.routine.env ?? null,
        responsibleUserId:
          routineRun?.responsibleUserId ??
          revision?.responsibleUserId ??
          snapshot.routine.responsibleUserId ??
          null,
      };
    }
  }

  const routine = await db
    .select({
      env: routines.env,
      responsibleUserId: routines.responsibleUserId,
    })
    .from(routines)
    .where(
      and(
        eq(routines.id, issueContext.originId),
        eq(routines.companyId, companyId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  return {
    routineId: issueContext.originId,
    env: routine?.env ?? null,
    responsibleUserId:
      routineRun?.responsibleUserId ?? routine?.responsibleUserId ?? null,
  };
}
