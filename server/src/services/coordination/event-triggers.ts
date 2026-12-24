import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import {
  companies, coordinationDependencyEdges, recordDatabases, recordRequirements, records,
  requirements, routineEventTriggers, routineRuns, routineTriggerEventBuffer, routines,
  type Db, type RoutineEventTriggerRow,
} from "@paperclipai/db";
import {
  evaluateCelBoolean, humanizeRoutineEventTrigger, type CanonicalRecordView, type RecordEventType,
  type ReviewEventType, type RoutineEventTriggerDto, type SourceTrustMetadata, type UpsertRoutineEventTriggerInput,
} from "@paperclipai/shared";
import { filterRecordEventTriggersForTrustInTx } from "./event-trigger-trust.js";
import { notFound } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import type { DeadlineReconciliationSnapshot } from "../deadline-reconciliation.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { idleDeadlineRowLimit, isFutureIdleDeadline, type IdleDeadlineSnapshot } from "../idle-deadline-types.js";
import type { IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { assertDatabasePermission, type DbOrTx, type RecordServiceActor } from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import { createCollectionSnapshotCache, validateCelPropertyKeysForDatabaseInTx } from "./canonical-record.js";
import { assertActorCanReadRequirementOwnerInTx } from "./record-requirements.js";
import {
  filterReadableDatabaseIdsInTx,
  filterReadableResponsibilityIdsInTx,
} from "./responsibility-access.js";
import {
  createEvaluationBatchContext,
  PENDING_RECONCILE_REASON,
  reconcileDependentsForEntityInTx,
  refreshRecordRequirementCacheInTx,
  wakeTasksUnblockedByRequirements,
} from "./evaluation.js";

export function mapRoutineEventTriggerRow(params: {
  row: RoutineEventTriggerRow;
  databaseName: string;
  databasePath: string;
  requirementTitle?: string | null;
}): RoutineEventTriggerDto {
  const { row, databaseName, databasePath, requirementTitle } = params;
  const humanized = humanizeRoutineEventTrigger({
    kind: row.kind,
    databaseName,
    databasePath,
    eventTypes: row.eventTypes ?? [],
    enteredCel: row.enteredCel ?? null,
    batchWindowSeconds: row.batchWindowSeconds,
    requirementTitle: requirementTitle ?? null,
  });
  return {
    id: row.id, companyId: row.companyId, routineId: row.routineId, kind: row.kind,
    label: row.label ?? null, enabled: row.enabled,
    watchDatabaseId: row.watchDatabaseId, watchDatabaseName: databaseName, watchDatabasePath: databasePath,
    watchRequirementId: row.watchRequirementId ?? null, eventTypes: row.eventTypes ?? [],
    enteredCel: row.enteredCel ?? null, filterCel: row.filterCel ?? null,
    batchWindowSeconds: row.batchWindowSeconds, maxBatchSize: row.maxBatchSize,
    nextFlushAt: row.nextFlushAt ? row.nextFlushAt.toISOString() : null,
    lastFiredAt: row.lastFiredAt ? row.lastFiredAt.toISOString() : null,
    humanSummary: humanized.humanSummary, whenThisRunsSegments: humanized.whenThisRunsSegments,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listRoutineEventTriggersForRoutinesInTx(
  tx: DbOrTx,
  companyId: string,
  routineIds: readonly string[],
  actor?: RecordServiceActor,
): Promise<Map<string, RoutineEventTriggerDto[]>> {
  const out = new Map<string, RoutineEventTriggerDto[]>();
  if (routineIds.length === 0) return out;

  const rows = await tx
    .select({
      trigger: routineEventTriggers, dbName: recordDatabases.name, dbPath: recordDatabases.path,
      reqTitle: requirements.title, reqOwnerDbId: requirements.ownerDatabaseId,
      reqOwnerRespId: requirements.ownerResponsibilityId, reqLocalRecId: requirements.localRecordId,
    })
    .from(routineEventTriggers)
    .innerJoin(recordDatabases, eq(recordDatabases.id, routineEventTriggers.watchDatabaseId))
    .leftJoin(requirements, eq(requirements.id, routineEventTriggers.watchRequirementId))
    .where(and(eq(routineEventTriggers.companyId, companyId), inArray(routineEventTriggers.routineId, [...routineIds])))
    .orderBy(asc(routineEventTriggers.createdAt));

  const localRecIds = [...new Set(rows.map((r) => r.reqLocalRecId).filter((v): v is string => Boolean(v)))];
  const localRecRows = actor && localRecIds.length > 0
    ? await tx.select({ id: records.id, databaseId: records.databaseId }).from(records).where(and(eq(records.companyId, companyId), inArray(records.id, localRecIds)))
    : [];
  const localRecDbById = new Map(localRecRows.map((r) => [r.id, r.databaseId]));
  const reqRespIds = [...new Set(rows.map((r) => r.reqOwnerRespId).filter((v): v is string => Boolean(v)))];
  const [readableDbIds, readableRespIds] = actor
    ? await Promise.all([
        filterReadableDatabaseIdsInTx(
          tx,
          companyId,
          [
            ...rows.map((r) => r.trigger.watchDatabaseId),
            ...rows.map((r) => r.reqOwnerDbId).filter((v): v is string => Boolean(v)),
            ...localRecRows.map((r) => r.databaseId),
          ],
          actor,
        ),
        filterReadableResponsibilityIdsInTx(tx, companyId, reqRespIds, actor),
      ])
    : [null, null];

  for (const r of rows) {
    if (readableDbIds && !readableDbIds.has(r.trigger.watchDatabaseId)) continue;
    if (actor && r.trigger.watchRequirementId) {
      const ownerDbUnreadable = Boolean(r.reqOwnerDbId && readableDbIds && !readableDbIds.has(r.reqOwnerDbId));
      const ownerRespUnreadable = Boolean(r.reqOwnerRespId && readableRespIds && !readableRespIds.has(r.reqOwnerRespId));
      const localDbId = r.reqLocalRecId ? localRecDbById.get(r.reqLocalRecId) : undefined;
      const localRecUnreadable = Boolean(r.reqLocalRecId && readableDbIds && (!localDbId || !readableDbIds.has(localDbId)));
      if (ownerDbUnreadable || ownerRespUnreadable || localRecUnreadable) continue;
    }
    const list = out.get(r.trigger.routineId) ?? [];
    list.push(
      mapRoutineEventTriggerRow({
        row: r.trigger,
        databaseName: r.dbName,
        databasePath: r.dbPath,
        requirementTitle: r.reqTitle ?? null,
      }),
    );
    out.set(r.trigger.routineId, list);
  }
  return out;
}

export async function upsertRoutineEventTrigger(
  db: Db,
  routineId: string,
  input: UpsertRoutineEventTriggerInput,
  actor?: RecordServiceActor,
): Promise<RoutineEventTriggerDto> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [routine] = await tx
      .select({ id: routines.id, companyId: routines.companyId })
      .from(routines)
      .where(eq(routines.id, routineId))
      .limit(1);
    if (!routine) throw notFound("Routine not found");

    const watchDb = await resolveDatabaseOrThrow(tx, routine.companyId, input.watchDatabaseId);
    await assertDatabasePermission(tx, watchDb, actor, "read");
    await validateCelPropertyKeysForDatabaseInTx({
      tx, companyId: routine.companyId, databaseId: watchDb.id, expressions: [input.filterCel, input.enteredCel],
    });

    let reqTitle: string | null = null;
    if (input.watchRequirementId) {
      const [reqRow] = await tx
        .select({
          id: requirements.id, title: requirements.title, ownerDatabaseId: requirements.ownerDatabaseId,
          ownerResponsibilityId: requirements.ownerResponsibilityId, localRecordId: requirements.localRecordId,
        })
        .from(requirements)
        .where(and(eq(requirements.companyId, routine.companyId), eq(requirements.id, input.watchRequirementId)))
        .limit(1);
      if (!reqRow) throw notFound("Watched requirement not found");
      await assertActorCanReadRequirementOwnerInTx(tx, routine.companyId, reqRow, actor);
      reqTitle = reqRow.title;
    }

    const now = new Date();
    let saved: RoutineEventTriggerRow;

    if (input.triggerId) {
      const [updated] = await tx
        .update(routineEventTriggers)
        .set({
          kind: input.kind, label: input.label ?? null, enabled: input.enabled ?? true,
          watchDatabaseId: watchDb.id, watchRequirementId: input.watchRequirementId ?? null,
          eventTypes: input.eventTypes, enteredCel: input.enteredCel ?? null, filterCel: input.filterCel ?? null,
          batchWindowSeconds: input.batchWindowSeconds ?? 15, maxBatchSize: input.maxBatchSize ?? 50, updatedAt: now,
        })
        .where(and(eq(routineEventTriggers.companyId, routine.companyId), eq(routineEventTriggers.routineId, routine.id), eq(routineEventTriggers.id, input.triggerId)))
        .returning();
      if (!updated) throw notFound("Routine event trigger not found");
      saved = updated;
      if (saved.enabled) {
        let hasPendingFlush = saved.nextFlushAt !== null;
        if (!hasPendingFlush) {
          const [buffered] = await tx.select({ id: routineTriggerEventBuffer.id }).from(routineTriggerEventBuffer).where(eq(routineTriggerEventBuffer.triggerId, saved.id)).limit(1);
          if (buffered) {
            const [withFlush] = await tx.update(routineEventTriggers).set({ nextFlushAt: now, updatedAt: now }).where(eq(routineEventTriggers.id, saved.id)).returning();
            if (withFlush) saved = withFlush;
            hasPendingFlush = true;
          }
        }
        if (hasPendingFlush) await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, routine.companyId);
      }
    } else {
      const [inserted] = await tx
        .insert(routineEventTriggers)
        .values({
          companyId: routine.companyId, routineId: routine.id, kind: input.kind, label: input.label ?? null,
          enabled: input.enabled ?? true, watchDatabaseId: watchDb.id, watchRequirementId: input.watchRequirementId ?? null,
          eventTypes: input.eventTypes, enteredCel: input.enteredCel ?? null, filterCel: input.filterCel ?? null,
          batchWindowSeconds: input.batchWindowSeconds ?? 15, maxBatchSize: input.maxBatchSize ?? 50, createdAt: now, updatedAt: now,
        })
        .returning();
      saved = inserted!;
    }

    return mapRoutineEventTriggerRow({ row: saved, databaseName: watchDb.name, databasePath: watchDb.path, requirementTitle: reqTitle });
  });
}

export async function deleteRoutineEventTrigger(
  db: Db,
  companyId: string,
  routineId: string,
  triggerId: string,
): Promise<boolean> {
  const deleted = await db
    .delete(routineEventTriggers)
    .where(and(eq(routineEventTriggers.companyId, companyId), eq(routineEventTriggers.routineId, routineId), eq(routineEventTriggers.id, triggerId)))
    .returning({ id: routineEventTriggers.id });
  return deleted.length > 0;
}

async function enqueueTriggerBufferEventInTx(params: {
  tx: DbOrTx;
  companyId: string;
  trigger: RoutineEventTriggerRow;
  recordId: string;
  eventType: string;
  payload: Record<string, unknown>;
  now: Date;
}): Promise<void> {
  const { tx, companyId, trigger, recordId, eventType, payload, now } = params;
  const [lockedTrigger] = await tx
    .select({ id: routineEventTriggers.id, nextFlushAt: routineEventTriggers.nextFlushAt, batchWindowSeconds: routineEventTriggers.batchWindowSeconds })
    .from(routineEventTriggers)
    .where(eq(routineEventTriggers.id, trigger.id))
    .for("update")
    .limit(1);
  if (!lockedTrigger) return;

  const flushDeadline = new Date(now.getTime() + lockedTrigger.batchWindowSeconds * 1000);
  const nextFlushAt =
    lockedTrigger.nextFlushAt && lockedTrigger.nextFlushAt.getTime() <= flushDeadline.getTime()
      ? lockedTrigger.nextFlushAt
      : flushDeadline;

  await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, companyId);

  const initialPayload: Record<string, unknown> = { ...payload, _seq: 1 };
  const rawPayloadJson = JSON.stringify(payload);
  await tx
    .insert(routineTriggerEventBuffer)
    .values({
      companyId,
      triggerId: trigger.id,
      recordId,
      eventType,
      payload: initialPayload,
      bufferedAt: now,
    })
    .onConflictDoUpdate({
      target: [routineTriggerEventBuffer.triggerId, routineTriggerEventBuffer.recordId],
      set: {
        eventType,
        payload: sql`${rawPayloadJson}::jsonb || jsonb_build_object('_seq', COALESCE((${routineTriggerEventBuffer.payload}->>'_seq')::int, 1) + 1)`,
        bufferedAt: sql`GREATEST(${now.toISOString()}::timestamptz, ${routineTriggerEventBuffer.bufferedAt} + interval '1 millisecond')`,
      },
    });

  await tx
    .update(routineEventTriggers)
    .set({
      nextFlushAt,
      updatedAt: now,
    })
    .where(eq(routineEventTriggers.id, trigger.id));
}

export async function bufferMatchingRecordEventTriggersInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
  recordId: string;
  eventType: RecordEventType;
  beforeView: CanonicalRecordView | null;
  beforeRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
  afterRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
  afterView: CanonicalRecordView;
  recordSourceTrust?: SourceTrustMetadata | null;
  now?: Date;
}): Promise<void> {
  const {
    tx,
    companyId,
    databaseId,
    recordId,
    eventType,
    beforeView,
    beforeRelations,
    afterRelations,
    afterView,
    recordSourceTrust,
  } = params;
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();

  const triggers = await tx
    .select({
      trigger: routineEventTriggers,
      assigneeAgentId: routines.assigneeAgentId,
      projectId: routines.projectId,
    })
    .from(routineEventTriggers)
    .innerJoin(routines, eq(routines.id, routineEventTriggers.routineId))
    .where(
      and(
        eq(routineEventTriggers.companyId, companyId),
        eq(routineEventTriggers.watchDatabaseId, databaseId),
        eq(routineEventTriggers.kind, "record_event"),
        eq(routineEventTriggers.enabled, true),
        eq(routines.status, "active"),
      ),
    );

  const eligibleTriggers = await filterRecordEventTriggersForTrustInTx({
    tx,
    companyId,
    databaseId,
    triggers,
    recordSourceTrust,
  });

  for (const { trigger } of eligibleTriggers) {
    if (!(trigger.eventTypes ?? []).includes(eventType)) continue;

    if (trigger.filterCel) {
      let ok = false;
      try {
        ok = evaluateCelBoolean(trigger.filterCel, {
          r: afterView,
          self: afterView,
          rel: afterRelations ?? {},
          now: nowIso,
        });
      } catch {
        ok = false;
      }
      if (!ok) continue;
    }

    if (trigger.enteredCel) {
      let afterMatches = false;
      let beforeMatches = false;
      try {
        afterMatches = evaluateCelBoolean(trigger.enteredCel, {
          r: afterView,
          self: afterView,
          rel: afterRelations ?? {},
          now: nowIso,
        });
        if (!afterMatches) continue;

        beforeMatches = beforeView
          ? evaluateCelBoolean(trigger.enteredCel, {
              r: beforeView,
              self: beforeView,
              rel: beforeRelations ?? afterRelations ?? {},
              now: nowIso,
            })
          : false;
      } catch {
        continue;
      }
      if (beforeMatches) continue;
    }

    await enqueueTriggerBufferEventInTx({
      tx,
      companyId,
      trigger,
      recordId,
      eventType,
      payload: { recordId, databaseId, eventType },
      now,
    });
  }
}

export async function bufferMatchingReviewEventTriggersInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
  recordId: string;
  requirementId: string;
  recordRequirementId: string;
  reviewEventType: ReviewEventType;
  afterView: CanonicalRecordView;
  recordSourceTrust?: SourceTrustMetadata | null;
  note?: string | null;
  now?: Date;
}): Promise<void> {
  const { tx, companyId, databaseId, recordId, requirementId, recordRequirementId, reviewEventType, afterView } = params;
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const triggers = await tx
    .select({ trigger: routineEventTriggers, assigneeAgentId: routines.assigneeAgentId, projectId: routines.projectId })
    .from(routineEventTriggers)
    .innerJoin(routines, eq(routines.id, routineEventTriggers.routineId))
    .where(and(
      eq(routineEventTriggers.companyId, companyId),
      eq(routineEventTriggers.watchDatabaseId, databaseId),
      eq(routineEventTriggers.kind, "review_event"),
      eq(routineEventTriggers.enabled, true),
      eq(routines.status, "active"),
    ));
  if (triggers.length === 0) return;
  const resolvedSourceTrust = params.recordSourceTrust !== undefined
    ? params.recordSourceTrust
    : await tx.select({ sourceTrust: records.sourceTrust }).from(records)
        .where(and(eq(records.companyId, companyId), eq(records.id, recordId))).limit(1)
        .then((rows) => rows[0]?.sourceTrust ?? null);
  const eligibleTriggers = await filterRecordEventTriggersForTrustInTx({
    tx, companyId, databaseId, triggers, recordSourceTrust: resolvedSourceTrust,
  });
  for (const { trigger } of eligibleTriggers) {
    if (trigger.watchRequirementId && trigger.watchRequirementId !== requirementId) continue;
    if (!(trigger.eventTypes ?? []).includes(reviewEventType)) continue;

    if (trigger.filterCel) {
      let ok = false;
      try {
        ok = evaluateCelBoolean(trigger.filterCel, {
          r: afterView,
          self: afterView,
          now: nowIso,
        });
      } catch (err) {
        logger.warn(
          { err, triggerId: trigger.id, recordId },
          "failed to evaluate review_event filterCel; skipping trigger",
        );
        ok = false;
      }
      if (!ok) continue;
    }

    await enqueueTriggerBufferEventInTx({
      tx,
      companyId,
      trigger,
      recordId,
      eventType: reviewEventType,
      payload: { recordId, databaseId, requirementId, recordRequirementId, reviewEventType },
      now,
    });
  }
}

export async function readIdleCoordinationSchedule(
  tx: Pick<Db, "select">,
  now: number,
  owner: () => DeadlineReconciliationSnapshot,
): Promise<IdleDeadlineSnapshot> {
  const before = owner();
  if (!before.reconciled || !Number.isFinite(now)) {
    return { blocked: true, state: before, deadlines: [] };
  }

  const reqRows = await tx
    .select({
      id: recordRequirements.id,
      companyId: recordRequirements.companyId,
      companyStatus: companies.status,
      revision: sql<string>`${recordRequirements}.xmin::text`,
      nextEvalAt: recordRequirements.nextEvalAt,
    })
    .from(recordRequirements)
    .innerJoin(companies, eq(companies.id, recordRequirements.companyId))
    .where(isNotNull(recordRequirements.nextEvalAt))
    .orderBy(asc(recordRequirements.id))
    .limit(idleDeadlineRowLimit + 1);

  const trigRows = await tx
    .select({
      id: routineEventTriggers.id,
      companyId: routineEventTriggers.companyId,
      companyStatus: companies.status,
      routineStatus: routines.status,
      revision: sql<string>`${routineEventTriggers}.xmin::text`,
      enabled: routineEventTriggers.enabled,
      nextFlushAt: routineEventTriggers.nextFlushAt,
      hasBufferedEvents: sql<boolean>`EXISTS (
        SELECT 1 FROM ${routineTriggerEventBuffer}
        WHERE ${routineTriggerEventBuffer.triggerId} = ${routineEventTriggers.id}
      )`,
    })
    .from(routineEventTriggers)
    .innerJoin(companies, eq(companies.id, routineEventTriggers.companyId))
    .innerJoin(routines, eq(routines.id, routineEventTriggers.routineId))
    .where(eq(routineEventTriggers.enabled, true))
    .orderBy(asc(routineEventTriggers.id))
    .limit(idleDeadlineRowLimit + 1);

  const rawState = { requirements: reqRows, triggers: trigRows };
  if (reqRows.length > idleDeadlineRowLimit || trigRows.length > idleDeadlineRowLimit) {
    return { blocked: true, state: { owner: before, ...rawState }, deadlines: [] };
  }

  const deadlines: number[] = [];
  for (const row of reqRows) {
    if (!["active", "paused", "archived"].includes(row.companyStatus)) {
      return { blocked: true, state: { owner: before, ...rawState }, deadlines: [] };
    }
    if (row.companyStatus !== "active") continue;
    const at = row.nextEvalAt?.getTime() ?? NaN;
    if (!isFutureIdleDeadline(at, now)) {
      return { blocked: true, state: { owner: before, ...rawState }, deadlines: [] };
    }
    deadlines.push(at);
  }

  for (const row of trigRows) {
    if (!["active", "paused", "archived"].includes(row.companyStatus)) {
      return { blocked: true, state: { owner: before, ...rawState }, deadlines: [] };
    }
    if (!["active", "paused", "archived"].includes(row.routineStatus)) {
      return { blocked: true, state: { owner: before, ...rawState }, deadlines: [] };
    }
    if (row.companyStatus !== "active" || row.routineStatus !== "active" || !row.enabled) {
      continue;
    }
    if (row.nextFlushAt === null) {
      if (row.hasBufferedEvents) {
        return { blocked: true, state: { owner: before, ...rawState }, deadlines: [] };
      }
      continue;
    }
    const at = row.nextFlushAt.getTime();
    if (!isFutureIdleDeadline(at, now)) {
      return { blocked: true, state: { owner: before, ...rawState }, deadlines: [] };
    }
    deadlines.push(at);
  }

  const after = owner();
  return {
    blocked: !after.reconciled || after.revision !== before.revision,
    state: { owner: before, ...rawState },
    deadlines,
  };
}

export class RoutineBatchRunFailedError extends Error {
  readonly isConfirmedRunFailure = true as const;
  constructor(message = "Routine event-trigger batch run failed") {
    super(message);
    this.name = "RoutineBatchRunFailedError";
  }
}

const MAX_BACKGROUND_RECONCILE_EVALS = 4_000;

export function coordinationDeadlinesService(
  db: Db,
  deps: {
    heartbeat?: IssueAssignmentWakeupDeps;
    maxBackgroundEvaluations?: number;
    maxDbRowsLoaded?: number;
    checkIssueReady: (issueId: string) => Promise<boolean>;
    dispatchRoutineBatch: (params: {
      routineId: string;
      companyId: string;
      triggerId: string;
      payload: Record<string, unknown>;
      idempotencyKey: string;
    }) => Promise<void>;
  },
) {
  const maxBackgroundEvals = Math.max(1, deps.maxBackgroundEvaluations ?? MAX_BACKGROUND_RECONCILE_EVALS);
  const makeSnapshotCache = () =>
    deps.maxDbRowsLoaded !== undefined ? createCollectionSnapshotCache(undefined, deps.maxDbRowsLoaded) : undefined;
  return {
    async nextDeadlineAt(): Promise<number | null> {
      const [nextReq, nextFlush] = await Promise.all([
        db
          .select({ at: recordRequirements.nextEvalAt })
          .from(recordRequirements)
          .innerJoin(companies, eq(companies.id, recordRequirements.companyId))
          .where(and(eq(companies.status, "active"), isNotNull(recordRequirements.nextEvalAt)))
          .orderBy(asc(recordRequirements.nextEvalAt))
          .limit(1)
          .then((rows) => rows[0]?.at?.getTime() ?? null),
        db
          .select({ at: routineEventTriggers.nextFlushAt })
          .from(routineEventTriggers)
          .innerJoin(companies, eq(companies.id, routineEventTriggers.companyId))
          .innerJoin(routines, eq(routines.id, routineEventTriggers.routineId))
          .where(
            and(
              eq(companies.status, "active"),
              eq(routineEventTriggers.enabled, true),
              eq(routines.status, "active"),
              isNotNull(routineEventTriggers.nextFlushAt),
            ),
          )
          .orderBy(asc(routineEventTriggers.nextFlushAt))
          .limit(1)
          .then((rows) => rows[0]?.at?.getTime() ?? null),
      ]);

      if (nextReq === null) return nextFlush;
      if (nextFlush === null) return nextReq;
      return Math.min(nextReq, nextFlush);
    },

    async tickDeadlines(
      now: Date,
      canContinue: () => boolean = () => true,
    ): Promise<{ evaluatedRequirements: number; flushedTriggers: number }> {
      let evaluatedRequirements = 0;
      let flushedTriggers = 0;

      // 1. Evaluate due temporal record_requirements
      const dueRequirements = await db
        .select({
          rr: recordRequirements,
          req: requirements,
        })
        .from(recordRequirements)
        .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
        .innerJoin(companies, eq(companies.id, recordRequirements.companyId))
        .where(
          and(
            eq(companies.status, "active"),
            isNotNull(recordRequirements.nextEvalAt),
            lte(recordRequirements.nextEvalAt, now),
          ),
        )
        .orderBy(asc(recordRequirements.nextEvalAt))
        .limit(100);

      const pendingIdsByCompany = new Map<string, string[]>();
      const temporalDue: typeof dueRequirements = [];
      for (const item of dueRequirements) {
        if (item.rr.cachedReason === PENDING_RECONCILE_REASON) {
          const list = pendingIdsByCompany.get(item.rr.companyId) ?? [];
          list.push(item.rr.id);
          pendingIdsByCompany.set(item.rr.companyId, list);
        } else {
          temporalDue.push(item);
        }
      }

      for (const [compId, pendingIds] of pendingIdsByCompany) {
        if (!canContinue()) break;
        const newlySatisfiedByCompany: string[] = [];
        await db.transaction(async (rawTx) => {
          const tx = rawTx as unknown as DbOrTx;
          const stillDue = await tx
            .select({ id: recordRequirements.id })
            .from(recordRequirements)
            .where(
              and(
                eq(recordRequirements.companyId, compId),
                inArray(recordRequirements.id, pendingIds),
                eq(recordRequirements.cachedReason, PENDING_RECONCILE_REASON),
                isNotNull(recordRequirements.nextEvalAt),
                lte(recordRequirements.nextEvalAt, now),
              ),
            );
          if (stillDue.length === 0) return;
          const seedPendingSet = new Set(stillDue.map((r) => r.id));
          let frontier = [...seedPendingSet];
          while (frontier.length > 0 && seedPendingSet.size < 1_000) {
            const upEdges = await tx
              .select({ upId: coordinationDependencyEdges.watchRecordRequirementId })
              .from(coordinationDependencyEdges)
              .innerJoin(recordRequirements, eq(recordRequirements.id, coordinationDependencyEdges.watchRecordRequirementId))
              .where(
                and(
                  eq(coordinationDependencyEdges.companyId, compId),
                  inArray(coordinationDependencyEdges.dependentRecordRequirementId, frontier),
                  eq(recordRequirements.cachedReason, PENDING_RECONCILE_REASON),
                  isNotNull(recordRequirements.nextEvalAt),
                ),
              );
            frontier = [];
            for (const e of upEdges) {
              if (e.upId && !seedPendingSet.has(e.upId)) {
                seedPendingSet.add(e.upId);
                frontier.push(e.upId);
              }
            }
          }
          evaluatedRequirements += stillDue.length;
          const depRes = await reconcileDependentsForEntityInTx({
            tx, companyId: compId, directDependentIds: [...seedPendingSet], now,
            maxSyncEvaluations: maxBackgroundEvals, onNonConvergentCycle: "mark_unmet",
            snapshotCache: makeSnapshotCache(),
          });
          newlySatisfiedByCompany.push(...depRes.newlySatisfiedRecordRequirementIds);
        });
        if (newlySatisfiedByCompany.length > 0) {
          await wakeTasksUnblockedByRequirements({
            db, companyId: compId, satisfiedRecordRequirementIds: newlySatisfiedByCompany,
            heartbeat: deps.heartbeat, checkIssueReady: deps.checkIssueReady,
          });
        }
      }

      for (const { rr, req } of temporalDue) {
        if (!canContinue()) break;
        const newlySatisfiedByCompany: string[] = [];
        await db.transaction(async (rawTx) => {
          const tx = rawTx as unknown as DbOrTx;
          const [freshRr] = await tx
            .select()
            .from(recordRequirements)
            .where(and(eq(recordRequirements.id, rr.id), isNotNull(recordRequirements.nextEvalAt), lte(recordRequirements.nextEvalAt, now)))
            .limit(1);
          if (!freshRr) return;
          const batchCtx = createEvaluationBatchContext(makeSnapshotCache());
          const { previousOutcome, evaluated, updatedRow } = await refreshRecordRequirementCacheInTx({
            tx, companyId: freshRr.companyId, recordRequirement: freshRr, requirement: req, now, batchCtx,
          });
          evaluatedRequirements += 1;
          const prevMs = (freshRr.resolvedAt ?? freshRr.lastReviewedAt)?.getTime() ?? null;
          const nextMs = (updatedRow.resolvedAt ?? updatedRow.lastReviewedAt)?.getTime() ?? null;
          if (!evaluated.deferred && (previousOutcome !== evaluated.outcome || prevMs !== nextMs)) {
            if (previousOutcome === "unmet" && evaluated.outcome !== "unmet") {
              newlySatisfiedByCompany.push(freshRr.id);
            }
            const depRes = await reconcileDependentsForEntityInTx({
              tx, companyId: freshRr.companyId, recordRequirementId: freshRr.id, now,
              maxSyncEvaluations: maxBackgroundEvals, onNonConvergentCycle: "mark_unmet",
              snapshotCache: makeSnapshotCache(),
            });
            newlySatisfiedByCompany.push(...depRes.newlySatisfiedRecordRequirementIds);
          }
        });

        if (newlySatisfiedByCompany.length > 0) {
          await wakeTasksUnblockedByRequirements({
            db, companyId: rr.companyId, satisfiedRecordRequirementIds: newlySatisfiedByCompany,
            heartbeat: deps.heartbeat, checkIssueReady: deps.checkIssueReady,
          });
        }
      }

      // 2. Flush due routine_event_triggers batches
      const dueTriggers = await db
        .select({
          trigger: routineEventTriggers,
          assigneeAgentId: routines.assigneeAgentId,
          projectId: routines.projectId,
        })
        .from(routineEventTriggers)
        .innerJoin(companies, eq(companies.id, routineEventTriggers.companyId))
        .innerJoin(routines, eq(routines.id, routineEventTriggers.routineId))
        .innerJoin(recordDatabases, eq(recordDatabases.id, routineEventTriggers.watchDatabaseId))
        .where(
          and(
            eq(companies.status, "active"),
            eq(routineEventTriggers.enabled, true),
            eq(routines.status, "active"),
            isNotNull(routineEventTriggers.nextFlushAt),
            lte(routineEventTriggers.nextFlushAt, now),
          ),
        )
        .orderBy(asc(routineEventTriggers.nextFlushAt))
        .limit(50);

      for (const { trigger } of dueTriggers) {
        if (!canContinue()) break;

        // 2a. Non-destructively read the batch under a FOR UPDATE lock on the trigger row.
        // Re-verify assignee DB read permission inside the locked transaction so permission
        // revocation never dispatches, and newly-regained access + newly-buffered events
        // are never silently discarded.
        const claimed = await db.transaction(async (rawTx) => {
          const tx = rawTx as unknown as DbOrTx;
          const [locked] = await tx
            .select({ id: routineEventTriggers.id })
            .from(routineEventTriggers)
            .where(eq(routineEventTriggers.id, trigger.id))
            .for("update")
            .limit(1);
          if (!locked) return null;

          const [freshRoutine] = await tx
            .select({
              assigneeAgentId: routines.assigneeAgentId,
              projectId: routines.projectId,
            })
            .from(routines)
            .where(
              and(eq(routines.companyId, trigger.companyId), eq(routines.id, trigger.routineId)),
            )
            .limit(1);
          const allowedAtFlush = freshRoutine
            ? await filterRecordEventTriggersForTrustInTx({
                tx,
                companyId: trigger.companyId,
                databaseId: trigger.watchDatabaseId,
                triggers: [freshRoutine],
              })
            : [];
          if (allowedAtFlush.length === 0) {
            await tx
              .delete(routineTriggerEventBuffer)
              .where(eq(routineTriggerEventBuffer.triggerId, trigger.id));
            await tx
              .update(routineEventTriggers)
              .set({ nextFlushAt: null, updatedAt: now })
              .where(eq(routineEventTriggers.id, trigger.id));
            return null;
          }

          const buffered = await tx
            .select()
            .from(routineTriggerEventBuffer)
            .where(eq(routineTriggerEventBuffer.triggerId, trigger.id))
            .orderBy(
              asc(routineTriggerEventBuffer.bufferedAt),
              asc(routineTriggerEventBuffer.id),
            )
            .limit(trigger.maxBatchSize);

          if (buffered.length === 0) {
            await tx
              .update(routineEventTriggers)
              .set({ nextFlushAt: null, updatedAt: now })
              .where(eq(routineEventTriggers.id, trigger.id));
            return null;
          }

          return buffered;
        });

        if (!claimed || claimed.length === 0) continue;

        const readBufferSeq = (p: Record<string, unknown> | null | undefined): number => {
          const raw = p?._seq;
          return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : 1;
        };
        const readBufferRetry = (p: Record<string, unknown> | null | undefined): number => {
          const raw = p?._retry;
          return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
        };
        const readBufferAttempt = (p: Record<string, unknown> | null | undefined): number => {
          const raw = p?._attempt;
          return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
        };

        // Deterministic idempotency key derived from every claimed row ID, _seq version, and confirmed failed-run _retry count
        const batchVersionDigest = createHash("sha256")
          .update(
            claimed
              .map((r) => `${r.id}:${readBufferSeq(r.payload)}:${readBufferRetry(r.payload)}`)
              .join(","),
          )
          .digest("hex")
          .slice(0, 32);
        const stableIdempotencyKey = `coord-trigger:${trigger.id}:${batchVersionDigest}`;

        const recordFailedAttemptWithBackoff = async (rotateIdempotencyKey: boolean) => {
          await db.transaction(async (rawTx) => {
            const tx = rawTx as unknown as DbOrTx;
            await tx
              .select({ id: routineEventTriggers.id })
              .from(routineEventTriggers)
              .where(eq(routineEventTriggers.id, trigger.id))
              .for("update")
              .limit(1);

            let maxAttempt = 1;
            for (const row of claimed) {
              const seq = readBufferSeq(row.payload);
              const nextAttempt = readBufferAttempt(row.payload) + 1;
              if (nextAttempt > maxAttempt) maxAttempt = nextAttempt;
              const nextRetry = rotateIdempotencyKey
                ? readBufferRetry(row.payload) + 1
                : readBufferRetry(row.payload);
              await tx
                .update(routineTriggerEventBuffer)
                .set({
                  payload: sql`${routineTriggerEventBuffer.payload} || jsonb_build_object('_attempt', ${nextAttempt}::int, '_retry', ${nextRetry}::int)`,
                })
                .where(
                  and(
                    eq(routineTriggerEventBuffer.id, row.id),
                    sql`COALESCE((${routineTriggerEventBuffer.payload}->>'_seq')::int, 1) = ${seq}`,
                  ),
                );
            }

            const retryBackoffMs = Math.min(300_000, 5_000 * 2 ** Math.min(maxAttempt - 1, 6));
            const retryFlushAt = new Date(now.getTime() + retryBackoffMs);
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, trigger.companyId);
            await tx
              .update(routineEventTriggers)
              .set({ nextFlushAt: retryFlushAt, updatedAt: now })
              .where(eq(routineEventTriggers.id, trigger.id));
          });
        };

        let dispatchSucceeded = false;
        try {
          await deps.dispatchRoutineBatch({
            routineId: trigger.routineId,
            companyId: trigger.companyId,
            triggerId: trigger.id,
            idempotencyKey: stableIdempotencyKey,
            payload: {
              coordinationTriggerId: trigger.id,
              kind: trigger.kind,
              databaseId: trigger.watchDatabaseId,
              eventCount: claimed.length,
              events: claimed.map((e) => ({
                recordId: e.recordId,
                eventType: e.eventType,
                bufferedAt: e.bufferedAt.toISOString(),
                ...(typeof e.payload.requirementId === "string" ? { requirementId: e.payload.requirementId } : {}),
                ...(typeof e.payload.recordRequirementId === "string" ? { recordRequirementId: e.payload.recordRequirementId } : {}),
                ...(typeof e.payload.reviewEventType === "string" ? { reviewEventType: e.payload.reviewEventType } : {}),
              })),
            },
          });
          dispatchSucceeded = true;
        } catch (err) {
          logger.warn(
            { err, routineId: trigger.routineId, triggerId: trigger.id },
            "failed to dispatch batched routine event trigger; retaining buffer for retry",
          );
          let confirmedFailedRun = err instanceof RoutineBatchRunFailedError;
          if (!confirmedFailedRun) {
            const [savedRun] = await db
              .select({ status: routineRuns.status })
              .from(routineRuns)
              .where(
                and(
                  eq(routineRuns.companyId, trigger.companyId),
                  eq(routineRuns.routineId, trigger.routineId),
                  eq(routineRuns.idempotencyKey, stableIdempotencyKey),
                ),
              )
              .orderBy(desc(routineRuns.createdAt))
              .limit(1);
            confirmedFailedRun = savedRun?.status === "failed";
          }
          await recordFailedAttemptWithBackoff(confirmedFailedRun);
        }

        if (!dispatchSucceeded) continue;

        // 2b. Acknowledge & delete ONLY the exact dispatched integer _seq versions under FOR UPDATE lock.
        // Kept outside the dispatch catch block so a transient ack error never increments _retry or alters stableIdempotencyKey.
        try {
          await db.transaction(async (rawTx) => {
            const tx = rawTx as unknown as DbOrTx;
            await tx
              .select({ id: routineEventTriggers.id })
              .from(routineEventTriggers)
              .where(eq(routineEventTriggers.id, trigger.id))
              .for("update")
              .limit(1);

            for (const row of claimed) {
              const seq = readBufferSeq(row.payload);
              await tx
                .delete(routineTriggerEventBuffer)
                .where(
                  and(
                    eq(routineTriggerEventBuffer.id, row.id),
                    sql`COALESCE((${routineTriggerEventBuffer.payload}->>'_seq')::int, 1) = ${seq}`,
                  ),
                );
            }

            const [nextRemaining] = await tx
              .select({ bufferedAt: routineTriggerEventBuffer.bufferedAt })
              .from(routineTriggerEventBuffer)
              .where(eq(routineTriggerEventBuffer.triggerId, trigger.id))
              .orderBy(asc(routineTriggerEventBuffer.bufferedAt))
              .limit(1);

            const nextFlushAt = nextRemaining
              ? new Date(
                  Math.max(
                    now.getTime() + 1_000,
                    nextRemaining.bufferedAt.getTime() + trigger.batchWindowSeconds * 1000,
                  ),
                )
              : null;

            if (nextFlushAt) {
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, trigger.companyId);
            }

            await tx
              .update(routineEventTriggers)
              .set({
                nextFlushAt,
                lastFiredAt: now,
                updatedAt: now,
              })
              .where(eq(routineEventTriggers.id, trigger.id));
          });

          flushedTriggers += 1;
        } catch (ackErr) {
          logger.warn(
            { err: ackErr, routineId: trigger.routineId, triggerId: trigger.id },
            "failed to acknowledge dispatched routine event trigger batch; keeping idempotency key unchanged for retry",
          );
          await recordFailedAttemptWithBackoff(false).catch(() => undefined);
        }
      }

      return { evaluatedRequirements, flushedTriggers };
    },
  };
}
