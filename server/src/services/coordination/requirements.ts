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
import { flushCoordinationUnblocksAfterRecordTx } from "./index.js";
import { assertResponsibilityCoordinationAccessInTx } from "./responsibility-access.js";

export function defaultRequirementScopeFinalized(
  req: Pick<RequirementRow, "predicate">,
): boolean {
  return !(req.predicate?.kind === "collection" && req.predicate.requireScopeFinalized === true);
}

export function assertAgentCannotWeakenProtectedRequirement(
  existing: RequirementRow,
  patch: {
    kind?: string;
    strength?: string;
    blocksWhenCel?: string | null;
    predicate?: unknown;
    reviewConfig?: unknown;
    archived?: boolean;
  },
  actor?: RecordServiceActor,
): void {
  if (actor?.actorType !== "agent") return;
  const isProtected =
    existing.strength === "required" || existing.reviewConfig?.reviewerKind === "human";
  if (!isProtected) return;

  const weakens =
    patch.archived === true ||
    (patch.kind !== undefined && patch.kind !== existing.kind) ||
    (patch.strength !== undefined && patch.strength !== existing.strength) ||
    (patch.blocksWhenCel !== undefined &&
      (patch.blocksWhenCel ?? null) !== (existing.blocksWhenCel ?? null)) ||
    (patch.predicate !== undefined &&
      JSON.stringify(patch.predicate ?? null) !== JSON.stringify(existing.predicate ?? null)) ||
    (patch.reviewConfig !== undefined &&
      JSON.stringify(patch.reviewConfig ?? null) !== JSON.stringify(existing.reviewConfig ?? null));

  if (weakens) {
    throw forbidden(
      "Only a human user can archive, weaken, or alter the enforced gate or reviewer of an existing required or human-reviewed requirement",
      { code: "human_gate_invariant" },
    );
  }
}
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

    const views = await loadCanonicalRecordViewsBatchInTx(
      tx,
      companyId,
      batch.map((r) => r.id),
    );
    for (const rec of batch) {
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

    if (input.autoAttach?.databaseId && input.autoAttach.databaseId !== ownerDatabaseId) {
      const attachTargetDb = await resolveDatabaseOrThrow(
        tx,
        companyId,
        input.autoAttach.databaseId,
      );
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
    if (
      input.autoAttach?.responsibilityId &&
      input.autoAttach.responsibilityId !== input.ownerResponsibilityId
    ) {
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
        .where(
          and(
            eq(agents.companyId, companyId),
            eq(agents.id, input.reviewConfig.reviewerAgentId),
          ),
        )
        .limit(1);
      if (!revAgent) throw notFound("Reviewer agent not found in this company");
    }

    if (input.localRecordId) {
      const [rec] = await tx
        .select({ id: records.id, databaseId: records.databaseId })
        .from(records)
        .where(and(eq(records.companyId, companyId), eq(records.id, input.localRecordId)))
        .limit(1);
      if (!rec) throw notFound("Local record not found");
      const recDb = await resolveDatabaseOrThrow(tx, companyId, rec.databaseId, {
        includeArchived: true,
      });
      await assertDatabasePermission(tx, recDb, actor, "update");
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
      if (existing.ownerDatabaseId && existing.ownerDatabaseId !== ownerDatabaseId) {
        const existingOwnerDb = await resolveDatabaseOrThrow(
          tx,
          companyId,
          existing.ownerDatabaseId,
          { includeArchived: true },
        );
        await assertDatabasePermission(tx, existingOwnerDb, actor, "manage_schema");
      }
      if (
        existing.ownerResponsibilityId &&
        existing.ownerResponsibilityId !== input.ownerResponsibilityId
      ) {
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
          const recDb = await resolveDatabaseOrThrow(tx, companyId, localRec.databaseId, {
            includeArchived: true,
          });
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
        const ruleDb = await resolveDatabaseOrThrow(tx, companyId, r.databaseId, {
          includeArchived: true,
        });
        await assertDatabasePermission(tx, ruleDb, actor, "manage_schema");
      }

      assertAgentCannotWeakenProtectedRequirement(
        existing,
        {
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
      const ownerDb = await resolveDatabaseOrThrow(tx, companyId, existing.ownerDatabaseId, {
        includeArchived: true,
      });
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
        .where(
          and(
            eq(agents.companyId, companyId),
            eq(agents.id, input.reviewConfig.reviewerAgentId),
          ),
        )
        .limit(1);
      if (!revAgent) throw notFound("Reviewer agent not found in this company");
    }
    if (existing.localRecordId) {
      const [localRec] = await tx
        .select({ databaseId: records.databaseId })
        .from(records)
        .where(and(eq(records.companyId, companyId), eq(records.id, existing.localRecordId)))
        .limit(1);
      if (localRec) {
        const recDb = await resolveDatabaseOrThrow(tx, companyId, localRec.databaseId, {
          includeArchived: true,
        });
        await assertDatabasePermission(tx, recDb, actor, "update");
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
      const ruleDb = await resolveDatabaseOrThrow(tx, companyId, r.databaseId, {
        includeArchived: true,
      });
      await assertDatabasePermission(tx, ruleDb, actor, "manage_schema");
    }

    assertAgentCannotWeakenProtectedRequirement(existing, input, actor);

    const now = new Date();
    const nextArchivedAt =
      input.archived === true
        ? (existing.archivedAt ?? now)
        : input.archived === false
          ? null
          : existing.archivedAt;
    const newlyArchived = existing.archivedAt === null && nextArchivedAt !== null;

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

    if (newlyArchived) {
      for (const rr of attachedRows) {
        if (rr.cachedOutcome === "unmet") {
          unblockedByArchive.push(rr.id);
        }
        if (rr.nextEvalAt !== null) {
          await tx
            .update(recordRequirements)
            .set({ nextEvalAt: null, updatedAt: now })
            .where(eq(recordRequirements.id, rr.id));
        }
      }
    } else if (nextArchivedAt === null) {
      for (const rr of attachedRows) {
        await syncRecordRequirementDependencyEdgesInTx({
          tx,
          companyId,
          recordRequirementId: rr.id,
          subjectRecordId: rr.recordId,
          requirement: updated!,
        });
        const refreshed = await refreshRecordRequirementCacheInTx({
          tx,
          companyId,
          recordRequirement: rr,
          requirement: updated!,
          now,
        });
        if (refreshed.previousOutcome === "unmet" && refreshed.evaluated.outcome !== "unmet") {
          unblockedByArchive.push(rr.id);
        }
      }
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
