import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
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
  type PutDatabaseRequirementRulesInput,
  type RecordRequirementDto,
  type RecordRequirementLinkedTaskSummary,
  type RequirementDto,
  type SetRecordRequirementsInput,
  type UpdateRequirementInput,
  type UpsertRequirementInput,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../../errors.js";
import type { IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import {
  assertDatabasePermission,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import { loadCanonicalRecordViewInTx, loadCanonicalRecordViewsBatchInTx } from "./canonical-record.js";
import {
  reconcileDependentsForEntityInTx,
  refreshRecordRequirementCacheInTx,
  syncRecordRequirementDependencyEdgesInTx,
  wakeTasksUnblockedByRequirements,
} from "./evaluation.js";

export async function hydrateRequirementDtosInTx(
  tx: DbOrTx,
  companyId: string,
  rows: readonly RequirementRow[],
): Promise<Map<string, RequirementDto>> {
  const out = new Map<string, RequirementDto>();
  if (rows.length === 0) return out;

  const reqIds = rows.map((r) => r.id);
  const respIds = [
    ...new Set(rows.map((r) => r.ownerResponsibilityId).filter((v): v is string => Boolean(v))),
  ];
  const dbIds = [
    ...new Set(rows.map((r) => r.ownerDatabaseId).filter((v): v is string => Boolean(v))),
  ];
  const userIds = [
    ...new Set(
      rows
        .map((r) => r.reviewConfig?.reviewerUserId)
        .filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
  ];
  const agentIds = [
    ...new Set(
      rows
        .map((r) => r.reviewConfig?.reviewerAgentId)
        .filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
  ];

  const [respRows, dbRows, userRows, agentRows, countRows] = await Promise.all([
    respIds.length > 0
      ? tx
          .select({ id: responsibilities.id, title: responsibilities.title })
          .from(responsibilities)
          .where(
            and(eq(responsibilities.companyId, companyId), inArray(responsibilities.id, respIds)),
          )
      : Promise.resolve([]),
    dbIds.length > 0
      ? tx
          .select({
            id: recordDatabases.id,
            name: recordDatabases.name,
            singularName: recordDatabases.singularName,
            path: recordDatabases.path,
          })
          .from(recordDatabases)
          .where(and(eq(recordDatabases.companyId, companyId), inArray(recordDatabases.id, dbIds)))
      : Promise.resolve([]),
    userIds.length > 0
      ? tx
          .select({ id: authUsers.id, name: authUsers.name })
          .from(authUsers)
          .where(inArray(authUsers.id, userIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? tx
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds)))
      : Promise.resolve([]),
    tx
      .select({
        requirementId: recordRequirements.requirementId,
        total: sql<number>`count(*)::int`,
        met: sql<number>`count(*) filter (where ${recordRequirements.cachedOutcome} <> 'unmet')::int`,
      })
      .from(recordRequirements)
      .innerJoin(
        records,
        and(eq(records.id, recordRequirements.recordId), isNull(records.archivedAt)),
      )
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          inArray(recordRequirements.requirementId, reqIds),
        ),
      )
      .groupBy(recordRequirements.requirementId),
  ]);

  const respById = new Map(respRows.map((r) => [r.id, r]));
  const dbById = new Map(dbRows.map((d) => [d.id, d]));
  const userById = new Map(userRows.map((u) => [u.id, u.name]));
  const agentById = new Map(agentRows.map((a) => [a.id, a.name]));
  const countsById = new Map(countRows.map((c) => [c.requirementId, c]));

  for (const row of rows) {
    const resp = row.ownerResponsibilityId ? respById.get(row.ownerResponsibilityId) : undefined;
    const ownerDb = row.ownerDatabaseId ? dbById.get(row.ownerDatabaseId) : undefined;

    let reviewerLabel: string | null = null;
    if (row.reviewConfig) {
      if (row.reviewConfig.reviewerKind === "human") {
        const userName = row.reviewConfig.reviewerUserId
          ? userById.get(row.reviewConfig.reviewerUserId)
          : undefined;
        reviewerLabel = userName ? `${userName} (Human)` : "Human reviewer";
      } else {
        const agentName = row.reviewConfig.reviewerAgentId
          ? agentById.get(row.reviewConfig.reviewerAgentId)
          : undefined;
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
}): Promise<RecordRequirementDto[]> {
  const { tx, companyId, pairs } = params;
  if (pairs.length === 0) return [];

  const refreshedPairs: Array<{ rr: RecordRequirementRow; req: RequirementRow }> = [];
  if (params.liveRefresh !== false) {
    for (const pair of pairs) {
      const refreshed = await refreshRecordRequirementCacheInTx({
        tx,
        companyId,
        recordRequirement: pair.rr,
        requirement: pair.req,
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
  );

  const rrIds = refreshedPairs.map((p) => p.rr.id);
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
    .where(
      and(
        eq(issueRequirementLinks.companyId, companyId),
        inArray(issueRequirementLinks.recordRequirementId, rrIds),
      ),
    );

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

  return refreshedPairs.map(({ rr, req }) => {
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
      resolutionReason: rr.resolutionReason ?? null,
      resolvedByUserId: rr.resolvedByUserId ?? null,
      resolvedByAgentId: rr.resolvedByAgentId ?? null,
      resolvedAt: rr.resolvedAt ? rr.resolvedAt.toISOString() : null,
      reviewPhase: effectivePhase,
      storedReviewPhase: storedPhase,
      approvedSnapshot: rr.approvedSnapshot ?? null,
      approvalId: rr.approvalId ?? null,
      lastReviewNote: rr.lastReviewNote ?? null,
      lastReviewedByUserId: rr.lastReviewedByUserId ?? null,
      lastReviewedByAgentId: rr.lastReviewedByAgentId ?? null,
      lastReviewedAt: rr.lastReviewedAt ? rr.lastReviewedAt.toISOString() : null,
      outcome: rr.cachedOutcome,
      isStaleReview: rr.cachedIsStaleReview,
      reason: rr.cachedReason ?? "",
      progressLabel: rr.cachedProgressLabel ?? null,
      nextEvalAt: rr.nextEvalAt ? rr.nextEvalAt.toISOString() : null,
      lastEvaluatedAt: rr.lastEvaluatedAt.toISOString(),
      requirement: reqDtos.get(req.id)!,
      linkedTasks: tasksByRrId.get(rr.id) ?? [],
    };
  });
}

async function attachAutoRulesToExistingDatabaseRecordsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
}): Promise<void> {
  const { tx, companyId, databaseId } = params;
  const activeRecords = await tx
    .select({ id: records.id })
    .from(records)
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.databaseId, databaseId),
        isNull(records.archivedAt),
      ),
    )
    .limit(500);
  if (activeRecords.length === 0) return;

  const views = await loadCanonicalRecordViewsBatchInTx(
    tx,
    companyId,
    activeRecords.map((r) => r.id),
  );
  for (const rec of activeRecords) {
    const loaded = views.get(rec.id);
    if (!loaded) continue;
    await applyDatabaseAutoAttachRulesInTx({
      tx,
      companyId,
      databaseId,
      recordId: rec.id,
      canonicalView: loaded.view,
    });
  }
}

export async function applyDatabaseAutoAttachRulesInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
  recordId: string;
  canonicalView?: CanonicalRecordView;
  now?: Date;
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
    const applies =
      rule.appliesWhenCel.trim() === "true"
        ? true
        : evaluateCelBoolean(rule.appliesWhenCel, {
            r: subjectView,
            self: subjectView,
            now: nowIso,
          });
    if (!applies) continue;

    const [inserted] = await tx
      .insert(recordRequirements)
      .values({
        companyId,
        recordId,
        requirementId: req.id,
        sourceRuleId: rule.id,
        position: rule.position,
        scopeFinalized: true,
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
        tx,
        companyId,
        recordRequirement: inserted,
        requirement: req,
        subjectView,
        now,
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
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const now = new Date();

    const ownerDatabaseId = input.ownerDatabaseId ?? input.autoAttach?.databaseId ?? null;
    if (ownerDatabaseId) {
      const targetDb = await resolveDatabaseOrThrow(tx, companyId, ownerDatabaseId);
      await assertDatabasePermission(tx, targetDb, actor, "manage_schema");
    }

    if (input.ownerResponsibilityId) {
      const [resp] = await tx
        .select({ id: responsibilities.id })
        .from(responsibilities)
        .where(
          and(
            eq(responsibilities.companyId, companyId),
            eq(responsibilities.id, input.ownerResponsibilityId),
          ),
        )
        .limit(1);
      if (!resp) throw notFound("Owner responsibility not found");
    }

    if (input.localRecordId) {
      const [rec] = await tx
        .select({ id: records.id })
        .from(records)
        .where(and(eq(records.companyId, companyId), eq(records.id, input.localRecordId)))
        .limit(1);
      if (!rec) throw notFound("Local record not found");
    }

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
      const [updated] = await tx
        .update(requirements)
        .set({
          ownerResponsibilityId:
            input.ownerResponsibilityId !== undefined
              ? input.ownerResponsibilityId
              : existing.ownerResponsibilityId,
          ownerDatabaseId: ownerDatabaseId ?? existing.ownerDatabaseId,
          title: input.title,
          description:
            input.description !== undefined ? input.description : existing.description,
          kind: input.kind,
          strength: input.strength,
          blocksWhenCel:
            input.blocksWhenCel !== undefined ? input.blocksWhenCel : existing.blocksWhenCel,
          predicate: input.predicate !== undefined ? input.predicate : existing.predicate,
          reviewConfig:
            input.reviewConfig !== undefined ? input.reviewConfig : existing.reviewConfig,
          updatedAt: now,
        })
        .where(eq(requirements.id, existing.id))
        .returning();
      saved = updated!;

      // Refresh dependency edges & cached outcomes on existing attached record_requirements
      const attachedRows = await tx
        .select()
        .from(recordRequirements)
        .where(
          and(
            eq(recordRequirements.companyId, companyId),
            eq(recordRequirements.requirementId, saved.id),
          ),
        );
      for (const rr of attachedRows) {
        await syncRecordRequirementDependencyEdgesInTx({
          tx,
          companyId,
          recordRequirementId: rr.id,
          subjectRecordId: rr.recordId,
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
          scopeFinalized: true,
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
}

export async function updateRequirement(
  db: Db,
  companyId: string,
  requirementId: string,
  input: UpdateRequirementInput,
  actor?: RecordServiceActor,
): Promise<RequirementDto> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [existing] = await tx
      .select()
      .from(requirements)
      .where(and(eq(requirements.companyId, companyId), eq(requirements.id, requirementId)))
      .limit(1);
    if (!existing) throw notFound("Requirement not found");

    if (existing.ownerDatabaseId) {
      const ownerDb = await resolveDatabaseOrThrow(tx, companyId, existing.ownerDatabaseId, {
        includeArchived: true,
      });
      await assertDatabasePermission(tx, ownerDb, actor, "manage_schema");
    }

    const now = new Date();
    const nextArchivedAt =
      input.archived === true
        ? (existing.archivedAt ?? now)
        : input.archived === false
          ? null
          : existing.archivedAt;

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

    const attachedRows = await tx
      .select()
      .from(recordRequirements)
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          eq(recordRequirements.requirementId, updated!.id),
        ),
      );

    for (const rr of attachedRows) {
      await syncRecordRequirementDependencyEdgesInTx({
        tx,
        companyId,
        recordRequirementId: rr.id,
        subjectRecordId: rr.recordId,
        requirement: updated!,
      });
      await refreshRecordRequirementCacheInTx({
        tx,
        companyId,
        recordRequirement: rr,
        requirement: updated!,
        now,
      });
    }

    const hydrated = await hydrateRequirementDtosInTx(tx, companyId, [updated!]);
    return hydrated.get(updated!.id)!;
  });
}

export async function getRequirement(
  db: Db,
  companyId: string,
  requirementId: string,
): Promise<RequirementDto> {
  const [row] = await db
    .select()
    .from(requirements)
    .where(and(eq(requirements.companyId, companyId), eq(requirements.id, requirementId)))
    .limit(1);
  if (!row) throw notFound("Requirement not found");
  const hydrated = await hydrateRequirementDtosInTx(db, companyId, [row]);
  return hydrated.get(row.id)!;
}

export async function listRequirements(
  db: Db,
  companyId: string,
  filters: {
    responsibilityId?: string;
    databaseId?: string;
    includeArchived?: boolean;
  } = {},
): Promise<RequirementDto[]> {
  const clauses = [eq(requirements.companyId, companyId)];
  if (!filters.includeArchived) {
    clauses.push(isNull(requirements.archivedAt));
  }
  if (filters.responsibilityId) {
    clauses.push(eq(requirements.ownerResponsibilityId, filters.responsibilityId));
  }
  if (filters.databaseId) {
    clauses.push(eq(requirements.ownerDatabaseId, filters.databaseId));
  }

  const rows = await db
    .select()
    .from(requirements)
    .where(and(...clauses))
    .orderBy(asc(requirements.createdAt));

  const hydrated = await hydrateRequirementDtosInTx(db, companyId, rows);
  return rows.map((r) => hydrated.get(r.id)!);
}

export async function listDatabaseRequirementRules(
  db: Db,
  companyId: string,
  dbRef: string,
  actor?: RecordServiceActor,
): Promise<DatabaseRequirementRuleDto[]> {
  const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
  await assertDatabasePermission(db, database, actor, "read");

  const rows = await db
    .select({
      rule: databaseRequirementRules,
      req: requirements,
      respTitle: responsibilities.title,
    })
    .from(databaseRequirementRules)
    .innerJoin(requirements, eq(requirements.id, databaseRequirementRules.requirementId))
    .leftJoin(responsibilities, eq(responsibilities.id, databaseRequirementRules.responsibilityId))
    .where(
      and(
        eq(databaseRequirementRules.companyId, companyId),
        eq(databaseRequirementRules.databaseId, database.id),
        isNull(requirements.archivedAt),
      ),
    )
    .orderBy(asc(databaseRequirementRules.position), asc(databaseRequirementRules.createdAt));

  const reqDtos = await hydrateRequirementDtosInTx(
    db,
    companyId,
    rows.map((r) => r.req),
  );

  return rows.map(({ rule, req, respTitle }) => ({
    id: rule.id,
    companyId: rule.companyId,
    databaseId: rule.databaseId,
    responsibilityId: rule.responsibilityId ?? null,
    responsibilityTitle: respTitle ?? null,
    requirementId: rule.requirementId,
    appliesWhenCel: rule.appliesWhenCel,
    humanAppliesWhen: segmentsToPlainText(humanizeCelFragment(rule.appliesWhenCel)),
    position: rule.position,
    enabled: rule.enabled,
    requirement: reqDtos.get(req.id)!,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  }));
}

export async function putDatabaseRequirementRules(
  db: Db,
  companyId: string,
  dbRef: string,
  input: PutDatabaseRequirementRulesInput,
  actor?: RecordServiceActor,
): Promise<DatabaseRequirementRuleDto[]> {
  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const database = await resolveDatabaseOrThrow(tx, companyId, dbRef);
    await assertDatabasePermission(tx, database, actor, "manage_schema");

    await tx
      .delete(databaseRequirementRules)
      .where(
        and(
          eq(databaseRequirementRules.companyId, companyId),
          eq(databaseRequirementRules.databaseId, database.id),
        ),
      );

    if (input.rules.length > 0) {
      const reqIds = [...new Set(input.rules.map((r) => r.requirementId))];
      const foundReqs = await tx
        .select({ id: requirements.id })
        .from(requirements)
        .where(and(eq(requirements.companyId, companyId), inArray(requirements.id, reqIds)));
      if (foundReqs.length !== reqIds.length) {
        throw notFound("One or more referenced requirements were not found in this company");
      }

      const now = new Date();
      await tx.insert(databaseRequirementRules).values(
        input.rules.map((rule, idx) => ({
          companyId,
          databaseId: database.id,
          responsibilityId: rule.responsibilityId ?? null,
          requirementId: rule.requirementId,
          appliesWhenCel: rule.appliesWhenCel ?? "true",
          position: rule.position ?? idx,
          enabled: rule.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        })),
      );

      await attachAutoRulesToExistingDatabaseRecordsInTx({
        tx,
        companyId,
        databaseId: database.id,
      });
    }
  });

  return listDatabaseRequirementRules(db, companyId, dbRef, actor);
}

export { listRecordRequirements, setRecordRequirements } from "./record-requirements.js";
