import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  agents,
  authUsers,
  databaseRequirementRules,
  issueRequirementLinks,
  issues,
  recordDatabases,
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
  humanizeCelFragment,
  humanizeRequirementRule,
  segmentsToPlainText,
  type CanonicalRecordView,
  type DatabaseRequirementRuleDto,
  type IssueStatus,
  type RecordRequirementDto,
  type RecordRequirementLinkedTaskSummary,
  type RequirementDto,
  type UpdateRequirementInput,
  type UpsertRequirementInput,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../../errors.js";
import { issueReadSqlCondition } from "../authorization.js";
import type { IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import {
  assertDatabasePermission,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import { shouldRedactQuarantinedRecordForActor } from "../records/trust-policy.js";
import { LOW_TRUST_QUARANTINED_BODY } from "../source-trust.js";
import { assertPredicateReferencedResourcesReadableInTx } from "./record-requirements.js";
import {
  assertAgentCannotWeakenProtectedRequirement,
  defaultRequirementScopeFinalized,
  loadCanonicalRecordViewInTx,
  loadCanonicalRecordViewsBatchInTx,
  validateCelPropertyKeysForDatabaseInTx,
  validateRequirementPropertyKeysInTx,
} from "./canonical-record.js";
import {
  assertResponsibilityCoordinationAccessInTx,
  filterReadableDatabaseIdsInTx,
  filterReadableResponsibilityIdsInTx,
} from "./responsibility-access.js";
import {
  createEvaluationBatchContext,
  flushCoordinationUnblocksAfterRecordTx,
  reconcileDependentsForEntityInTx,
  refreshActiveAttachedRecordRequirementsInTx,
  refreshRecordRequirementCacheInTx,
  syncRecordRequirementDependencyEdgesInTx,
  wakeTasksUnblockedByRequirements,
  type EvaluationBatchContext,
} from "./evaluation.js";

export { assertAgentCannotWeakenProtectedRequirement, defaultRequirementScopeFinalized };

export async function hydrateRequirementDtosInTx(
  tx: DbOrTx,
  companyId: string,
  rows: readonly RequirementRow[],
  actor?: RecordServiceActor,
): Promise<Map<string, RequirementDto>> {
  const out = new Map<string, RequirementDto>();
  if (rows.length === 0) return out;

  const reqIds = rows.map((r) => r.id);
  const respIds = [...new Set(rows.map((r) => r.ownerResponsibilityId).filter((v): v is string => Boolean(v)))];
  const dbIds = [...new Set(rows.map((r) => r.ownerDatabaseId).filter((v): v is string => Boolean(v)))];
  const localRecIds = [...new Set(rows.map((r) => r.localRecordId).filter((v): v is string => Boolean(v)))];
  const userIds = [
    ...new Set(rows.map((r) => r.reviewConfig?.reviewerUserId).filter((v): v is string => typeof v === "string" && v.length > 0)),
  ];
  const agentIds = [
    ...new Set(rows.map((r) => r.reviewConfig?.reviewerAgentId).filter((v): v is string => typeof v === "string" && v.length > 0)),
  ];

  const [respRows, dbRows, userRows, agentRows, countRows, localRecRows] = await Promise.all([
    respIds.length > 0
      ? tx.select({ id: responsibilities.id, title: responsibilities.title }).from(responsibilities).where(and(eq(responsibilities.companyId, companyId), inArray(responsibilities.id, respIds)))
      : Promise.resolve([]),
    dbIds.length > 0
      ? tx.select({ id: recordDatabases.id, name: recordDatabases.name, singularName: recordDatabases.singularName, path: recordDatabases.path }).from(recordDatabases).where(and(eq(recordDatabases.companyId, companyId), inArray(recordDatabases.id, dbIds)))
      : Promise.resolve([]),
    userIds.length > 0
      ? tx.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(inArray(authUsers.id, userIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? tx.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds)))
      : Promise.resolve([]),
    tx
      .select({
        requirementId: recordRequirements.requirementId,
        total: sql<number>`count(*)::int`,
        met: sql<number>`count(*) filter (where ${recordRequirements.cachedOutcome} <> 'unmet')::int`,
      })
      .from(recordRequirements)
      .innerJoin(records, and(eq(records.id, recordRequirements.recordId), isNull(records.archivedAt)))
      .where(and(eq(recordRequirements.companyId, companyId), inArray(recordRequirements.requirementId, reqIds)))
      .groupBy(recordRequirements.requirementId),
    actor && localRecIds.length > 0
      ? tx.select({ id: records.id, databaseId: records.databaseId }).from(records).where(and(eq(records.companyId, companyId), inArray(records.id, localRecIds)))
      : Promise.resolve([]),
  ]);

  const localRecDbById = new Map(localRecRows.map((r) => [r.id, r.databaseId]));
  const [readableDbIds, readableRespIds] = actor
    ? await Promise.all([
        filterReadableDatabaseIdsInTx(tx, companyId, [...dbIds, ...localRecRows.map((r) => r.databaseId)], actor),
        filterReadableResponsibilityIdsInTx(tx, companyId, respIds, actor),
      ])
    : [null, null];

  const respById = new Map(respRows.map((r) => [r.id, r]));
  const dbById = new Map(dbRows.map((d) => [d.id, d]));
  const userById = new Map(userRows.map((u) => [u.id, u.name]));
  const agentById = new Map(agentRows.map((a) => [a.id, a.name]));
  const countsById = new Map(countRows.map((c) => [c.requirementId, c]));

  for (const row of rows) {
    const isRestrictedOwner = Boolean(
      actor &&
        ((row.ownerDatabaseId && readableDbIds && !readableDbIds.has(row.ownerDatabaseId)) ||
          (row.ownerResponsibilityId && readableRespIds && !readableRespIds.has(row.ownerResponsibilityId)) ||
          (row.localRecordId &&
            readableDbIds &&
            (!localRecDbById.get(row.localRecordId) || !readableDbIds.has(localRecDbById.get(row.localRecordId)!)))),
    );
    if (isRestrictedOwner) {
      out.set(row.id, {
        id: row.id,
        companyId: row.companyId,
        scope: row.scope,
        ownerResponsibilityId: null,
        ownerResponsibilityTitle: null,
        ownerDatabaseId: null,
        ownerDatabaseName: null,
        ownerDatabasePath: null,
        localRecordId: null,
        key: row.key,
        title: row.title,
        description: null,
        kind: row.kind,
        strength: row.strength,
        blocksWhenCel: null,
        predicate: null,
        reviewConfig: null,
        reviewerLabel: null,
        humanRuleSummary: "Restricted requirement",
        structuredRule: { gateLine: [{ kind: "text", text: "Restricted requirement" }], conditionLines: [] },
        activeRecordCount: 0,
        metRecordCount: 0,
        archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      });
      continue;
    }

    const resp = row.ownerResponsibilityId ? respById.get(row.ownerResponsibilityId) : undefined;
    const ownerDb = row.ownerDatabaseId ? dbById.get(row.ownerDatabaseId) : undefined;

    let reviewerLabel: string | null = null;
    if (row.reviewConfig) {
      if (row.reviewConfig.reviewerKind === "human") {
        const userName = row.reviewConfig.reviewerUserId ? userById.get(row.reviewConfig.reviewerUserId) : undefined;
        reviewerLabel = userName ? `${userName} (Human)` : "Human reviewer";
      } else {
        const agentName = row.reviewConfig.reviewerAgentId ? agentById.get(row.reviewConfig.reviewerAgentId) : undefined;
        reviewerLabel = agentName ? `${agentName} (Agent)` : "Assigned reviewer agent";
      }
    }

    const humanized = humanizeRequirementRule({
      kind: row.kind,
      strength: row.strength,
      databaseName: ownerDb?.name ?? null,
      databaseSingularName: ownerDb?.singularName ?? null,
      databasePath: ownerDb?.path ?? null,
      blocksWhenCel: row.blocksWhenCel ?? null,
      predicate: row.predicate ?? null,
      reviewConfig: row.reviewConfig ?? null,
      reviewerLabel,
    });
    const counts = countsById.get(row.id);

    out.set(row.id, {
      id: row.id,
      companyId: row.companyId,
      scope: row.scope,
      ownerResponsibilityId: row.ownerResponsibilityId ?? null,
      ownerResponsibilityTitle: resp?.title ?? null,
      ownerDatabaseId: row.ownerDatabaseId ?? null,
      ownerDatabaseName: ownerDb?.name ?? null,
      ownerDatabasePath: ownerDb?.path ?? null,
      localRecordId: row.localRecordId ?? null,
      key: row.key,
      title: row.title,
      description: row.description ?? null,
      kind: row.kind,
      strength: row.strength,
      blocksWhenCel: row.blocksWhenCel ?? null,
      predicate: row.predicate ?? null,
      reviewConfig: row.reviewConfig ?? null,
      reviewerLabel,
      humanRuleSummary: humanized.humanRuleSummary,
      structuredRule: humanized.structuredRule,
      activeRecordCount: counts?.total ?? 0,
      metRecordCount: counts?.met ?? 0,
      archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }

  return out;
}

export async function hydrateRecordRequirementDtosInTx(params: {
  tx: DbOrTx;
  companyId: string;
  pairs: ReadonlyArray<{ rr: RecordRequirementRow; req: RequirementRow }>;
  liveRefresh?: boolean;
  actor?: RecordServiceActor;
}): Promise<RecordRequirementDto[]> {
  const { tx, companyId, pairs, actor } = params;
  if (pairs.length === 0) return [];

  const refreshedPairs: Array<{ rr: RecordRequirementRow; req: RequirementRow }> = [];
  if (params.liveRefresh !== false) {
    const batchCtx = createEvaluationBatchContext();
    for (const pair of pairs) {
      const refreshed = await refreshRecordRequirementCacheInTx({
        tx, companyId, recordRequirement: pair.rr, requirement: pair.req, batchCtx,
      });
      refreshedPairs.push({ rr: refreshed.updatedRow, req: pair.req });
    }
  } else {
    refreshedPairs.push(...pairs);
  }

  const reqDtos = await hydrateRequirementDtosInTx(
    tx,
    companyId,
    [...new Map(refreshedPairs.map((p) => [p.req.id, p.req])).values()],
    actor,
  );

  const rrIds = refreshedPairs.map((p) => p.rr.id);
  const issueReadCond = actor
    ? await issueReadSqlCondition(tx as unknown as Db, toAuthorizationActorForRecords(actor, companyId))
    : null;
  const taskLinkClauses = [
    eq(issueRequirementLinks.companyId, companyId),
    inArray(issueRequirementLinks.recordRequirementId, rrIds),
    ...(issueReadCond ? [issueReadCond] : []),
  ];
  const taskLinks = await tx
    .select({
      recordRequirementId: issueRequirementLinks.recordRequirementId,
      role: issueRequirementLinks.role,
      issueId: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issueRequirementLinks)
    .innerJoin(issues, eq(issues.id, issueRequirementLinks.issueId))
    .where(and(...taskLinkClauses));

  const tasksByRrId = new Map<string, RecordRequirementLinkedTaskSummary[]>();
  for (const link of taskLinks) {
    const list = tasksByRrId.get(link.recordRequirementId) ?? [];
    list.push({
      id: link.issueId,
      identifier: link.identifier ?? null,
      title: link.title,
      status: link.status as IssueStatus,
      assigneeAgentId: link.assigneeAgentId ?? null,
      role: link.role,
    });
    tasksByRrId.set(link.recordRequirementId, list);
  }

  const distinctRecordIds = [...new Set(refreshedPairs.map((p) => p.rr.recordId))];
  const recordTrustRows =
    distinctRecordIds.length > 0
      ? await tx
          .select({ id: records.id, sourceTrust: records.sourceTrust })
          .from(records)
          .where(and(eq(records.companyId, companyId), inArray(records.id, distinctRecordIds)))
      : [];
  const sourceTrustByRecordId = new Map(recordTrustRows.map((r) => [r.id, r.sourceTrust]));

  return refreshedPairs.map(({ rr, req }) => {
    const redactRecord = shouldRedactQuarantinedRecordForActor(
      sourceTrustByRecordId.get(rr.recordId),
      actor,
    );
    const storedPhase = rr.reviewPhase ?? null;
    const effectivePhase =
      req.kind === "quality"
        ? storedPhase === "approved" && rr.cachedIsStaleReview
          ? "stale"
          : (storedPhase ?? "not_requested")
        : storedPhase;

    return {
      id: rr.id,
      companyId: rr.companyId,
      recordId: rr.recordId,
      requirementId: rr.requirementId,
      sourceRuleId: rr.sourceRuleId ?? null,
      position: rr.position,
      scopeFinalized: rr.scopeFinalized,
      overrideOutcome: rr.overrideOutcome ?? null,
      resolutionReason: redactRecord
        ? rr.resolutionReason
          ? LOW_TRUST_QUARANTINED_BODY
          : null
        : (rr.resolutionReason ?? null),
      resolvedByUserId: rr.resolvedByUserId ?? null,
      resolvedByAgentId: rr.resolvedByAgentId ?? null,
      resolvedAt: rr.resolvedAt ? rr.resolvedAt.toISOString() : null,
      reviewPhase: effectivePhase,
      storedReviewPhase: storedPhase,
      approvedSnapshot: redactRecord ? null : (rr.approvedSnapshot ?? null),
      approvalId: rr.approvalId ?? null,
      lastReviewNote: redactRecord
        ? rr.lastReviewNote
          ? LOW_TRUST_QUARANTINED_BODY
          : null
        : (rr.lastReviewNote ?? null),
      lastReviewedByUserId: rr.lastReviewedByUserId ?? null,
      lastReviewedByAgentId: rr.lastReviewedByAgentId ?? null,
      lastReviewedAt: rr.lastReviewedAt ? rr.lastReviewedAt.toISOString() : null,
      outcome: rr.cachedOutcome,
      isStaleReview: rr.cachedIsStaleReview,
      reason: redactRecord
        ? rr.cachedReason
          ? LOW_TRUST_QUARANTINED_BODY
          : ""
        : (rr.cachedReason ?? ""),
      progressLabel: redactRecord
        ? rr.cachedProgressLabel
          ? LOW_TRUST_QUARANTINED_BODY
          : null
        : (rr.cachedProgressLabel ?? null),
      nextEvalAt: rr.nextEvalAt ? rr.nextEvalAt.toISOString() : null,
      lastEvaluatedAt: rr.lastEvaluatedAt.toISOString(),
      requirement: reqDtos.get(req.id)!,
      linkedTasks: tasksByRrId.get(rr.id) ?? [],
    };
  });
}

export async function attachAutoRulesToExistingDatabaseRecordsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
}): Promise<void> {
  const { tx, companyId, databaseId } = params;
  let cursorId: string | null = null;
  const PAGE_SIZE = 500;
  while (true) {
    const clauses = [
      eq(records.companyId, companyId),
      eq(records.databaseId, databaseId),
      isNull(records.archivedAt),
    ];
    if (cursorId) {
      clauses.push(gt(records.id, cursorId));
    }
    const batch = await tx
      .select({ id: records.id })
      .from(records)
      .where(and(...clauses))
      .orderBy(asc(records.id))
      .limit(PAGE_SIZE);
    if (batch.length === 0) break;

    const views = await loadCanonicalRecordViewsBatchInTx(tx, companyId, batch.map((r) => r.id));
    const batchCtx = createEvaluationBatchContext();
    for (const rec of batch) {
      const loaded = views.get(rec.id);
      if (!loaded) continue;
      await applyDatabaseAutoAttachRulesInTx({
        tx, companyId, databaseId, recordId: rec.id, canonicalView: loaded.view, batchCtx,
      });
    }
    if (batch.length < PAGE_SIZE) break;
    cursorId = batch[batch.length - 1]!.id;
  }
}

export async function applyDatabaseAutoAttachRulesInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
  recordId: string;
  canonicalView?: CanonicalRecordView;
  now?: Date;
  batchCtx?: EvaluationBatchContext;
}): Promise<void> {
  const { tx, companyId, databaseId, recordId } = params;
  const now = params.now ?? new Date();

  const rules = await tx
    .select({
      rule: databaseRequirementRules,
      req: requirements,
    })
    .from(databaseRequirementRules)
    .innerJoin(requirements, eq(requirements.id, databaseRequirementRules.requirementId))
    .where(
      and(
        eq(databaseRequirementRules.companyId, companyId),
        eq(databaseRequirementRules.databaseId, databaseId),
        eq(databaseRequirementRules.enabled, true),
        isNull(requirements.archivedAt),
      ),
    )
    .orderBy(asc(databaseRequirementRules.position), asc(databaseRequirementRules.createdAt));

  if (rules.length === 0) return;

  let subjectView = params.canonicalView;
  if (!subjectView) {
    const loaded = await loadCanonicalRecordViewInTx(tx, companyId, recordId);
    if (!loaded) return;
    subjectView = loaded.view;
  }

  const nowIso = now.toISOString();

  for (const { rule, req } of rules) {
    let applies = false;
    if (rule.appliesWhenCel.trim() === "true") {
      applies = true;
    } else {
      try {
        applies = evaluateCelBoolean(rule.appliesWhenCel, {
          r: subjectView,
          self: subjectView,
          now: nowIso,
        });
      } catch {
        applies = false;
      }
    }
    if (!applies) continue;

    const [inserted] = await tx
      .insert(recordRequirements)
      .values({
        companyId,
        recordId,
        requirementId: req.id,
        sourceRuleId: rule.id,
        position: rule.position,
        scopeFinalized: defaultRequirementScopeFinalized(req),
        reviewPhase: req.kind === "quality" ? "not_requested" : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [recordRequirements.recordId, recordRequirements.requirementId],
      })
      .returning();

    if (inserted) {
      await syncRecordRequirementDependencyEdgesInTx({
        tx,
        companyId,
        recordRequirementId: inserted.id,
        subjectRecordId: recordId,
        requirement: req,
      });
      await refreshRecordRequirementCacheInTx({
        tx, companyId, recordRequirement: inserted, requirement: req, subjectView, now, batchCtx: params.batchCtx,
      });
    }
  }
}

export async function upsertRequirement(
  db: Db,
  companyId: string,
  input: UpsertRequirementInput,
  actor?: RecordServiceActor,
): Promise<RequirementDto> {
  const newlySatisfiedIds: string[] = [];
  const dto = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const now = new Date();

    const ownerDatabaseId = input.ownerDatabaseId ?? input.autoAttach?.databaseId ?? null;
    if (ownerDatabaseId) {
      const targetDb = await resolveDatabaseOrThrow(tx, companyId, ownerDatabaseId);
      await assertDatabasePermission(tx, targetDb, actor, "manage_schema");
    }
    if (input.autoAttach?.databaseId && input.autoAttach.databaseId !== ownerDatabaseId) {
      const attachTargetDb = await resolveDatabaseOrThrow(tx, companyId, input.autoAttach.databaseId);
      await assertDatabasePermission(tx, attachTargetDb, actor, "manage_schema");
    }
    if (input.ownerResponsibilityId) {
      await assertResponsibilityCoordinationAccessInTx({
        tx,
        responsibilityId: input.ownerResponsibilityId,
        companyId,
        actor,
        action: "edit",
      });
    }
    if (input.autoAttach?.responsibilityId && input.autoAttach.responsibilityId !== input.ownerResponsibilityId) {
      await assertResponsibilityCoordinationAccessInTx({
        tx,
        responsibilityId: input.autoAttach.responsibilityId,
        companyId,
        actor,
        action: "edit",
      });
    }
    if (input.reviewConfig?.reviewerAgentId) {
      const [revAgent] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, input.reviewConfig.reviewerAgentId)))
        .limit(1);
      if (!revAgent) throw notFound("Reviewer agent not found in this company");
    }

    let localRecDbId: string | null = null;
    if (input.localRecordId) {
      const [rec] = await tx
        .select({ id: records.id, databaseId: records.databaseId })
        .from(records)
        .where(and(eq(records.companyId, companyId), eq(records.id, input.localRecordId)))
        .limit(1);
      if (!rec) throw notFound("Local record not found");
      const recDb = await resolveDatabaseOrThrow(tx, companyId, rec.databaseId, { includeArchived: true });
      await assertDatabasePermission(tx, recDb, actor, "update");
      localRecDbId = recDb.id;
    }

    const attachDbIdForValidation = input.autoAttach ? (input.autoAttach.databaseId ?? ownerDatabaseId) : null;
    if (input.autoAttach?.appliesWhenCel && attachDbIdForValidation) {
      await validateCelPropertyKeysForDatabaseInTx({
        tx,
        companyId,
        databaseId: attachDbIdForValidation,
        expressions: [input.autoAttach.appliesWhenCel],
      });
    }
    const requirementSubjectDbId = localRecDbId ?? input.autoAttach?.databaseId ?? ownerDatabaseId;
    await validateRequirementPropertyKeysInTx({
      tx,
      companyId,
      subjectDatabaseIds: [requirementSubjectDbId],
      blocksWhenCel: input.blocksWhenCel ?? null,
      predicate: input.predicate ?? null,
    });
    await assertPredicateReferencedResourcesReadableInTx({
      tx,
      companyId,
      predicate: input.predicate,
      subjectDatabaseIds: [requirementSubjectDbId],
      actor,
    });

    let existing: RequirementRow | undefined;
    if (input.requirementId) {
      const [byId] = await tx
        .select()
        .from(requirements)
        .where(and(eq(requirements.companyId, companyId), eq(requirements.id, input.requirementId)))
        .limit(1);
      if (!byId) throw notFound("Requirement not found");
      existing = byId;
    } else if (input.scope === "record_local" && input.localRecordId) {
      const [byLocal] = await tx
        .select()
        .from(requirements)
        .where(
          and(
            eq(requirements.companyId, companyId),
            eq(requirements.scope, "record_local"),
            eq(requirements.localRecordId, input.localRecordId),
            eq(requirements.key, input.key),
            isNull(requirements.archivedAt),
          ),
        )
        .limit(1);
      existing = byLocal;
    } else {
      const [byKey] = await tx
        .select()
        .from(requirements)
        .where(
          and(
            eq(requirements.companyId, companyId),
            eq(requirements.scope, "reusable"),
            eq(requirements.key, input.key),
            isNull(requirements.archivedAt),
          ),
        )
        .limit(1);
      existing = byKey;
    }

    let saved: RequirementRow;
    if (existing) {
      if (existing.ownerDatabaseId && existing.ownerDatabaseId !== ownerDatabaseId) {
        const existingOwnerDb = await resolveDatabaseOrThrow(tx, companyId, existing.ownerDatabaseId, {
          includeArchived: true,
        });
        await assertDatabasePermission(tx, existingOwnerDb, actor, "manage_schema");
      }
      if (existing.ownerResponsibilityId && existing.ownerResponsibilityId !== input.ownerResponsibilityId) {
        await assertResponsibilityCoordinationAccessInTx({
          tx,
          responsibilityId: existing.ownerResponsibilityId,
          companyId,
          actor,
          action: "edit",
        });
      }
      if (existing.localRecordId && existing.localRecordId !== input.localRecordId) {
        const [localRec] = await tx
          .select({ databaseId: records.databaseId })
          .from(records)
          .where(and(eq(records.companyId, companyId), eq(records.id, existing.localRecordId)))
          .limit(1);
        if (localRec) {
          const recDb = await resolveDatabaseOrThrow(tx, companyId, localRec.databaseId, { includeArchived: true });
          await assertDatabasePermission(tx, recDb, actor, "update");
        }
      }
      const existingRuleDbs = await tx
        .select({ databaseId: databaseRequirementRules.databaseId })
        .from(databaseRequirementRules)
        .where(
          and(
            eq(databaseRequirementRules.companyId, companyId),
            eq(databaseRequirementRules.requirementId, existing.id),
          ),
        );
      for (const r of existingRuleDbs) {
        if (r.databaseId === ownerDatabaseId || r.databaseId === existing.ownerDatabaseId) continue;
        const ruleDb = await resolveDatabaseOrThrow(tx, companyId, r.databaseId, { includeArchived: true });
        await assertDatabasePermission(tx, ruleDb, actor, "manage_schema");
      }

      assertAgentCannotWeakenProtectedRequirement(
        existing,
        {
          title: input.title,
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.ownerResponsibilityId !== undefined ? { ownerResponsibilityId: input.ownerResponsibilityId } : {}),
          ...(ownerDatabaseId !== null ? { ownerDatabaseId } : {}),
          kind: input.kind,
          strength: input.strength,
          blocksWhenCel: input.blocksWhenCel,
          predicate: input.predicate,
          reviewConfig: input.reviewConfig,
        },
        actor,
      );

      const [updated] = await tx
        .update(requirements)
        .set({
          ownerResponsibilityId:
            input.ownerResponsibilityId !== undefined ? input.ownerResponsibilityId : existing.ownerResponsibilityId,
          ownerDatabaseId: ownerDatabaseId ?? existing.ownerDatabaseId,
          title: input.title,
          description: input.description !== undefined ? input.description : existing.description,
          kind: input.kind,
          strength: input.strength,
          blocksWhenCel: input.blocksWhenCel !== undefined ? input.blocksWhenCel : existing.blocksWhenCel,
          predicate: input.predicate !== undefined ? input.predicate : existing.predicate,
          reviewConfig: input.reviewConfig !== undefined ? input.reviewConfig : existing.reviewConfig,
          updatedAt: now,
        })
        .where(eq(requirements.id, existing.id))
        .returning();
      saved = updated!;
      newlySatisfiedIds.push(...(await refreshActiveAttachedRecordRequirementsInTx(tx, companyId, saved, now)));
    } else {
      const [inserted] = await tx
        .insert(requirements)
        .values({
          companyId,
          scope: input.scope,
          ownerResponsibilityId: input.ownerResponsibilityId ?? null,
          ownerDatabaseId,
          localRecordId: input.localRecordId ?? null,
          key: input.key,
          title: input.title,
          description: input.description ?? null,
          kind: input.kind,
          strength: input.strength,
          blocksWhenCel: input.blocksWhenCel ?? null,
          predicate: input.predicate ?? null,
          reviewConfig: input.reviewConfig ?? null,
          createdByUserId: actor?.userId ?? null,
          createdByAgentId: actor?.agentId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      saved = inserted!;
    }

    // If record_local, auto-attach directly to localRecordId
    if (saved.scope === "record_local" && saved.localRecordId) {
      const [rr] = await tx
        .insert(recordRequirements)
        .values({
          companyId,
          recordId: saved.localRecordId,
          requirementId: saved.id,
          scopeFinalized: defaultRequirementScopeFinalized(saved),
          reviewPhase: saved.kind === "quality" ? "not_requested" : null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({
          target: [recordRequirements.recordId, recordRequirements.requirementId],
        })
        .returning();
      if (rr) {
        await syncRecordRequirementDependencyEdgesInTx({
          tx,
          companyId,
          recordRequirementId: rr.id,
          subjectRecordId: saved.localRecordId,
          requirement: saved,
        });
        await refreshRecordRequirementCacheInTx({
          tx,
          companyId,
          recordRequirement: rr,
          requirement: saved,
          now,
        });
      }
    }

    // Optional inline standing rule on a database
    if (input.autoAttach) {
      const attachDbId = input.autoAttach.databaseId ?? ownerDatabaseId;
      if (!attachDbId) {
        throw badRequest("autoAttach requires databaseId or ownerDatabaseId");
      }
      if (actor?.actorType === "agent") {
        const [existingRule] = await tx
          .select()
          .from(databaseRequirementRules)
          .where(
            and(
              eq(databaseRequirementRules.companyId, companyId),
              eq(databaseRequirementRules.databaseId, attachDbId),
              eq(databaseRequirementRules.requirementId, saved.id),
              eq(databaseRequirementRules.enabled, true),
            ),
          )
          .limit(1);
        const isProtected =
          (existing?.strength ?? saved.strength) === "required" ||
          (existing?.reviewConfig ?? saved.reviewConfig)?.reviewerKind === "human";
        if (
          existingRule &&
          isProtected &&
          (input.autoAttach.enabled === false ||
            (input.autoAttach.appliesWhenCel ?? "true") !== existingRule.appliesWhenCel)
        ) {
          throw forbidden(
            "Only a human user can remove, disable, or narrow an existing required or human-reviewed standing rule",
            { code: "human_gate_invariant" },
          );
        }
      }
      await tx
        .insert(databaseRequirementRules)
        .values({
          companyId,
          databaseId: attachDbId,
          responsibilityId:
            input.autoAttach.responsibilityId ?? input.ownerResponsibilityId ?? null,
          requirementId: saved.id,
          appliesWhenCel: input.autoAttach.appliesWhenCel ?? "true",
          position: input.autoAttach.position ?? 0,
          enabled: input.autoAttach.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [databaseRequirementRules.databaseId, databaseRequirementRules.requirementId],
          set: {
            responsibilityId:
              input.autoAttach.responsibilityId ?? input.ownerResponsibilityId ?? null,
            appliesWhenCel: input.autoAttach.appliesWhenCel ?? "true",
            position: input.autoAttach.position ?? 0,
            enabled: input.autoAttach.enabled ?? true,
            updatedAt: now,
          },
        });

      await attachAutoRulesToExistingDatabaseRecordsInTx({
        tx,
        companyId,
        databaseId: attachDbId,
      });
    }

    const hydrated = await hydrateRequirementDtosInTx(tx, companyId, [saved]);
    return hydrated.get(saved.id)!;
  });

  if (newlySatisfiedIds.length > 0) {
    await flushCoordinationUnblocksAfterRecordTx({
      db,
      companyId,
      newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
    });
  }

  return dto;
}

export async function updateRequirement(
  db: Db,
  companyId: string,
  requirementId: string,
  input: UpdateRequirementInput,
  actor?: RecordServiceActor,
): Promise<RequirementDto> {
  const unblockedByArchive: string[] = [];
  const dto = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [existing] = await tx
      .select()
      .from(requirements)
      .where(and(eq(requirements.companyId, companyId), eq(requirements.id, requirementId)))
      .limit(1);
    if (!existing) throw notFound("Requirement not found");

    if (existing.ownerDatabaseId) {
      const ownerDb = await resolveDatabaseOrThrow(tx, companyId, existing.ownerDatabaseId, { includeArchived: true });
      await assertDatabasePermission(tx, ownerDb, actor, "manage_schema");
    }
    if (existing.ownerResponsibilityId) {
      await assertResponsibilityCoordinationAccessInTx({
        tx,
        responsibilityId: existing.ownerResponsibilityId,
        companyId,
        actor,
        action: "edit",
      });
    }
    if (input.reviewConfig?.reviewerAgentId) {
      const [revAgent] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, input.reviewConfig.reviewerAgentId)))
        .limit(1);
      if (!revAgent) throw notFound("Reviewer agent not found in this company");
    }
    let localRecDbId: string | null = null;
    if (existing.localRecordId) {
      const [localRec] = await tx
        .select({ databaseId: records.databaseId })
        .from(records)
        .where(and(eq(records.companyId, companyId), eq(records.id, existing.localRecordId)))
        .limit(1);
      if (localRec) {
        const recDb = await resolveDatabaseOrThrow(tx, companyId, localRec.databaseId, { includeArchived: true });
        await assertDatabasePermission(tx, recDb, actor, "update");
        localRecDbId = recDb.id;
      }
    }
    const ruleDbs = await tx
      .select({ databaseId: databaseRequirementRules.databaseId })
      .from(databaseRequirementRules)
      .where(
        and(
          eq(databaseRequirementRules.companyId, companyId),
          eq(databaseRequirementRules.requirementId, existing.id),
        ),
      );
    for (const r of ruleDbs) {
      if (r.databaseId === existing.ownerDatabaseId) continue;
      const ruleDb = await resolveDatabaseOrThrow(tx, companyId, r.databaseId, { includeArchived: true });
      await assertDatabasePermission(tx, ruleDb, actor, "manage_schema");
    }

    assertAgentCannotWeakenProtectedRequirement(existing, input, actor);
    if (input.archived !== true) {
      const unarchiving = existing.archivedAt !== null && input.archived === false;
      const blocksToCheck =
        input.blocksWhenCel !== undefined ? input.blocksWhenCel : unarchiving ? existing.blocksWhenCel : null;
      const predicateToCheck =
        input.predicate !== undefined ? input.predicate : unarchiving ? existing.predicate : null;
      if (blocksToCheck !== null || predicateToCheck !== null) {
        const subjectDatabaseIds = localRecDbId
          ? [localRecDbId]
          : ruleDbs.length > 0
            ? ruleDbs.map((r) => r.databaseId)
            : [existing.ownerDatabaseId];
        await validateRequirementPropertyKeysInTx({
          tx,
          companyId,
          subjectDatabaseIds,
          blocksWhenCel: blocksToCheck,
          predicate: predicateToCheck,
        });
        await assertPredicateReferencedResourcesReadableInTx({
          tx,
          companyId,
          predicate: predicateToCheck,
          subjectDatabaseIds,
          actor,
        });
      }
    }

    const now = new Date();
    const nextArchivedAt =
      input.archived === true ? (existing.archivedAt ?? now) : input.archived === false ? null : existing.archivedAt;
    const newlyArchived = existing.archivedAt === null && nextArchivedAt !== null;
    const newlyUnarchived = existing.archivedAt !== null && nextArchivedAt === null;

    const [updated] = await tx
      .update(requirements)
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.strength !== undefined ? { strength: input.strength } : {}),
        ...(input.blocksWhenCel !== undefined ? { blocksWhenCel: input.blocksWhenCel } : {}),
        ...(input.predicate !== undefined ? { predicate: input.predicate } : {}),
        ...(input.reviewConfig !== undefined ? { reviewConfig: input.reviewConfig } : {}),
        archivedAt: nextArchivedAt,
        updatedAt: now,
      })
      .where(eq(requirements.id, existing.id))
      .returning();

    if (newlyArchived) {
      const attachedRows = await tx
        .select()
        .from(recordRequirements)
        .where(and(eq(recordRequirements.companyId, companyId), eq(recordRequirements.requirementId, updated!.id)));
      for (const rr of attachedRows) {
        if (rr.cachedOutcome === "unmet") unblockedByArchive.push(rr.id);
        await tx
          .update(recordRequirements)
          .set({
            cachedOutcome: "not_applicable",
            cachedReason: "Requirement archived.",
            nextEvalAt: null,
            updatedAt: now,
          })
          .where(eq(recordRequirements.id, rr.id));
      }
      if (attachedRows.length > 0) {
        const depRes = await reconcileDependentsForEntityInTx({
          tx,
          companyId,
          recordRequirementIds: attachedRows.map((r) => r.id),
          now,
        });
        unblockedByArchive.push(...depRes.newlySatisfiedRecordRequirementIds);
      }
    } else if (nextArchivedAt === null) {
      unblockedByArchive.push(
        ...(await refreshActiveAttachedRecordRequirementsInTx(tx, companyId, updated!, now, {
          forceReconcileDependents: newlyUnarchived,
        })),
      );
    }

    const hydrated = await hydrateRequirementDtosInTx(tx, companyId, [updated!]);
    return hydrated.get(updated!.id)!;
  });

  if (unblockedByArchive.length > 0) {
    await flushCoordinationUnblocksAfterRecordTx({
      db,
      companyId,
      newlySatisfiedRecordRequirementIds: unblockedByArchive,
    });
  }

  return dto;
}

export {
  getRequirement,
  listDatabaseRequirementRules,
  listRecordRequirements,
  listRequirements,
  putDatabaseRequirementRules,
  setRecordRequirements,
} from "./record-requirements.js";
