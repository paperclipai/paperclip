import { routineRevisions, routineRuns, routines, type Db } from "@paperclipai/db";
import type { RoutineRevisionSnapshotV1 } from "@paperclipai/shared";
import { and, eq, inArray, sql } from "drizzle-orm";

export function mergeExecutionEnv<T>(scopes: {
  environment: Record<string, T>;
  agent: Record<string, T>;
  project: Record<string, T>;
  routine: Record<string, T>;
}): Record<string, T> {
  return { ...scopes.environment, ...scopes.agent, ...scopes.project, ...scopes.routine };
}

type RoutineExecutionOrigin = { originKind: string | null; originId: string | null; originRunId: string | null };
type RoutineExecutionEnvironment = {
  routineId: string | null;
  env: RoutineRevisionSnapshotV1["routine"]["env"] | null;
  responsibleUserId: string | null;
};

export async function readRoutineExecutionEnvironments<T extends RoutineExecutionOrigin>(
  db: Pick<Db, "select">,
  companyId: string,
  origins: readonly T[],
) {
  const result = new Map<T, RoutineExecutionEnvironment>();
  const routineOrigins = origins.filter((origin): origin is T & { originId: string } =>
    origin.originKind === "routine_execution" && Boolean(origin.originId));
  if (!routineOrigins.length) return result;
  const runIds = [...new Set(routineOrigins.flatMap(({ originRunId }) => originRunId ? [originRunId] : []))];
  const rows = await db
    .select({
      routineId: routines.id,
      env: routines.env,
      responsibleUserId: routines.responsibleUserId,
      runId: routineRuns.id,
      runResponsibleUserId: routineRuns.responsibleUserId,
      revisionResponsibleUserId: routineRevisions.responsibleUserId,
      snapshot: routineRevisions.snapshot,
    })
    .from(routines)
    .leftJoin(routineRuns, and(
      eq(routineRuns.companyId, companyId),
      eq(routineRuns.routineId, routines.id),
      runIds.length ? inArray(routineRuns.id, runIds) : sql`false`,
    ))
    .leftJoin(routineRevisions, and(
      eq(routineRevisions.companyId, companyId),
      eq(routineRevisions.routineId, routines.id),
      eq(routineRevisions.id, routineRuns.routineRevisionId),
    ))
    .where(and(eq(routines.companyId, companyId), inArray(routines.id, [...new Set(routineOrigins.map(origin => origin.originId))])));
  const byRoutine = new Map(rows.map(row => [row.routineId, row]));
  const byRun = new Map(rows.flatMap(row => row.runId ? [[row.runId, row] as const] : []));
  for (const origin of routineOrigins) {
    const routine = byRoutine.get(origin.originId);
    const run = origin.originRunId ? byRun.get(origin.originRunId) : undefined;
    const matchingRun = run?.routineId === origin.originId ? run : undefined;
    const snapshot = matchingRun?.snapshot as RoutineRevisionSnapshotV1 | undefined;
    result.set(origin, snapshot?.version === 1 ? {
      routineId: origin.originId,
      env: snapshot.routine.env ?? null,
      responsibleUserId: matchingRun?.runResponsibleUserId ?? matchingRun?.revisionResponsibleUserId
        ?? snapshot.routine.responsibleUserId ?? null,
    } : {
      routineId: origin.originId,
      env: routine?.env ?? null,
      responsibleUserId: matchingRun?.runResponsibleUserId ?? routine?.responsibleUserId ?? null,
    });
  }
  return result;
}

export async function readRoutineExecutionEnvironment(
  db: Pick<Db, "select">,
  companyId: string,
  issueContext: RoutineExecutionOrigin | null,
) {
  const origin = issueContext
    ? (await readRoutineExecutionEnvironments(db, companyId, [issueContext])).get(issueContext) : undefined;
  return origin ?? { routineId: null, env: null, responsibleUserId: null };
}
