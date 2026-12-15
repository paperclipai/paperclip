import { and, eq, inArray, isNull, or } from "drizzle-orm";
import {
  coordinationDependencyEdges,
  issueRequirementLinks,
  issues,
  recordColumns,
  recordDatabasePermissions,
  recordDatabases,
  recordRelations,
  recordRequirements,
  records,
  requirements,
  responsibilities,
  type Db,
  type RecordRequirementRow,
  type RequirementRow,
} from "@paperclipai/db";
import {
  evaluateCelBoolean,
  evaluateCoordinationPredicate,
  extractRequirementWatchDescriptors,
  inspectAndValidateCelExpression,
  type CanonicalIssueView,
  type CanonicalRecordView,
  type CoordinationPredicate,
  type IssueStatus,
  type RecordReviewPhase,
  type RequirementOutcome,
} from "@paperclipai/shared";
import { forbidden, HttpError } from "../../errors.js";
import { issueReadSqlCondition } from "../authorization.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import {
  assertDatabasePermission,
  evaluateEffectivePermissions,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import {
  CollectionLimitExceededError,
  isApprovedSnapshotStale,
  loadCanonicalRecordViewInTx,
  loadCollectionCanonicalViewsInTx,
  loadOneHopRelationsInTx,
} from "./canonical-record.js";
import { bufferMatchingReviewEventTriggersInTx } from "./event-triggers.js";
import { assertResponsibilityCoordinationAccessInTx } from "./responsibility-access.js";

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
}

export async function syncRecordRequirementDependencyEdgesInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordRequirementId: string;
  subjectRecordId: string;
  requirement: Pick<RequirementRow, "predicate" | "reviewConfig" | "blocksWhenCel">;
}): Promise<void> {
  const { tx, companyId, recordRequirementId, subjectRecordId, requirement } = params;

  await tx
    .delete(coordinationDependencyEdges)
    .where(
      and(
        eq(coordinationDependencyEdges.companyId, companyId),
        eq(coordinationDependencyEdges.dependentRecordRequirementId, recordRequirementId),
      ),
    );

  const descriptors = extractRequirementWatchDescriptors({
    subjectRecordId,
    predicate: requirement.predicate ?? null,
    reviewConfig: requirement.reviewConfig ?? null,
    blocksWhenCel: requirement.blocksWhenCel ?? null,
  });

  if (descriptors.length === 0) return;

  await tx.insert(coordinationDependencyEdges).values(
    descriptors.map((desc) => ({
      companyId,
      dependentRecordRequirementId: recordRequirementId,
      watchKind: desc.watchKind,
      watchRecordId: desc.recordId ?? null,
      watchRelationColumnKey: desc.relationColumnKey ?? null,
      watchDatabaseId: desc.databaseId ?? null,
      watchIssueId: desc.issueId ?? null,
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
}): Promise<LiveEvaluatedRequirementState> {
  const { tx, companyId, recordRequirement, requirement } = params;
  const now = params.now ?? new Date();

  if (recordRequirement.overrideOutcome === "waived") {
    return {
      outcome: "waived",
      effectiveReviewPhase: recordRequirement.reviewPhase ?? null,
      isStaleReview: false,
      reason: recordRequirement.resolutionReason
        ? `Waived: ${recordRequirement.resolutionReason}`
        : "Waived by reviewer.",
      progressLabel: null,
      nextEvalAt: null,
    };
  }

  if (recordRequirement.overrideOutcome === "not_applicable") {
    return {
      outcome: "not_applicable",
      effectiveReviewPhase: recordRequirement.reviewPhase ?? null,
      isStaleReview: false,
      reason: recordRequirement.resolutionReason
        ? `Not applicable: ${recordRequirement.resolutionReason}`
        : "Marked not applicable.",
      progressLabel: null,
      nextEvalAt: null,
    };
  }

  let subjectView = params.subjectView;
  if (!subjectView) {
    const loaded = await loadCanonicalRecordViewInTx(tx, companyId, recordRequirement.recordId, {
      includeArchived: true,
    });
    if (!loaded) {
      return {
        outcome: "unmet",
        effectiveReviewPhase: recordRequirement.reviewPhase ?? null,
        isStaleReview: false,
        reason: "Record not found.",
        progressLabel: null,
        nextEvalAt: null,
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
        view: subjectView,
        snapshot: recordRequirement.approvedSnapshot ?? null,
        reviewConfig: requirement.reviewConfig ?? null,
      });
      effectiveReviewPhase = isStaleReview ? "stale" : "approved";
    } else {
      effectiveReviewPhase = storedPhase;
    }

    if (effectiveReviewPhase !== "approved") {
      const reviewReason =
        effectiveReviewPhase === "stale"
          ? "Record changed after sign-off — re-approval required."
          : effectiveReviewPhase === "pending_review"
            ? "Waiting on reviewer sign-off."
            : effectiveReviewPhase === "changes_requested"
              ? recordRequirement.lastReviewNote
                ? `Changes requested: ${recordRequirement.lastReviewNote}`
                : "Reviewer requested changes."
              : "Review has not been requested yet.";
      return {
        outcome: "unmet",
        effectiveReviewPhase,
        isStaleReview,
        reason: reviewReason,
        progressLabel: null,
        nextEvalAt: null,
      };
    }

    // If quality requirement also carries an extra predicate, verify it too
    if (!requirement.predicate) {
      return {
        outcome: "met",
        effectiveReviewPhase: "approved",
        isStaleReview: false,
        reason: "Approved on current snapshot.",
        progressLabel: null,
        nextEvalAt: null,
      };
    }
  }

  if (!requirement.predicate) {
    return {
      outcome: "met",
      effectiveReviewPhase,
      isStaleReview,
      reason: "Satisfied.",
      progressLabel: null,
      nextEvalAt: null,
    };
  }

  type DbMeta = { id: string; accessMode: string; createdByUserId: string | null };
  const dbMetaCache = new Map<string, DbMeta | null>();
  const permCache = new Map<string, Array<{ principalType: string; principalId: string }>>();
  const loadDbMeta = async (dbId: string): Promise<DbMeta | null> => {
    if (dbMetaCache.has(dbId)) return dbMetaCache.get(dbId) ?? null;
    const [row] = await tx
      .select({
        id: recordDatabases.id,
        accessMode: recordDatabases.accessMode,
        createdByUserId: recordDatabases.createdByUserId,
      })
      .from(recordDatabases)
      .where(and(eq(recordDatabases.companyId, companyId), eq(recordDatabases.id, dbId)))
      .limit(1);
    const val = row ?? null;
    dbMetaCache.set(dbId, val);
    return val;
  };
  const loadReadGrants = async (dbId: string) => {
    const cached = permCache.get(dbId);
    if (cached) return cached;
    const rows = await tx
      .select({
        principalType: recordDatabasePermissions.principalType,
        principalId: recordDatabasePermissions.principalId,
      })
      .from(recordDatabasePermissions)
      .where(
        and(
          eq(recordDatabasePermissions.companyId, companyId),
          eq(recordDatabasePermissions.databaseId, dbId),
          eq(recordDatabasePermissions.canRead, true),
        ),
      );
    permCache.set(dbId, rows);
    return rows;
  };
  const scopeDecisionCache = new Map<string, boolean>();
  const canSubjectReadDatabase = async (targetDbId: string): Promise<boolean> => {
    if (targetDbId === subjectView!.databaseId) return true;
    const cached = scopeDecisionCache.get(targetDbId);
    if (cached !== undefined) return cached;
    const targetDb = await loadDbMeta(targetDbId);
    if (!targetDb) {
      scopeDecisionCache.set(targetDbId, false);
      return false;
    }
    if (targetDb.accessMode !== "restricted") {
      scopeDecisionCache.set(targetDbId, true);
      return true;
    }
    const subjectDb = await loadDbMeta(subjectView!.databaseId);
    if (
      !subjectDb ||
      subjectDb.accessMode !== "restricted" ||
      !subjectDb.createdByUserId ||
      subjectDb.createdByUserId !== targetDb.createdByUserId
    ) {
      scopeDecisionCache.set(targetDbId, false);
      return false;
    }
    const [subjectGrants, targetGrants] = await Promise.all([
      loadReadGrants(subjectDb.id),
      loadReadGrants(targetDb.id),
    ]);
    const hasWildcardTarget = targetGrants.some(
      (g) => g.principalType === "member_role" && g.principalId === "*",
    );
    const targetGrantKeys = new Set(
      targetGrants.map((g) => `${g.principalType}:${g.principalId.toLowerCase()}`),
    );
    const ok = subjectGrants.every((sg) => {
      if (sg.principalType === "user" && sg.principalId === targetDb.createdByUserId) return true;
      if (hasWildcardTarget) return true;
      return targetGrantKeys.has(`${sg.principalType}:${sg.principalId.toLowerCase()}`);
    });
    scopeDecisionCache.set(targetDbId, ok);
    return ok;
  };

  let predResult: Awaited<ReturnType<typeof evaluateCoordinationPredicate>>;
  try {
    predResult = await evaluateCoordinationPredicate(requirement.predicate, {
      now,
      subjectRecord: subjectView,
      scopeFinalized: recordRequirement.scopeFinalized,
      resolveRecord: async (recordId) => {
        const loaded = await loadCanonicalRecordViewInTx(tx, companyId, recordId);
        if (!loaded || !(await canSubjectReadDatabase(loaded.row.databaseId))) {
          return { record: null, relations: {} };
        }
        const allowedColumns = [];
        for (const col of loaded.activeColumns) {
          if (
            col.kind !== "relation" ||
            !col.relationTargetDatabaseId ||
            (await canSubjectReadDatabase(col.relationTargetDatabaseId))
          ) {
            allowedColumns.push(col);
          }
        }
        const relations = await loadOneHopRelationsInTx(
          tx,
          companyId,
          loaded.row.id,
          allowedColumns,
        );
        return { record: loaded.view, relations };
      },
      resolveCollection: async (source) => {
        if (source.kind === "database") {
          if (!(await canSubjectReadDatabase(source.databaseId))) return [];
        } else if (source.fromRecordId !== "self") {
          const [fromRec] = await tx
            .select({ databaseId: records.databaseId })
            .from(records)
            .where(and(eq(records.companyId, companyId), eq(records.id, source.fromRecordId)))
            .limit(1);
          if (!fromRec || !(await canSubjectReadDatabase(fromRec.databaseId))) return [];
        }
        const views = await loadCollectionCanonicalViewsInTx(
          tx,
          companyId,
          subjectView!.id,
          source,
        );
        const allowedViews: CanonicalRecordView[] = [];
        for (const v of views) {
          if (await canSubjectReadDatabase(v.databaseId)) {
            allowedViews.push(v);
          }
        }
        return allowedViews;
      },
      resolveIssue: async (issueId): Promise<CanonicalIssueView | null> => {
        const [iss] = await tx
          .select({
            id: issues.id,
            identifier: issues.identifier,
            title: issues.title,
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            visibility: issues.visibility,
            responsibleUserId: issues.responsibleUserId,
          })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
          .limit(1);
        if (!iss) return null;
        if (iss.visibility === "private") {
          const subjectDb = await loadDbMeta(subjectView!.databaseId);
          if (
            !subjectDb ||
            subjectDb.accessMode !== "restricted" ||
            !subjectDb.createdByUserId ||
            iss.responsibleUserId !== subjectDb.createdByUserId
          ) {
            return null;
          }
          const subjectGrants = await loadReadGrants(subjectDb.id);
          const hasOtherPrincipal = subjectGrants.some(
            (g) => !(g.principalType === "user" && g.principalId === subjectDb.createdByUserId),
          );
          if (hasOtherPrincipal) return null;
        }
        return {
          id: iss.id,
          identifier: iss.identifier ?? null,
          title: iss.title,
          status: iss.status as IssueStatus,
          assigneeAgentId: iss.assigneeAgentId ?? null,
        };
      },
      resolveRecordRequirement: async (targetRrId) => {
        const [found] = await tx
          .select({
            rr: recordRequirements,
            reqTitle: requirements.title,
            recordDatabaseId: records.databaseId,
            ownerResponsibilityId: requirements.ownerResponsibilityId,
          })
          .from(recordRequirements)
          .innerJoin(records, eq(records.id, recordRequirements.recordId))
          .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
          .where(
            and(
              eq(recordRequirements.companyId, companyId),
              eq(recordRequirements.id, targetRrId),
            ),
          )
          .limit(1);
        if (!found || !(await canSubjectReadDatabase(found.recordDatabaseId))) return null;
        if (
          found.ownerResponsibilityId &&
          found.ownerResponsibilityId !== requirement.ownerResponsibilityId
        ) {
          const [respRow] = await tx
            .select({ accessMode: responsibilities.accessMode })
            .from(responsibilities)
            .where(
              and(
                eq(responsibilities.companyId, companyId),
                eq(responsibilities.id, found.ownerResponsibilityId),
              ),
            )
            .limit(1);
          if (respRow?.accessMode === "restricted") return null;
        }
        return {
          outcome: found.rr.cachedOutcome,
          resolvedAt: found.rr.resolvedAt ?? found.rr.lastReviewedAt ?? null,
          title: found.reqTitle,
        };
      },
    });
  } catch (err) {
    return {
      outcome: "unmet",
      effectiveReviewPhase,
      isStaleReview,
      reason: err instanceof Error ? err.message : "Predicate evaluation failed.",
      progressLabel: null,
      nextEvalAt: null,
    };
  }

  return {
    outcome: predResult.satisfied ? "met" : "unmet",
    effectiveReviewPhase,
    isStaleReview,
    reason: predResult.reason,
    progressLabel: predResult.progressLabel,
    nextEvalAt: predResult.nextEvalAt,
  };
}

export async function refreshRecordRequirementCacheInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordRequirement: RecordRequirementRow;
  requirement: RequirementRow;
  subjectView?: CanonicalRecordView;
  now?: Date;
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
  });

  if (evaluated.nextEvalAt !== null) {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.coordinationDeadlines, companyId);
  }

  const isResolved =
    evaluated.outcome === "met" ||
    evaluated.outcome === "waived" ||
    evaluated.outcome === "not_applicable";
  const nextResolvedAt = isResolved
    ? (recordRequirement.resolvedAt ?? now)
    : recordRequirement.overrideOutcome
      ? recordRequirement.resolvedAt
      : null;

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
    .where(
      and(
        eq(recordRequirements.companyId, companyId),
        eq(recordRequirements.id, recordRequirement.id),
      ),
    )
    .returning();

  // Rising-edge stale review event: fire review_event 'stale' triggers when an approved review becomes stale
  if (!wasStale && evaluated.isStaleReview) {
    const loaded =
      params.subjectView
        ? await tx
            .select({ databaseId: records.databaseId })
            .from(records)
            .where(and(eq(records.companyId, companyId), eq(records.id, recordRequirement.recordId)))
            .limit(1)
            .then((rows) => (rows[0] ? { databaseId: rows[0].databaseId, view: params.subjectView! } : null))
        : await loadCanonicalRecordViewInTx(tx, companyId, recordRequirement.recordId).then((res) =>
            res ? { databaseId: res.row.databaseId, view: res.view } : null,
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
        note: null,
        now,
      });
    }
  }

  return {
    previousOutcome,
    evaluated,
    updatedRow: updatedRow ?? recordRequirement,
  };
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
}): Promise<{
  newlySatisfiedRecordRequirementIds: string[];
  changedRecordRequirementIds: string[];
}> {
  const { tx, companyId, recordId, beforeView, afterView, activeColumns } = params;
  const now = params.now ?? new Date();

  const attached = await tx
    .select({
      rr: recordRequirements,
      req: requirements,
    })
    .from(recordRequirements)
    .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
    .where(
      and(
        eq(recordRequirements.companyId, companyId),
        eq(recordRequirements.recordId, recordId),
      ),
    );

  if (attached.length === 0) {
    return { newlySatisfiedRecordRequirementIds: [], changedRecordRequirementIds: [] };
  }

  const afterRelations =
    params.afterRelations ??
    (await loadOneHopRelationsInTx(tx, companyId, recordId, activeColumns));
  const nowIso = now.toISOString();
  const blockers: RecordRequirementBlockerSummary[] = [];
  const newlySatisfiedRecordRequirementIds: string[] = [];
  const changedRecordRequirementIds: string[] = [];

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
      tx,
      companyId,
      recordRequirement: rr,
      requirement: req,
      subjectView: afterView,
      now,
    });
    if (previousOutcome !== evaluated.outcome) {
      changedRecordRequirementIds.push(rr.id);
      if (previousOutcome === "unmet" && evaluated.outcome !== "unmet") {
        newlySatisfiedRecordRequirementIds.push(rr.id);
      }
    }

    if (!req.blocksWhenCel) continue;
    if (req.strength === "optional") continue;

    let blocksAfter = false;
    try {
      blocksAfter = evaluateCelBoolean(req.blocksWhenCel, {
        r: afterView,
        self: afterView,
        rel: afterRelations,
        now: nowIso,
      });
    } catch {
      // Fail closed whenever evaluating the target state's gate expression errors while unmet.
      blocksAfter = true;
    }
    if (!blocksAfter) continue;

    let blocksBefore = false;
    if (beforeView) {
      try {
        blocksBefore = evaluateCelBoolean(req.blocksWhenCel, {
          r: beforeView,
          self: beforeView,
          rel: params.beforeRelations ?? afterRelations,
          now: nowIso,
        });
      } catch {
        // Never infer that the old state already satisfied the gate when evaluating the old state throws.
        blocksBefore = false;
      }
    }

    // Rising-edge gate check: block entering the gated stage while unmet.
    // Editing a record already inside a stage (e.g. revising markdown after a review went stale) stays permitted.
    if (!blocksBefore && evaluated.outcome === "unmet") {
      blockers.push({
        recordRequirementId: rr.id,
        requirementId: req.id,
        requirementKey: req.key,
        title: req.title,
        strength: req.strength,
        outcome: evaluated.outcome,
        reviewPhase: evaluated.effectiveReviewPhase,
        reason: evaluated.reason,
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
  now?: Date;
}): Promise<{ newlySatisfiedRecordRequirementIds: string[] }> {
  const { tx, companyId } = params;
  const now = params.now ?? new Date();
  const visited = new Set<string>();
  const newlySatisfied = new Set<string>();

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
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          inArray(recordRequirements.id, [...targetRrIds]),
        ),
      );
    for (const r of rrRecs) targetRecordIds.add(r.recordId);
  }

  const seedClauses = [];
  if (targetRecordIds.size > 0) {
    const recIdList = [...targetRecordIds];
    seedClauses.push(inArray(coordinationDependencyEdges.watchRecordId, recIdList));

    // Also find 1-hop relation neighbors (both forward and reverse) whose relation collection predicates watch these records!
    const relLinks = await tx
      .select({
        fromRecordId: recordRelations.fromRecordId,
        toRecordId: recordRelations.toRecordId,
      })
      .from(recordRelations)
      .where(
        and(
          eq(recordRelations.companyId, companyId),
          or(
            inArray(recordRelations.fromRecordId, recIdList),
            inArray(recordRelations.toRecordId, recIdList),
          ),
        ),
      );
    const neighborIds = new Set<string>();
    for (const link of relLinks) {
      neighborIds.add(link.fromRecordId);
      neighborIds.add(link.toRecordId);
    }
    if (neighborIds.size > 0) {
      seedClauses.push(
        and(
          eq(coordinationDependencyEdges.watchKind, "relation"),
          inArray(coordinationDependencyEdges.watchRecordId, [...neighborIds]),
        )!,
      );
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
  if (seedClauses.length === 0) {
    return { newlySatisfiedRecordRequirementIds: [] };
  }

  let frontierEdges = await tx
    .select({
      dependentId: coordinationDependencyEdges.dependentRecordRequirementId,
    })
    .from(coordinationDependencyEdges)
    .where(and(eq(coordinationDependencyEdges.companyId, companyId), or(...seedClauses)));

  for (let hop = 0; hop < 8 && frontierEdges.length > 0; hop += 1) {
    const candidateIds = [
      ...new Set(frontierEdges.map((e) => e.dependentId).filter((id) => !visited.has(id))),
    ];
    if (candidateIds.length === 0) break;
    candidateIds.forEach((id) => visited.add(id));

    const rows = await tx
      .select({
        rr: recordRequirements,
        req: requirements,
      })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          inArray(recordRequirements.id, candidateIds),
        ),
      );

    const changedIds: string[] = [];
    for (const { rr, req } of rows) {
      const { previousOutcome, evaluated } = await refreshRecordRequirementCacheInTx({
        tx,
        companyId,
        recordRequirement: rr,
        requirement: req,
        now,
      });
      if (previousOutcome !== evaluated.outcome) {
        changedIds.push(rr.id);
        if (previousOutcome === "unmet" && evaluated.outcome !== "unmet") {
          newlySatisfied.add(rr.id);
        }
      }
    }

    if (changedIds.length === 0) break;

    frontierEdges = await tx
      .select({
        dependentId: coordinationDependencyEdges.dependentRecordRequirementId,
      })
      .from(coordinationDependencyEdges)
      .where(
        and(
          eq(coordinationDependencyEdges.companyId, companyId),
          inArray(coordinationDependencyEdges.watchRecordRequirementId, changedIds),
        ),
      );
  }

  return { newlySatisfiedRecordRequirementIds: [...newlySatisfied] };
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
    .select({
      issueId: issues.id,
      assigneeAgentId: issues.assigneeAgentId,
      status: issues.status,
    })
    .from(issueRequirementLinks)
    .innerJoin(issues, eq(issues.id, issueRequirementLinks.issueId))
    .where(
      and(
        eq(issueRequirementLinks.companyId, companyId),
        eq(issueRequirementLinks.role, "blocked_by"),
        inArray(issueRequirementLinks.recordRequirementId, [...satisfiedRecordRequirementIds]),
      ),
    );

  const uniqueCandidates = new Map<
    string,
    { id: string; assigneeAgentId: string | null; status: string }
  >();
  for (const row of linkedRows) {
    if (!["done", "cancelled", "backlog"].includes(row.status)) {
      uniqueCandidates.set(row.issueId, {
        id: row.issueId,
        assigneeAgentId: row.assigneeAgentId,
        status: row.status,
      });
    }
  }

  const wokenIds: string[] = [];
  for (const candidate of uniqueCandidates.values()) {
    const ready = await checkIssueReady(candidate.id);
    if (!ready) continue;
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

export async function refreshActiveAttachedRecordRequirementsInTx(
  tx: DbOrTx,
  companyId: string,
  requirement: RequirementRow,
  now: Date,
): Promise<string[]> {
  const newlySatisfied: string[] = [];
  const attachedRows = await tx
    .select()
    .from(recordRequirements)
    .where(
      and(
        eq(recordRequirements.companyId, companyId),
        eq(recordRequirements.requirementId, requirement.id),
      ),
    );
  for (const rr of attachedRows) {
    await syncRecordRequirementDependencyEdgesInTx({
      tx,
      companyId,
      recordRequirementId: rr.id,
      subjectRecordId: rr.recordId,
      requirement,
    });
    const refreshed = await refreshRecordRequirementCacheInTx({
      tx,
      companyId,
      recordRequirement: rr,
      requirement,
      now,
    });
    if (refreshed.previousOutcome === "unmet" && refreshed.evaluated.outcome !== "unmet") {
      newlySatisfied.push(rr.id);
    }
  }
  return newlySatisfied;
}
