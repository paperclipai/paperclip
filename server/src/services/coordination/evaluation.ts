import { and, eq, inArray, isNull, or } from "drizzle-orm";
import {
  coordinationDependencyEdges,
  issueRequirementLinks,
  issues,
  recordRelations,
  recordRequirements,
  records,
  requirements,
  responsibilities,
  responsibilityPermissions,
  type Db,
  type RecordRequirementRow,
  type RequirementRow,
} from "@paperclipai/db";
import {
  evaluateCelBoolean,
  evaluateCoordinationPredicate,
  extractRequirementWatchDescriptors,
  type CanonicalIssueView,
  type CanonicalRecordView,
  type IssueStatus,
  type RecordReviewPhase,
  type RequirementOutcome,
  type ResponsibilityAccessMode,
} from "@paperclipai/shared";
import { HttpError } from "../../errors.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { type DbOrTx } from "../records/common.js";
import {
  CollectionBudgetDeferredError,
  CollectionFootprintExceededError,
  computeTopologicalSccs,
  createCollectionSnapshotCache,
  createSubjectDatabaseScopeGuard,
  isApprovedSnapshotStale,
  loadCanonicalRecordViewInTx,
  loadCanonicalRecordViewsBatchInTx,
  loadCollectionCanonicalViewsInTx,
  loadOneHopRelationsInTx,
  type CollectionSnapshotCache,
  type SingleEvalCollectionBudget,
} from "./canonical-record.js";
import { bufferMatchingReviewEventTriggersInTx } from "./event-triggers.js";
import { evaluateResponsibilityEffectivePermissions } from "./responsibility-access.js";

const MAX_SYNC_RECONCILE_EVALS = 2_000;
export const PENDING_RECONCILE_REASON = "Pending background requirement re-evaluation.";

export interface EvaluationBatchContext {
  snapshotCache: CollectionSnapshotCache;
  scopeGuardsByDbId: Map<string, ReturnType<typeof createSubjectDatabaseScopeGuard>>;
  recordCache: Map<string, ReturnType<typeof loadCanonicalRecordViewInTx>>;
  activeSccIds?: ReadonlySet<string>;
}

export function createEvaluationBatchContext(snapshotCache?: CollectionSnapshotCache): EvaluationBatchContext {
  return {
    snapshotCache: snapshotCache ?? createCollectionSnapshotCache(),
    scopeGuardsByDbId: new Map(),
    recordCache: new Map(),
  };
}

export interface RecordRequirementBlockerSummary {
  recordRequirementId: string;
  requirementId: string;
  requirementKey: string;
  title: string;
  strength: "required" | "expected" | "optional";
  outcome: RequirementOutcome;
  reviewPhase: RecordReviewPhase | null;
  reason: string;
}

export class RecordRequirementBlockedError extends HttpError {
  readonly code = "record_requirement_blocked" as const;
  readonly blockers: RecordRequirementBlockerSummary[];

  constructor(blockers: RecordRequirementBlockerSummary[]) {
    const names = blockers.map((b) => `${b.title} (${b.reason})`).join("; ");
    const message = `Record transition blocked by unmet requirement(s): ${names}`;
    super(409, message, { code: "record_requirement_blocked", blockers });
    this.name = "RecordRequirementBlockedError";
    this.blockers = blockers;
  }
}

export interface LiveEvaluatedRequirementState {
  outcome: RequirementOutcome;
  effectiveReviewPhase: RecordReviewPhase | null;
  isStaleReview: boolean;
  reason: string;
  progressLabel: string | null;
  nextEvalAt: Date | null;
  deferred?: boolean;
}

export async function syncRecordRequirementDependencyEdgesInTx(params: {
  tx: DbOrTx; companyId: string; recordRequirementId: string; subjectRecordId: string;
  requirement: Pick<RequirementRow, "predicate" | "reviewConfig" | "blocksWhenCel">;
}): Promise<void> {
  const { tx, companyId, recordRequirementId, subjectRecordId, requirement } = params;
  await tx
    .delete(coordinationDependencyEdges)
    .where(and(eq(coordinationDependencyEdges.companyId, companyId), eq(coordinationDependencyEdges.dependentRecordRequirementId, recordRequirementId)));
  const descriptors = extractRequirementWatchDescriptors({
    subjectRecordId, predicate: requirement.predicate ?? null,
    reviewConfig: requirement.reviewConfig ?? null, blocksWhenCel: requirement.blocksWhenCel ?? null,
  });
  if (descriptors.length === 0) return;
  await tx.insert(coordinationDependencyEdges).values(
    descriptors.map((desc) => ({
      companyId, dependentRecordRequirementId: recordRequirementId, watchKind: desc.watchKind,
      watchRecordId: desc.recordId ?? null, watchRelationColumnKey: desc.relationColumnKey ?? null,
      watchDatabaseId: desc.databaseId ?? null, watchIssueId: desc.issueId ?? null,
      watchRecordRequirementId: desc.recordRequirementId ?? null,
    })),
  );
}

export async function evaluateRecordRequirementLiveInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordRequirement: RecordRequirementRow;
  requirement: RequirementRow;
  subjectView?: CanonicalRecordView;
  now?: Date;
  batchCtx?: EvaluationBatchContext;
}): Promise<LiveEvaluatedRequirementState> {
  const { tx, companyId, recordRequirement, requirement } = params;
  const now = params.now ?? new Date();

  if (requirement.archivedAt !== null) {
    return {
      outcome: "not_applicable", effectiveReviewPhase: recordRequirement.reviewPhase ?? null,
      isStaleReview: false, reason: "Requirement archived.", progressLabel: null, nextEvalAt: null,
    };
  }
  if (recordRequirement.overrideOutcome === "waived") {
    return {
      outcome: "waived", effectiveReviewPhase: recordRequirement.reviewPhase ?? null, isStaleReview: false,
      reason: recordRequirement.resolutionReason ? `Waived: ${recordRequirement.resolutionReason}` : "Waived by reviewer.",
      progressLabel: null, nextEvalAt: null,
    };
  }
  if (recordRequirement.overrideOutcome === "not_applicable") {
    return {
      outcome: "not_applicable", effectiveReviewPhase: recordRequirement.reviewPhase ?? null, isStaleReview: false,
      reason: recordRequirement.resolutionReason ? `Not applicable: ${recordRequirement.resolutionReason}` : "Marked not applicable.",
      progressLabel: null, nextEvalAt: null,
    };
  }

  let subjectView = params.subjectView;
  if (!subjectView) {
    const loaded = await loadCanonicalRecordViewInTx(tx, companyId, recordRequirement.recordId, { includeArchived: true });
    if (!loaded) {
      return {
        outcome: "unmet", effectiveReviewPhase: recordRequirement.reviewPhase ?? null,
        isStaleReview: false, reason: "Record not found.", progressLabel: null, nextEvalAt: null,
      };
    }
    subjectView = loaded.view;
  }

  let isStaleReview = false;
  let effectiveReviewPhase: RecordReviewPhase | null = recordRequirement.reviewPhase ?? null;

  if (requirement.kind === "quality") {
    const storedPhase = recordRequirement.reviewPhase ?? "not_requested";
    if (storedPhase === "approved") {
      isStaleReview = isApprovedSnapshotStale({
        view: subjectView, snapshot: recordRequirement.approvedSnapshot ?? null, reviewConfig: requirement.reviewConfig ?? null,
      });
      effectiveReviewPhase = isStaleReview ? "stale" : "approved";
    } else {
      effectiveReviewPhase = storedPhase;
    }

    if (effectiveReviewPhase !== "approved") {
      const reviewReason =
        effectiveReviewPhase === "stale" ? "Record changed after sign-off — re-approval required."
        : effectiveReviewPhase === "pending_review" ? "Waiting on reviewer sign-off."
        : effectiveReviewPhase === "changes_requested"
          ? (recordRequirement.lastReviewNote ? `Changes requested: ${recordRequirement.lastReviewNote}` : "Reviewer requested changes.")
          : "Review has not been requested yet.";
      return {
        outcome: "unmet", effectiveReviewPhase, isStaleReview, reason: reviewReason, progressLabel: null, nextEvalAt: null,
      };
    }
    if (!requirement.predicate) {
      return {
        outcome: "met", effectiveReviewPhase: "approved", isStaleReview: false,
        reason: "Approved on current snapshot.", progressLabel: null, nextEvalAt: null,
      };
    }
  }

  if (!requirement.predicate) {
    return { outcome: "met", effectiveReviewPhase, isStaleReview, reason: "Satisfied.", progressLabel: null, nextEvalAt: null };
  }

  let scopeGuard = params.batchCtx?.scopeGuardsByDbId.get(subjectView!.databaseId);
  if (!scopeGuard) {
    scopeGuard = createSubjectDatabaseScopeGuard({ tx, companyId, subjectDatabaseId: subjectView!.databaseId });
    params.batchCtx?.scopeGuardsByDbId.set(subjectView!.databaseId, scopeGuard);
  }
  const canSubjectReadDatabase = scopeGuard.canReadDatabase;
  const evalCollectionCache = params.batchCtx?.snapshotCache ?? createCollectionSnapshotCache();
  const evalBudget: SingleEvalCollectionBudget = {
    loadedDbRowsByDbId: new Map(),
    maxDbRowsLoaded: evalCollectionCache.maxSingleReqDbRowsLoaded,
    evaluatedRows: 0,
    maxCollectionRowsEvaluated: evalCollectionCache.maxSingleReqCollectionRowsEvaluated,
  };

  let predResult: Awaited<ReturnType<typeof evaluateCoordinationPredicate>>;
  try {
    predResult = await evaluateCoordinationPredicate(requirement.predicate, {
      now,
      subjectRecord: subjectView,
      scopeFinalized: recordRequirement.scopeFinalized,
      resolveRecord: async (recordId, referencedRelationKeys = []) => {
        let cachedLoad = params.batchCtx?.recordCache.get(recordId);
        if (!cachedLoad) {
          cachedLoad = loadCanonicalRecordViewInTx(tx, companyId, recordId);
          params.batchCtx?.recordCache.set(recordId, cachedLoad);
        }
        const loaded = await cachedLoad;
        if (!loaded) return { record: null, relations: {} };
        if (!(await canSubjectReadDatabase(loaded.row.databaseId))) {
          throw new Error("Referenced record is outside this database's read scope.");
        }
        const relKeySet = new Set(referencedRelationKeys);
        const columnsToLoad = [];
        for (const col of loaded.activeColumns) {
          if (col.kind !== "relation" || !relKeySet.has(col.key)) continue;
          if (col.relationTargetDatabaseId && !(await canSubjectReadDatabase(col.relationTargetDatabaseId))) {
            throw new Error("Referenced relation is outside this database's read scope.");
          }
          columnsToLoad.push(col);
        }
        return { record: loaded.view, relations: await loadOneHopRelationsInTx(tx, companyId, loaded.row.id, columnsToLoad) };
      },
      resolveCollection: async (source) => {
        if (source.kind === "database") {
          if (!(await canSubjectReadDatabase(source.databaseId))) {
            throw new Error("Referenced collection is outside this database's read scope.");
          }
        } else {
          const fromId = source.fromRecordId === "self" ? subjectView!.id : source.fromRecordId;
          const loadedFrom = await loadCanonicalRecordViewInTx(tx, companyId, fromId);
          if (loadedFrom) {
            if (!(await canSubjectReadDatabase(loadedFrom.row.databaseId))) {
              throw new Error("Referenced collection is outside this database's read scope.");
            }
            const relCol = loadedFrom.activeColumns.find((c) => c.kind === "relation" && c.key === source.columnKey);
            if (relCol?.relationTargetDatabaseId && !(await canSubjectReadDatabase(relCol.relationTargetDatabaseId))) {
              throw new Error("Referenced collection is outside this database's read scope.");
            }
          }
        }
        const views = await loadCollectionCanonicalViewsInTx(
          tx, companyId, subjectView!.id, source, evalCollectionCache, evalBudget,
        );
        for (const v of views) {
          if (!(await canSubjectReadDatabase(v.databaseId))) {
            throw new Error("Referenced collection is outside this database's read scope.");
          }
        }
        return views;
      },
      resolveIssue: async (issueId): Promise<CanonicalIssueView | null> => {
        const [iss] = await tx
          .select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
          .limit(1);
        if (!iss) return null;
        await scopeGuard.assertIssueReadableFromSubjectScope(issueId);
        return { id: iss.id, identifier: iss.identifier ?? null, title: iss.title, status: iss.status as IssueStatus, assigneeAgentId: iss.assigneeAgentId ?? null };
      },
      resolveRecordRequirement: async (targetRrId) => {
        const [found] = await tx
          .select({
            rr: recordRequirements, reqTitle: requirements.title, reqArchivedAt: requirements.archivedAt,
            recordDatabaseId: records.databaseId, ownerDatabaseId: requirements.ownerDatabaseId,
            ownerResponsibilityId: requirements.ownerResponsibilityId, localRecordId: requirements.localRecordId,
          })
          .from(recordRequirements)
          .innerJoin(records, eq(records.id, recordRequirements.recordId))
          .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
          .where(and(eq(recordRequirements.companyId, companyId), eq(recordRequirements.id, targetRrId)))
          .limit(1);
        if (!found) return null;
        if (
          !(await canSubjectReadDatabase(found.recordDatabaseId)) ||
          (found.ownerDatabaseId && !(await canSubjectReadDatabase(found.ownerDatabaseId)))
        ) {
          throw new Error("Referenced requirement is outside this database's read scope.");
        }
        if (found.localRecordId) {
          const [localRec] = await tx
            .select({ databaseId: records.databaseId })
            .from(records)
            .where(and(eq(records.companyId, companyId), eq(records.id, found.localRecordId)))
            .limit(1);
          if (!localRec || !(await canSubjectReadDatabase(localRec.databaseId))) {
            throw new Error("Referenced requirement is outside this database's read scope.");
          }
        }
        if (found.ownerResponsibilityId) {
          const [[respRow], respPerms] = await Promise.all([
            tx.select({ ownerUserId: responsibilities.ownerUserId, accessMode: responsibilities.accessMode }).from(responsibilities).where(and(eq(responsibilities.companyId, companyId), eq(responsibilities.id, found.ownerResponsibilityId))).limit(1),
            tx.select().from(responsibilityPermissions).where(and(eq(responsibilityPermissions.companyId, companyId), eq(responsibilityPermissions.responsibilityId, found.ownerResponsibilityId))),
          ]);
          const accessMode = (respRow?.accessMode ?? "company_open") as ResponsibilityAccessMode;
          const allowed = respRow
            ? await scopeGuard.canReadTargetAudience({
                cacheKey: `resp:${found.ownerResponsibilityId}`,
                isOpenWithoutDenials: accessMode === "company_open" && respPerms.every((p) => p.canRead),
                canReadTarget: (actor) =>
                  evaluateResponsibilityEffectivePermissions({
                    actor, responsibility: { ownerUserId: respRow.ownerUserId, accessMode }, permissionRows: respPerms,
                  }).read,
                targetConcreteUserIds: [respRow.ownerUserId, ...respPerms.filter((p) => p.principalType === "user" && p.principalId).map((p) => p.principalId)],
                targetConcreteAgentIds: respPerms.filter((p) => p.principalType === "agent" && p.principalId).map((p) => p.principalId),
                targetRoleTokens: respPerms.filter((p) => p.principalType === "member_role" && p.principalId).map((p) => p.principalId),
              })
            : false;
          if (!allowed) throw new Error("Referenced requirement is outside this database's read scope.");
        }
        if (
          found.rr.cachedReason === PENDING_RECONCILE_REASON &&
          found.rr.nextEvalAt !== null &&
          !params.batchCtx?.activeSccIds?.has(targetRrId)
        ) {
          throw new CollectionBudgetDeferredError();
        }
        if (found.reqArchivedAt !== null) {
          return { outcome: "not_applicable", resolvedAt: found.reqArchivedAt, title: found.reqTitle };
        }
        return {
          outcome: found.rr.cachedOutcome,
          resolvedAt: found.rr.resolvedAt ?? found.rr.lastReviewedAt ?? null,
          title: found.reqTitle,
        };
      },
    });
  } catch (err) {
    if (err instanceof CollectionBudgetDeferredError) {
      return {
        outcome: "unmet", effectiveReviewPhase, isStaleReview, reason: PENDING_RECONCILE_REASON,
        progressLabel: null, nextEvalAt: new Date(now.getTime() + 1_000), deferred: true,
      };
    }
    return {
      outcome: "unmet", effectiveReviewPhase, isStaleReview,
      reason: err instanceof Error ? err.message : "Predicate evaluation failed.", progressLabel: null, nextEvalAt: null,
    };
  }
  return {
    outcome: predResult.satisfied ? "met" : "unmet", effectiveReviewPhase, isStaleReview,
    reason: predResult.reason, progressLabel: predResult.progressLabel, nextEvalAt: predResult.nextEvalAt,
  };
}

export async function refreshRecordRequirementCacheInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordRequirement: RecordRequirementRow;
  requirement: RequirementRow;
  subjectView?: CanonicalRecordView;
  now?: Date;
  batchCtx?: EvaluationBatchContext;
}): Promise<{
  previousOutcome: RequirementOutcome;
  evaluated: LiveEvaluatedRequirementState;
  updatedRow: RecordRequirementRow;
}> {
  const { tx, companyId, recordRequirement, requirement } = params;
  const now = params.now ?? new Date();
  const previousOutcome = recordRequirement.cachedOutcome;
  const wasStale = Boolean(recordRequirement.cachedIsStaleReview);

  const evaluated = await evaluateRecordRequirementLiveInTx({
    tx,
    companyId,
    recordRequirement,
    requirement,
    subjectView: params.subjectView,
    now,
    batchCtx: params.batchCtx,
  });
  if (evaluated.nextEvalAt !== null) {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, companyId);
  }

  const isResolved = ["met", "waived", "not_applicable"].includes(evaluated.outcome);
  const nextResolvedAt = isResolved
    ? (recordRequirement.resolvedAt ?? now)
    : recordRequirement.overrideOutcome ? recordRequirement.resolvedAt : null;

  const [updatedRow] = await tx
    .update(recordRequirements)
    .set({
      cachedOutcome: evaluated.outcome,
      cachedReason: evaluated.reason,
      cachedProgressLabel: evaluated.progressLabel,
      cachedIsStaleReview: evaluated.isStaleReview,
      nextEvalAt: evaluated.nextEvalAt,
      lastEvaluatedAt: now,
      resolvedAt: nextResolvedAt,
      updatedAt: now,
    })
    .where(and(eq(recordRequirements.companyId, companyId), eq(recordRequirements.id, recordRequirement.id)))
    .returning();

  if (!wasStale && evaluated.isStaleReview) {
    const loaded = params.subjectView
      ? await tx
          .select({ databaseId: records.databaseId, sourceTrust: records.sourceTrust })
          .from(records)
          .where(and(eq(records.companyId, companyId), eq(records.id, recordRequirement.recordId)))
          .limit(1)
          .then((rows) =>
            rows[0]
              ? { databaseId: rows[0].databaseId, sourceTrust: rows[0].sourceTrust, view: params.subjectView! }
              : null,
          )
      : await loadCanonicalRecordViewInTx(tx, companyId, recordRequirement.recordId).then((res) =>
          res ? { databaseId: res.row.databaseId, sourceTrust: res.row.sourceTrust, view: res.view } : null,
        );
    if (loaded) {
      await bufferMatchingReviewEventTriggersInTx({
        tx,
        companyId,
        databaseId: loaded.databaseId,
        recordId: recordRequirement.recordId,
        requirementId: requirement.id,
        recordRequirementId: recordRequirement.id,
        reviewEventType: "stale",
        afterView: loaded.view,
        recordSourceTrust: loaded.sourceTrust,
        note: null,
        now,
      });
    }
  }

  return { previousOutcome, evaluated, updatedRow: updatedRow ?? recordRequirement };
}

export async function assertRecordMutationAllowedByRequirementsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordId: string;
  beforeView: CanonicalRecordView | null;
  beforeRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
  afterRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
  afterView: CanonicalRecordView;
  activeColumns: Parameters<typeof loadOneHopRelationsInTx>[3];
  now?: Date;
}): Promise<{ newlySatisfiedRecordRequirementIds: string[]; changedRecordRequirementIds: string[] }> {
  const { tx, companyId, recordId, beforeView, afterView, activeColumns } = params;
  const now = params.now ?? new Date();
  const attached = await tx
    .select({ rr: recordRequirements, req: requirements })
    .from(recordRequirements)
    .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
    .where(and(eq(recordRequirements.companyId, companyId),
        eq(recordRequirements.recordId, recordId),
      ),
    );

  if (attached.length === 0) {
    return { newlySatisfiedRecordRequirementIds: [], changedRecordRequirementIds: [] };
  }

  const afterRelations =
    params.afterRelations ?? (await loadOneHopRelationsInTx(tx, companyId, recordId, activeColumns));
  const nowIso = now.toISOString();
  const blockers: RecordRequirementBlockerSummary[] = [];
  const newlySatisfiedRecordRequirementIds: string[] = [];
  const changedRecordRequirementIds: string[] = [];
  const batchCtx = createEvaluationBatchContext();

  for (const { rr, req } of attached) {
    if (req.archivedAt !== null) continue;

    // Database-wide collection predicates without a self-blocking gate are already
    // reconciled once via coordination_dependency_edges in reconcileDependentsForEntityInTx;
    // skip scanning the entire database twice on a single-record patch.
    const isDatabaseWideCollection =
      beforeView !== null &&
      !req.blocksWhenCel &&
      req.predicate?.kind === "collection" &&
      req.predicate.source.kind === "database";
    if (isDatabaseWideCollection) continue;

    const { previousOutcome, evaluated } = await refreshRecordRequirementCacheInTx({
      tx, companyId, recordRequirement: rr, requirement: req, subjectView: afterView, now, batchCtx,
    });
    if (previousOutcome !== evaluated.outcome) {
      changedRecordRequirementIds.push(rr.id);
      if (previousOutcome === "unmet" && evaluated.outcome !== "unmet") {
        newlySatisfiedRecordRequirementIds.push(rr.id);
      }
    }

    if (!req.blocksWhenCel || req.strength === "optional") continue;

    let blocksAfter = false;
    try {
      blocksAfter = evaluateCelBoolean(req.blocksWhenCel, { r: afterView, self: afterView, rel: afterRelations, now: nowIso });
    } catch {
      blocksAfter = true;
    }
    if (!blocksAfter) continue;

    let blocksBefore = false;
    if (beforeView) {
      try {
        blocksBefore = evaluateCelBoolean(req.blocksWhenCel, {
          r: beforeView, self: beforeView, rel: params.beforeRelations ?? afterRelations, now: nowIso,
        });
      } catch {
        blocksBefore = false;
      }
    }

    if (!blocksBefore && evaluated.outcome === "unmet") {
      blockers.push({
        recordRequirementId: rr.id, requirementId: req.id, requirementKey: req.key, title: req.title,
        strength: req.strength, outcome: evaluated.outcome, reviewPhase: evaluated.effectiveReviewPhase, reason: evaluated.reason,
      });
    }
  }

  if (blockers.length > 0) {
    throw new RecordRequirementBlockedError(blockers);
  }

  return { newlySatisfiedRecordRequirementIds, changedRecordRequirementIds };
}

export async function reconcileDependentsForEntityInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordId?: string;
  recordIds?: readonly string[];
  databaseId?: string;
  issueId?: string;
  recordRequirementId?: string;
  recordRequirementIds?: readonly string[];
  directDependentIds?: readonly string[];
  now?: Date;
  maxSyncEvaluations?: number;
  onNonConvergentCycle?: "throw" | "mark_unmet";
  snapshotCache?: CollectionSnapshotCache;
}): Promise<{ newlySatisfiedRecordRequirementIds: string[] }> {
  const { tx, companyId } = params;
  const now = params.now ?? new Date();
  const maxSyncEvals = Math.max(1, params.maxSyncEvaluations ?? MAX_SYNC_RECONCILE_EVALS);

  const targetRecordIds = new Set<string>();
  if (params.recordId) targetRecordIds.add(params.recordId);
  for (const id of params.recordIds ?? []) targetRecordIds.add(id);

  const targetRrIds = new Set<string>();
  if (params.recordRequirementId) targetRrIds.add(params.recordRequirementId);
  for (const id of params.recordRequirementIds ?? []) targetRrIds.add(id);

  // If a recordRequirement changed (e.g. review approved on a child asset), also treat its owning record as changed for relation fan-in watchers
  if (targetRrIds.size > 0) {
    const rrRecs = await tx
      .select({ recordId: recordRequirements.recordId })
      .from(recordRequirements)
      .where(and(eq(recordRequirements.companyId, companyId), inArray(recordRequirements.id, [...targetRrIds])));
    for (const r of rrRecs) targetRecordIds.add(r.recordId);
  }

  const seedClauses = [];
  if (targetRecordIds.size > 0) {
    const recIdList = [...targetRecordIds];
    seedClauses.push(inArray(coordinationDependencyEdges.watchRecordId, recIdList));

    // Also find 1-hop relation neighbors (both forward and reverse) whose relation collection predicates watch these records!
    const relLinks = await tx
      .select({ fromRecordId: recordRelations.fromRecordId, toRecordId: recordRelations.toRecordId })
      .from(recordRelations)
      .where(and(
        eq(recordRelations.companyId, companyId),
        or(inArray(recordRelations.fromRecordId, recIdList), inArray(recordRelations.toRecordId, recIdList)),
      ));
    const neighborIds = new Set<string>();
    for (const link of relLinks) {
      neighborIds.add(link.fromRecordId);
      neighborIds.add(link.toRecordId);
    }
    if (neighborIds.size > 0) {
      seedClauses.push(and(eq(coordinationDependencyEdges.watchKind, "relation"), inArray(coordinationDependencyEdges.watchRecordId, [...neighborIds]))!);
    }
  }
  if (params.databaseId) {
    seedClauses.push(eq(coordinationDependencyEdges.watchDatabaseId, params.databaseId));
  }
  if (params.issueId) {
    seedClauses.push(eq(coordinationDependencyEdges.watchIssueId, params.issueId));
  }
  if (targetRrIds.size > 0) {
    seedClauses.push(
      inArray(coordinationDependencyEdges.watchRecordRequirementId, [...targetRrIds]),
    );
  }

  const seedSet = new Set<string>(params.directDependentIds ?? []);
  if (seedClauses.length > 0) {
    const frontierEdges = await tx
      .select({ dependentId: coordinationDependencyEdges.dependentRecordRequirementId })
      .from(coordinationDependencyEdges)
      .where(and(eq(coordinationDependencyEdges.companyId, companyId), or(...seedClauses)));
    for (const edge of frontierEdges) seedSet.add(edge.dependentId);
  }
  if (seedSet.size === 0) {
    return { newlySatisfiedRecordRequirementIds: [] };
  }

  // Discover the full reachable record_requirement dependency subgraph once (O(V + E))
  const reachableSet = new Set<string>(seedSet);
  const downstreamById = new Map<string, Set<string>>();
  const upstreamById = new Map<string, Set<string>>();
  let bfsFrontier = [...seedSet];
  while (bfsFrontier.length > 0) {
    const nextFrontier: string[] = [];
    for (let i = 0; i < bfsFrontier.length; i += 500) {
      const chunk = bfsFrontier.slice(i, i + 500);
      const edges = await tx
        .select({
          upstreamId: coordinationDependencyEdges.watchRecordRequirementId,
          dependentId: coordinationDependencyEdges.dependentRecordRequirementId,
        })
        .from(coordinationDependencyEdges)
        .where(and(eq(coordinationDependencyEdges.companyId, companyId), inArray(coordinationDependencyEdges.watchRecordRequirementId, chunk)));
      for (const e of edges) {
        if (!e.upstreamId) continue;
        let downs = downstreamById.get(e.upstreamId);
        if (!downs) { downs = new Set<string>(); downstreamById.set(e.upstreamId, downs); }
        downs.add(e.dependentId);
        let ups = upstreamById.get(e.dependentId);
        if (!ups) { ups = new Set<string>(); upstreamById.set(e.dependentId, ups); }
        ups.add(e.upstreamId);
        if (!reachableSet.has(e.dependentId)) {
          reachableSet.add(e.dependentId);
          nextFrontier.push(e.dependentId);
        }
      }
    }
    bfsFrontier = nextFrontier;
  }

  // Load all active (non-archived) reachable record_requirements
  const reachableList = [...reachableSet];
  const pairById = new Map<string, { rr: RecordRequirementRow; req: RequirementRow }>();
  for (let i = 0; i < reachableList.length; i += 500) {
    const chunk = reachableList.slice(i, i + 500);
    const rows = await tx
      .select({ rr: recordRequirements, req: requirements })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .where(and(eq(recordRequirements.companyId, companyId), inArray(recordRequirements.id, chunk), isNull(requirements.archivedAt)));
    for (const row of rows) pairById.set(row.rr.id, row);
  }
  if (pairById.size === 0) {
    return { newlySatisfiedRecordRequirementIds: [] };
  }

  const sccsTopo = computeTopologicalSccs(new Set(pairById.keys()), downstreamById);
  const initialOutcomeById = new Map<string, RequirementOutcome>();
  const finalOutcomeById = new Map<string, RequirementOutcome>();
  const changedSet = new Set<string>();
  const deferredSet = new Set<string>();
  const batchCtx = createEvaluationBatchContext(params.snapshotCache);
  const subjectRecordIds = [...new Set([...pairById.values()].map((p) => p.rr.recordId))];
  const preloadedSubjectViews = new Map<string, CanonicalRecordView>();
  for (let i = 0; i < subjectRecordIds.length; i += 500) {
    const loaded = await loadCanonicalRecordViewsBatchInTx(tx, companyId, subjectRecordIds.slice(i, i + 500), {
      includeArchived: true,
    });
    for (const [recId, item] of loaded) preloadedSubjectViews.set(recId, item.view);
  }
  let syncEvaluations = 0;

  for (const scc of sccsTopo) {
    const hasDeferredUpstream = scc.some((id) =>
      [...(upstreamById.get(id) ?? [])].some((upId) => deferredSet.has(upId)),
    );
    const needsEval =
      hasDeferredUpstream ||
      scc.some(
        (id) =>
          seedSet.has(id) ||
          pairById.get(id)?.rr.cachedReason === PENDING_RECONCILE_REASON ||
          [...(upstreamById.get(id) ?? [])].some((upId) => changedSet.has(upId)),
      );
    if (!needsEval) continue;
    if (hasDeferredUpstream) {
      for (const id of scc) deferredSet.add(id);
      continue;
    }

    const evalsBeforeScc = syncEvaluations;
    const canMarkOversizedUnmet = evalsBeforeScc === 0 && params.onNonConvergentCycle === "mark_unmet";
    if ((syncEvaluations >= maxSyncEvals || syncEvaluations + scc.length > maxSyncEvals) && !canMarkOversizedUnmet) {
      for (const id of scc) deferredSet.add(id);
      continue;
    }

    const isCyclicScc = scc.length > 1 || Boolean(scc[0] && downstreamById.get(scc[0])?.has(scc[0]));

    if (!isCyclicScc) {
      const id = scc[0]!;
      const pair = pairById.get(id)!;
      initialOutcomeById.set(id, pair.rr.cachedOutcome);
      syncEvaluations += 1;
      const { previousOutcome, evaluated, updatedRow } = await refreshRecordRequirementCacheInTx({
        tx, companyId, recordRequirement: pair.rr, requirement: pair.req,
        subjectView: preloadedSubjectViews.get(pair.rr.recordId), now, batchCtx,
      });
      pairById.set(id, { rr: updatedRow, req: pair.req });
      if (evaluated.deferred) {
        deferredSet.add(id);
        continue;
      }
      finalOutcomeById.set(id, evaluated.outcome);
      const prevMs = (pair.rr.resolvedAt ?? pair.rr.lastReviewedAt)?.getTime() ?? null;
      const nextMs = (updatedRow.resolvedAt ?? updatedRow.lastReviewedAt)?.getTime() ?? null;
      if (previousOutcome !== evaluated.outcome || prevMs !== nextMs) changedSet.add(id);
      continue;
    }

    const maxPasses = Math.max(8, scc.length + 2);
    const snapshotSccState = () =>
      scc.map((id) => {
        const r = pairById.get(id)!.rr;
        return `${r.cachedOutcome}:${(r.resolvedAt ?? r.lastReviewedAt)?.getTime() ?? ""}`;
      }).join("|");
    const seenSccStates = new Set<string>([snapshotSccState()]);
    const observedFutureEvalAtById = new Map<string, Date>();
    batchCtx.activeSccIds = new Set(scc);
    let settled = false;
    let cycleFailureReason = "Requirement dependency cycle failed to converge.";
    try {
      for (let pass = 0; pass < maxPasses; pass += 1) {
        if (syncEvaluations + scc.length > maxSyncEvals) {
          if (!canMarkOversizedUnmet) {
            for (const id of scc) deferredSet.add(id);
            settled = true;
          } else {
            cycleFailureReason = "Requirement dependency cycle exceeded evaluation budget.";
          }
          break;
        }
        let anyPassChange = false;
        let deferredInPass = false;
        for (const id of [...scc].reverse()) {
          const pair = pairById.get(id)!;
          if (!initialOutcomeById.has(id)) initialOutcomeById.set(id, pair.rr.cachedOutcome);
          syncEvaluations += 1;
          const { previousOutcome, evaluated, updatedRow } = await refreshRecordRequirementCacheInTx({
            tx, companyId, recordRequirement: pair.rr, requirement: pair.req,
            subjectView: preloadedSubjectViews.get(pair.rr.recordId), now, batchCtx,
          });
          pairById.set(id, { rr: updatedRow, req: pair.req });
          if (evaluated.deferred) {
            deferredInPass = true;
            break;
          }
          if (evaluated.nextEvalAt && evaluated.nextEvalAt.getTime() > now.getTime()) {
            const prev = observedFutureEvalAtById.get(id);
            if (!prev || evaluated.nextEvalAt.getTime() < prev.getTime()) observedFutureEvalAtById.set(id, evaluated.nextEvalAt);
          }
          finalOutcomeById.set(id, evaluated.outcome);
          const prevMs = (pair.rr.resolvedAt ?? pair.rr.lastReviewedAt)?.getTime() ?? null;
          const nextMs = (updatedRow.resolvedAt ?? updatedRow.lastReviewedAt)?.getTime() ?? null;
          if (previousOutcome !== evaluated.outcome || prevMs !== nextMs) {
            anyPassChange = true;
            changedSet.add(id);
          }
        }
        if (deferredInPass) {
          for (const id of scc) deferredSet.add(id);
          settled = true;
          break;
        }
        if (!anyPassChange) {
          settled = true;
          break;
        }
        const nextState = snapshotSccState();
        if (seenSccStates.has(nextState)) break;
        seenSccStates.add(nextState);
      }
    } finally {
      batchCtx.activeSccIds = undefined;
    }
    if (!settled) {
      if (params.onNonConvergentCycle === "mark_unmet") {
        let anyKeptDeadline = false;
        const noDeadlineIds: string[] = [];
        const withDeadlineIds: string[] = [];
        for (const id of scc) {
          const pair = pairById.get(id)!;
          if (!initialOutcomeById.has(id)) initialOutcomeById.set(id, pair.rr.cachedOutcome);
          if (pair.rr.overrideOutcome) continue;
          finalOutcomeById.set(id, "unmet");
          const prevMs = (pair.rr.resolvedAt ?? pair.rr.lastReviewedAt)?.getTime() ?? null;
          if (initialOutcomeById.get(id) !== "unmet" || pair.rr.cachedOutcome !== "unmet" || prevMs !== null) {
            changedSet.add(id);
          }
          if (observedFutureEvalAtById.has(id)) withDeadlineIds.push(id);
          else noDeadlineIds.push(id);
        }
        for (let i = 0; i < noDeadlineIds.length; i += 500) {
          const updatedRows = await tx
            .update(recordRequirements)
            .set({ cachedOutcome: "unmet", cachedReason: cycleFailureReason, cachedProgressLabel: null, resolvedAt: null, nextEvalAt: null, updatedAt: now })
            .where(and(eq(recordRequirements.companyId, companyId), inArray(recordRequirements.id, noDeadlineIds.slice(i, i + 500)), isNull(recordRequirements.overrideOutcome)))
            .returning();
          for (const row of updatedRows) pairById.set(row.id, { rr: row, req: pairById.get(row.id)!.req });
        }
        for (const id of withDeadlineIds) {
          const keptNextEvalAt = observedFutureEvalAtById.get(id)!;
          anyKeptDeadline = true;
          const [updatedFallback] = await tx
            .update(recordRequirements)
            .set({ cachedOutcome: "unmet", cachedReason: cycleFailureReason, cachedProgressLabel: null, resolvedAt: null, nextEvalAt: keptNextEvalAt, updatedAt: now })
            .where(and(eq(recordRequirements.companyId, companyId), eq(recordRequirements.id, id), isNull(recordRequirements.overrideOutcome)))
            .returning();
          if (updatedFallback) pairById.set(id, { rr: updatedFallback, req: pairById.get(id)!.req });
        }
        if (anyKeptDeadline) await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, companyId);
      } else {
        throw new HttpError(409, "Requirement dependency cycle failed to converge during reconciliation", {
          code: "requirement_reconciliation_cycle",
        });
      }
    }
  }

  if (deferredSet.size > 0) {
    const deferredIds = [...deferredSet];
    for (const id of deferredIds) finalOutcomeById.delete(id);
    const deferredEvalAt = new Date(now.getTime() + 1_000);
    for (let i = 0; i < deferredIds.length; i += 500) {
      const chunk = deferredIds.slice(i, i + 500);
      await tx
        .update(recordRequirements)
        .set({
          cachedOutcome: "unmet",
          cachedReason: PENDING_RECONCILE_REASON,
          cachedProgressLabel: null,
          resolvedAt: null,
          nextEvalAt: deferredEvalAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(recordRequirements.companyId, companyId),
            inArray(recordRequirements.id, chunk),
            isNull(recordRequirements.overrideOutcome),
          ),
        );
    }
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, companyId);
  }

  const newlySatisfied: string[] = [];
  for (const [id, finalOutcome] of finalOutcomeById) {
    if (initialOutcomeById.get(id) === "unmet" && finalOutcome !== "unmet") {
      newlySatisfied.push(id);
    }
  }

  return { newlySatisfiedRecordRequirementIds: newlySatisfied };
}

export async function wakeTasksUnblockedByRequirements(params: {
  db: Db;
  companyId: string;
  satisfiedRecordRequirementIds: readonly string[];
  heartbeat?: IssueAssignmentWakeupDeps;
  checkIssueReady: (issueId: string) => Promise<boolean>;
}): Promise<string[]> {
  const { db, companyId, satisfiedRecordRequirementIds, heartbeat, checkIssueReady } = params;
  if (satisfiedRecordRequirementIds.length === 0) return [];
  const linkedRows = await db
    .select({ issueId: issues.id, assigneeAgentId: issues.assigneeAgentId, status: issues.status })
    .from(issueRequirementLinks)
    .innerJoin(issues, eq(issues.id, issueRequirementLinks.issueId))
    .where(
      and(
        eq(issueRequirementLinks.companyId, companyId),
        eq(issueRequirementLinks.role, "blocked_by"),
        inArray(issueRequirementLinks.recordRequirementId, [...satisfiedRecordRequirementIds]),
      ),
    );
  const uniqueCandidates = new Map<string, { id: string; assigneeAgentId: string | null; status: string }>();
  for (const row of linkedRows) {
    if (!["done", "cancelled", "backlog"].includes(row.status)) {
      uniqueCandidates.set(row.issueId, { id: row.issueId, assigneeAgentId: row.assigneeAgentId, status: row.status });
    }
  }
  const wokenIds: string[] = [];
  for (const candidate of uniqueCandidates.values()) {
    if (!(await checkIssueReady(candidate.id))) continue;
    wokenIds.push(candidate.id);
    if (heartbeat && candidate.assigneeAgentId) {
      await queueIssueAssignmentWakeup({
        heartbeat,
        issue: candidate,
        reason: "issue_dependency_resolved",
        mutation: "coordination.requirement_satisfied",
        contextSource: "coordination.requirement_unblock",
        requestedByActorType: "system",
      });
    }
  }
  return wokenIds;
}

export async function flushCoordinationUnblocksAfterRecordTx(params: {
  db: Db; companyId: string; newlySatisfiedRecordRequirementIds: readonly string[];
  heartbeat?: IssueAssignmentWakeupDeps; checkIssueReady?: (issueId: string) => Promise<boolean>;
}): Promise<void> {
  if (params.newlySatisfiedRecordRequirementIds.length === 0) return;
  const heartbeat = params.heartbeat ?? (await import("../heartbeat.js")).heartbeatService(params.db);
  const issuesSvc = params.checkIssueReady ? null : (await import("../issues.js")).issueService(params.db);
  const checkIssueReady =
    params.checkIssueReady ?? (async (issueId: string) => (await issuesSvc!.getDependencyReadiness(issueId)).isDependencyReady);
  await wakeTasksUnblockedByRequirements({
    db: params.db, companyId: params.companyId, satisfiedRecordRequirementIds: params.newlySatisfiedRecordRequirementIds,
    heartbeat, checkIssueReady,
  });
}

export async function refreshActiveAttachedRecordRequirementsInTx(
  tx: DbOrTx, companyId: string, requirement: RequirementRow, now: Date,
  options: { forceReconcileDependents?: boolean } = {},
): Promise<string[]> {
  const newlySatisfied = new Set<string>();
  const changedIds: string[] = [];
  const attachedRows = await tx
    .select()
    .from(recordRequirements)
    .where(and(eq(recordRequirements.companyId, companyId), eq(recordRequirements.requirementId, requirement.id)));
  const batchCtx = createEvaluationBatchContext();
  const subjectRecordIds = [...new Set(attachedRows.map((rr) => rr.recordId))];
  const preloadedViews = new Map<string, CanonicalRecordView>();
  for (let i = 0; i < subjectRecordIds.length; i += 500) {
    const loaded = await loadCanonicalRecordViewsBatchInTx(tx, companyId, subjectRecordIds.slice(i, i + 500), { includeArchived: true });
    for (const [recId, item] of loaded) preloadedViews.set(recId, item.view);
  }
  for (const rr of attachedRows) {
    await syncRecordRequirementDependencyEdgesInTx({
      tx, companyId, recordRequirementId: rr.id, subjectRecordId: rr.recordId, requirement,
    });
    const refreshed = await refreshRecordRequirementCacheInTx({
      tx, companyId, recordRequirement: rr, requirement, subjectView: preloadedViews.get(rr.recordId), now, batchCtx,
    });
    const prevResolvedMs = (rr.resolvedAt ?? rr.lastReviewedAt)?.getTime() ?? null;
    const nextResolvedMs = (refreshed.updatedRow.resolvedAt ?? refreshed.updatedRow.lastReviewedAt)?.getTime() ?? null;
    if (options.forceReconcileDependents || refreshed.previousOutcome !== refreshed.evaluated.outcome || prevResolvedMs !== nextResolvedMs) {
      changedIds.push(rr.id);
    }
    if (refreshed.previousOutcome === "unmet" && refreshed.evaluated.outcome !== "unmet") {
      newlySatisfied.add(rr.id);
    }
  }
  if (changedIds.length > 0) {
    const depRes = await reconcileDependentsForEntityInTx({ tx, companyId, recordRequirementIds: changedIds, now });
    for (const id of depRes.newlySatisfiedRecordRequirementIds) newlySatisfied.add(id);
  }
  return [...newlySatisfied];
}
