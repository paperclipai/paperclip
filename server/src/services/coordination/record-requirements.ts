import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import {
  coordinationDependencyEdges,
  databaseRequirementRules,
  issueRequirementLinks,
  issues,
  recordColumns,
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
  humanizeCelFragment,
  inspectAndValidateCelExpression,
  segmentsToPlainText,
  type CoordinationPredicate,
  type DatabaseRequirementRuleDto,
  type PutDatabaseRequirementRulesInput,
  type RecordRequirementDto,
  type RequirementDto,
  type SetRecordRequirementsInput,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../../errors.js";
import { issueReadSqlCondition } from "../authorization.js";
import {
  queueIssueAssignmentWakeup,
  type IssueAssignmentWakeupDeps,
} from "../issue-assignment-wakeup.js";
import {
  assertDatabasePermission,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import { validateCelPropertyKeysForDatabaseInTx } from "./canonical-record.js";
import {
  reconcileDependentsForEntityInTx,
  refreshRecordRequirementCacheInTx,
  syncRecordRequirementDependencyEdgesInTx,
  wakeTasksUnblockedByRequirements,
} from "./evaluation.js";
import {
  attachAutoRulesToExistingDatabaseRecordsInTx,
  defaultRequirementScopeFinalized,
  hydrateRecordRequirementDtosInTx,
  hydrateRequirementDtosInTx,
} from "./requirements.js";
import {
  assertResponsibilityCoordinationAccessInTx,
  filterReadableDatabaseIdsInTx,
  filterReadableResponsibilityIdsInTx,
} from "./responsibility-access.js";

export async function assertPredicateReferencedResourcesReadableInTx(params: {
  tx: DbOrTx;
  companyId: string;
  predicate: CoordinationPredicate | null | undefined;
  subjectDatabaseIds?: ReadonlyArray<string | null | undefined>;
  actor?: RecordServiceActor;
}): Promise<void> {
  const { tx, companyId, predicate, actor } = params;
  if (!predicate || !actor) return;

  const checkedDbIds = new Set<string>();
  const ensureDbReadable = async (dbRef: string) => {
    if (checkedDbIds.has(dbRef)) return;
    const dbRow = await resolveDatabaseOrThrow(tx, companyId, dbRef, { includeArchived: true });
    if (!checkedDbIds.has(dbRow.id)) {
      await assertDatabasePermission(tx, dbRow, actor, "read");
      checkedDbIds.add(dbRow.id);
    }
    checkedDbIds.add(dbRef);
  };

  const ensureRelationColsReadable = async (dbIds: readonly string[], relKeys: readonly string[]) => {
    if (dbIds.length === 0 || relKeys.length === 0) return;
    const cols = await tx
      .select({ relationTargetDatabaseId: recordColumns.relationTargetDatabaseId })
      .from(recordColumns)
      .where(
        and(
          eq(recordColumns.companyId, companyId),
          inArray(recordColumns.databaseId, [...dbIds]),
          eq(recordColumns.kind, "relation"),
          inArray(recordColumns.key, [...relKeys]),
          isNull(recordColumns.archivedAt),
        ),
      );
    for (const col of cols) {
      if (col.relationTargetDatabaseId) {
        await ensureDbReadable(col.relationTargetDatabaseId);
      }
    }
  };

  const subjectDbIds = [
    ...new Set((params.subjectDatabaseIds ?? []).filter((id): id is string => Boolean(id))),
  ];

  const visit = async (pred: CoordinationPredicate): Promise<void> => {
    switch (pred.kind) {
      case "record": {
        let targetDbIds = subjectDbIds;
        if (pred.recordId !== "self") {
          const [rec] = await tx
            .select({ databaseId: records.databaseId })
            .from(records)
            .where(and(eq(records.companyId, companyId), eq(records.id, pred.recordId)))
            .limit(1);
          if (rec) {
            await ensureDbReadable(rec.databaseId);
            targetDbIds = [rec.databaseId];
          }
        }
        const inspected = inspectAndValidateCelExpression(pred.cel);
        if (inspected.referencedRelationKeys.length > 0) {
          await ensureRelationColsReadable(targetDbIds, inspected.referencedRelationKeys);
        }
        return;
      }
      case "collection": {
        if (pred.source.kind === "database") {
          await ensureDbReadable(pred.source.databaseId);
        } else {
          let fromDbIds = subjectDbIds;
          if (pred.source.fromRecordId !== "self") {
            const [fromRec] = await tx
              .select({ databaseId: records.databaseId })
              .from(records)
              .where(
                and(eq(records.companyId, companyId), eq(records.id, pred.source.fromRecordId)),
              )
              .limit(1);
            if (fromRec) {
              await ensureDbReadable(fromRec.databaseId);
              fromDbIds = [fromRec.databaseId];
            }
          }
          await ensureRelationColsReadable(fromDbIds, [pred.source.columnKey]);
        }
        return;
      }
      case "task": {
        const readCond = await issueReadSqlCondition(
          tx as unknown as Db,
          toAuthorizationActorForRecords(actor, companyId),
        );
        const [iss] = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, pred.issueId)))
          .limit(1);
        if (iss) {
          const [allowed] = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.companyId, companyId), eq(issues.id, pred.issueId), readCond))
            .limit(1);
          if (!allowed) {
            throw forbidden("Referenced task is outside actor read permissions");
          }
        }
        return;
      }
      case "requirement": {
        const [found] = await tx
          .select({
            databaseId: records.databaseId,
            ownerDatabaseId: requirements.ownerDatabaseId,
            ownerResponsibilityId: requirements.ownerResponsibilityId,
            localRecordId: requirements.localRecordId,
          })
          .from(recordRequirements)
          .innerJoin(records, eq(records.id, recordRequirements.recordId))
          .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
          .where(
            and(
              eq(recordRequirements.companyId, companyId),
              eq(recordRequirements.id, pred.recordRequirementId),
            ),
          )
          .limit(1);
        if (found) {
          await ensureDbReadable(found.databaseId);
          await assertActorCanReadRequirementOwnerInTx(tx, companyId, found, actor);
        }
        return;
      }
      case "time": {
        if (pred.afterRequirement) {
          await visit({
            kind: "requirement",
            recordRequirementId: pred.afterRequirement.recordRequirementId,
          });
        }
        return;
      }
      case "all":
      case "any":
        for (const child of pred.predicates) await visit(child);
        return;
      case "not":
        await visit(pred.predicate);
        return;
    }
  };

  await visit(predicate);
}

export async function assertActorCanReadRequirementOwnerInTx(
  tx: DbOrTx,
  companyId: string,
  row: Pick<RequirementRow, "ownerDatabaseId" | "ownerResponsibilityId" | "localRecordId">,
  actor?: RecordServiceActor,
): Promise<void> {
  if (!actor) return;
  if (row.ownerDatabaseId) {
    const ownerDb = await resolveDatabaseOrThrow(tx, companyId, row.ownerDatabaseId, {
      includeArchived: true,
    });
    await assertDatabasePermission(tx, ownerDb, actor, "read");
  }
  if (row.ownerResponsibilityId) {
    await assertResponsibilityCoordinationAccessInTx({
      tx,
      responsibilityId: row.ownerResponsibilityId,
      companyId,
      actor,
      action: "read",
    });
  }
  if (row.localRecordId) {
    const [localRec] = await tx
      .select({ databaseId: records.databaseId })
      .from(records)
      .where(and(eq(records.companyId, companyId), eq(records.id, row.localRecordId)))
      .limit(1);
    if (localRec) {
      const recDb = await resolveDatabaseOrThrow(tx, companyId, localRec.databaseId, {
        includeArchived: true,
      });
      await assertDatabasePermission(tx, recDb, actor, "read");
    }
  }
}

export async function listRecordRequirements(
  db: Db,
  companyId: string,
  recordId: string,
  actor?: RecordServiceActor,
): Promise<RecordRequirementDto[]> {
  const [recordWithDb] = await db
    .select({
      databaseId: records.databaseId,
      database: recordDatabases,
    })
    .from(records)
    .leftJoin(
      recordDatabases,
      and(
        eq(recordDatabases.id, records.databaseId),
        eq(recordDatabases.companyId, companyId),
      ),
    )
    .where(and(eq(records.companyId, companyId), eq(records.id, recordId)))
    .limit(1);
  if (!recordWithDb) throw notFound("Record not found");
  if (!recordWithDb.database) {
    throw notFound(`Record database "${recordWithDb.databaseId}" not found`);
  }

  const [, rows] = await Promise.all([
    assertDatabasePermission(db, recordWithDb.database, actor, "read"),
    db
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
          isNull(requirements.archivedAt),
        ),
      )
      .orderBy(asc(recordRequirements.position), asc(recordRequirements.createdAt)),
  ]);

  if (rows.length === 0) {
    return [];
  }

  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    return hydrateRecordRequirementDtosInTx({
      tx,
      companyId,
      pairs: rows,
      liveRefresh: true,
      actor,
    });
  });
}

export async function setRecordRequirements(
  db: Db,
  companyId: string,
  recordId: string,
  input: SetRecordRequirementsInput,
  actor?: RecordServiceActor,
  deps?: {
    heartbeat?: IssueAssignmentWakeupDeps;
    checkIssueReady?: (issueId: string) => Promise<boolean>;
  },
): Promise<RecordRequirementDto[]> {
  const newlySatisfiedIds: string[] = [];
  const detachUnblockedCandidates = new Map<
    string,
    { id: string; assigneeAgentId: string | null; status: string }
  >();

  const dtos = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [rec] = await tx
      .select()
      .from(records)
      .where(and(eq(records.companyId, companyId), eq(records.id, recordId)))
      .limit(1);
    if (!rec) throw notFound("Record not found");

    const database = await resolveDatabaseOrThrow(tx, companyId, rec.databaseId);
    await assertDatabasePermission(tx, database, actor, "update");

    const now = new Date();
    const keptRequirementIds = new Set<string>();
    const detachedDependentIds = new Set<string>();

    const captureDependentsBeforeDetach = async (rrIds: readonly string[]) => {
      if (rrIds.length === 0) return;
      const [edges, blockedTasks] = await Promise.all([
        tx
          .select({ dependentId: coordinationDependencyEdges.dependentRecordRequirementId })
          .from(coordinationDependencyEdges)
          .where(
            and(
              eq(coordinationDependencyEdges.companyId, companyId),
              inArray(coordinationDependencyEdges.watchRecordRequirementId, [...rrIds]),
            ),
          ),
        tx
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
              inArray(issueRequirementLinks.recordRequirementId, [...rrIds]),
            ),
          ),
      ]);
      for (const e of edges) detachedDependentIds.add(e.dependentId);
      for (const t of blockedTasks) {
        if (!["done", "cancelled", "backlog"].includes(t.status)) {
          detachUnblockedCandidates.set(t.issueId, {
            id: t.issueId,
            assigneeAgentId: t.assigneeAgentId,
            status: t.status,
          });
        }
      }
    };

    for (let idx = 0; idx < input.items.length; idx += 1) {
      const item = input.items[idx]!;
      let reqRow: RequirementRow | undefined;

      if (item.requirementId) {
        const [byId] = await tx
          .select()
          .from(requirements)
          .where(
            and(eq(requirements.companyId, companyId), eq(requirements.id, item.requirementId)),
          )
          .limit(1);
        reqRow = byId;
      } else if (item.requirementKey) {
        const candidates = await tx
          .select()
          .from(requirements)
          .where(
            and(
              eq(requirements.companyId, companyId),
              eq(requirements.key, item.requirementKey),
              isNull(requirements.archivedAt),
              or(
                eq(requirements.scope, "reusable"),
                and(
                  eq(requirements.scope, "record_local"),
                  eq(requirements.localRecordId, recordId),
                ),
              ),
            ),
          );
        if (candidates.length > 1) {
          throw badRequest(
            `Requirement key '${item.requirementKey}' is ambiguous across reusable and record-local scopes; pass requirementId instead`,
            { code: "ambiguous_requirement_key" },
          );
        }
        reqRow = candidates[0];
      }

      if (
        reqRow &&
        reqRow.scope === "record_local" &&
        reqRow.localRecordId &&
        reqRow.localRecordId !== recordId
      ) {
        throw forbidden("Cannot attach another record's record_local requirement");
      }

      if (!reqRow) {
        throw notFound(
          `Requirement '${item.requirementId ?? item.requirementKey ?? ""}' not found`,
        );
      }

      await assertActorCanReadRequirementOwnerInTx(tx, companyId, reqRow, actor);

      if (item.detach) {
        if (
          actor?.actorType === "agent" &&
          (reqRow.strength === "required" ||
            (reqRow.kind === "quality" && reqRow.reviewConfig?.reviewerKind === "human"))
        ) {
          throw forbidden(
            "Agents cannot detach required or human-reviewed requirements from a record",
            { code: "human_gate_invariant" },
          );
        }
        const toDelete = await tx
          .select({ id: recordRequirements.id })
          .from(recordRequirements)
          .where(
            and(
              eq(recordRequirements.companyId, companyId),
              eq(recordRequirements.recordId, recordId),
              eq(recordRequirements.requirementId, reqRow.id),
            ),
          );
        await captureDependentsBeforeDetach(toDelete.map((r) => r.id));
        await tx
          .delete(recordRequirements)
          .where(
            and(
              eq(recordRequirements.companyId, companyId),
              eq(recordRequirements.recordId, recordId),
              eq(recordRequirements.requirementId, reqRow.id),
            ),
          );
        continue;
      }

      const requiresHumanDecision =
        reqRow.strength === "required" ||
        (reqRow.kind === "quality" && reqRow.reviewConfig?.reviewerKind === "human");

      if (item.overrideOutcome === "waived") {
        if (actor?.actorType === "agent" && requiresHumanDecision) {
          throw forbidden(
            "Only a board user can waive a required or human-reviewed requirement",
            { code: "human_gate_invariant" },
          );
        }
      }
      if (
        item.overrideOutcome === "not_applicable" &&
        actor?.actorType === "agent" &&
        requiresHumanDecision
      ) {
        throw forbidden(
          "Required or human-reviewed requirements cannot be skipped as not_applicable by an agent; request a human decision",
          { code: "human_gate_invariant" },
        );
      }

      keptRequirementIds.add(reqRow.id);

      const [existingRr] = await tx
        .select()
        .from(recordRequirements)
        .where(
          and(
            eq(recordRequirements.companyId, companyId),
            eq(recordRequirements.recordId, recordId),
            eq(recordRequirements.requirementId, reqRow.id),
          ),
        )
        .limit(1);

      let targetRr: RecordRequirementRow;
      if (existingRr) {
        const [updatedRr] = await tx
          .update(recordRequirements)
          .set({
            ...(item.position !== undefined ? { position: item.position } : {}),
            ...(item.scopeFinalized !== undefined
              ? { scopeFinalized: item.scopeFinalized }
              : {}),
            ...(item.overrideOutcome !== undefined
              ? {
                  overrideOutcome: item.overrideOutcome,
                  resolutionReason: item.overrideOutcome ? (item.resolutionReason ?? null) : null,
                  resolvedByUserId: item.overrideOutcome ? (actor?.userId ?? null) : null,
                  resolvedByAgentId: item.overrideOutcome ? (actor?.agentId ?? null) : null,
                  resolvedAt: item.overrideOutcome ? now : null,
                }
              : {}),
            updatedAt: now,
          })
          .where(eq(recordRequirements.id, existingRr.id))
          .returning();
        targetRr = updatedRr!;
      } else {
        await assertPredicateReferencedResourcesReadableInTx({
          tx,
          companyId,
          predicate: reqRow.predicate,
          subjectDatabaseIds: [database.id],
          actor,
        });
        const [insertedRr] = await tx
          .insert(recordRequirements)
          .values({
            companyId,
            recordId,
            requirementId: reqRow.id,
            position: item.position ?? idx,
            scopeFinalized: item.scopeFinalized ?? defaultRequirementScopeFinalized(reqRow),
            overrideOutcome: item.overrideOutcome ?? null,
            resolutionReason: item.overrideOutcome ? (item.resolutionReason ?? null) : null,
            resolvedByUserId: item.overrideOutcome ? (actor?.userId ?? null) : null,
            resolvedByAgentId: item.overrideOutcome ? (actor?.agentId ?? null) : null,
            resolvedAt: item.overrideOutcome ? now : null,
            reviewPhase: reqRow.kind === "quality" ? "not_requested" : null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        targetRr = insertedRr!;
      }

      await syncRecordRequirementDependencyEdgesInTx({
        tx,
        companyId,
        recordRequirementId: targetRr.id,
        subjectRecordId: recordId,
        requirement: reqRow,
      });

      const refreshed = await refreshRecordRequirementCacheInTx({
        tx,
        companyId,
        recordRequirement: targetRr,
        requirement: reqRow,
        now,
      });

      if (refreshed.previousOutcome !== refreshed.evaluated.outcome) {
        if (refreshed.previousOutcome === "unmet" && refreshed.evaluated.outcome !== "unmet") {
          newlySatisfiedIds.push(targetRr.id);
        }
        const depRes = await reconcileDependentsForEntityInTx({
          tx,
          companyId,
          recordRequirementId: targetRr.id,
          now,
        });
        newlySatisfiedIds.push(...depRes.newlySatisfiedRecordRequirementIds);
      }
    }

    if (input.mode === "replace" && keptRequirementIds.size > 0) {
      const existingAll = await tx
        .select({ rr: recordRequirements, req: requirements })
        .from(recordRequirements)
        .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
        .where(
          and(
            eq(recordRequirements.companyId, companyId),
            eq(recordRequirements.recordId, recordId),
          ),
        );
      const replaceDeleteIds: string[] = [];
      for (const { rr, req } of existingAll) {
        if (keptRequirementIds.has(req.id)) continue;
        if (
          actor?.actorType === "agent" &&
          (req.strength === "required" ||
            (req.kind === "quality" && req.reviewConfig?.reviewerKind === "human"))
        ) {
          continue;
        }
        replaceDeleteIds.push(rr.id);
      }
      if (replaceDeleteIds.length > 0) {
        await captureDependentsBeforeDetach(replaceDeleteIds);
        await tx
          .delete(recordRequirements)
          .where(inArray(recordRequirements.id, replaceDeleteIds));
      }
    }

    if (detachedDependentIds.size > 0) {
      const depRes = await reconcileDependentsForEntityInTx({
        tx,
        companyId,
        directDependentIds: [...detachedDependentIds],
        now,
      });
      newlySatisfiedIds.push(...depRes.newlySatisfiedRecordRequirementIds);
    }

    const finalRows = await tx
      .select({ rr: recordRequirements, req: requirements })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          eq(recordRequirements.recordId, recordId),
          isNull(requirements.archivedAt),
        ),
      )
      .orderBy(asc(recordRequirements.position), asc(recordRequirements.createdAt));

    return hydrateRecordRequirementDtosInTx({
      tx,
      companyId,
      pairs: finalRows,
      liveRefresh: false,
      actor,
    });
  });

  if (newlySatisfiedIds.length > 0 && deps?.checkIssueReady) {
    await wakeTasksUnblockedByRequirements({
      db,
      companyId,
      satisfiedRecordRequirementIds: newlySatisfiedIds,
      heartbeat: deps.heartbeat,
      checkIssueReady: deps.checkIssueReady,
    });
  }
  if (detachUnblockedCandidates.size > 0 && deps?.checkIssueReady) {
    for (const candidate of detachUnblockedCandidates.values()) {
      if (!(await deps.checkIssueReady(candidate.id))) continue;
      if (deps.heartbeat && candidate.assigneeAgentId) {
        await queueIssueAssignmentWakeup({
          heartbeat: deps.heartbeat,
          issue: candidate,
          reason: "issue_dependency_resolved",
          mutation: "coordination.requirement_satisfied",
          contextSource: "coordination.requirement_unblock",
          requestedByActorType: "system",
        });
      }
    }
  }

  return dtos;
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
    .leftJoin(
      responsibilities,
      and(
        eq(responsibilities.id, databaseRequirementRules.responsibilityId),
        eq(responsibilities.companyId, companyId),
      ),
    )
    .where(
      and(
        eq(databaseRequirementRules.companyId, companyId),
        eq(databaseRequirementRules.databaseId, database.id),
        isNull(requirements.archivedAt),
      ),
    )
    .orderBy(asc(databaseRequirementRules.position), asc(databaseRequirementRules.createdAt));

  const ruleRespIds = [
    ...new Set(rows.map((r) => r.rule.responsibilityId).filter((v): v is string => Boolean(v))),
  ];
  const [reqDtos, readableRuleRespIds] = await Promise.all([
    hydrateRequirementDtosInTx(db, companyId, rows.map((r) => r.req), actor),
    actor ? filterReadableResponsibilityIdsInTx(db, companyId, ruleRespIds, actor) : Promise.resolve(null),
  ]);

  return rows.map(({ rule, req, respTitle }) => {
    const canSeeRuleResp =
      !rule.responsibilityId || !readableRuleRespIds || readableRuleRespIds.has(rule.responsibilityId);
    return {
      id: rule.id,
      companyId: rule.companyId,
      databaseId: rule.databaseId,
      responsibilityId: canSeeRuleResp ? (rule.responsibilityId ?? null) : null,
      responsibilityTitle: canSeeRuleResp ? (respTitle ?? null) : null,
      requirementId: rule.requirementId,
      appliesWhenCel: rule.appliesWhenCel,
      humanAppliesWhen: segmentsToPlainText(humanizeCelFragment(rule.appliesWhenCel)),
      position: rule.position,
      enabled: rule.enabled,
      requirement: reqDtos.get(req.id)!,
      createdAt: rule.createdAt.toISOString(),
      updatedAt: rule.updatedAt.toISOString(),
    };
  });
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

    if (actor?.actorType === "agent") {
      const existingRules = await tx
        .select({ rule: databaseRequirementRules, req: requirements })
        .from(databaseRequirementRules)
        .innerJoin(requirements, eq(requirements.id, databaseRequirementRules.requirementId))
        .where(
          and(
            eq(databaseRequirementRules.companyId, companyId),
            eq(databaseRequirementRules.databaseId, database.id),
            eq(databaseRequirementRules.enabled, true),
            isNull(requirements.archivedAt),
          ),
        );
      const nextByReqId = new Map(input.rules.map((r) => [r.requirementId, r]));
      for (const { rule, req } of existingRules) {
        const isProtected = req.strength === "required" || req.reviewConfig?.reviewerKind === "human";
        if (!isProtected) continue;
        const next = nextByReqId.get(req.id);
        if (!next || next.enabled === false || (next.appliesWhenCel ?? "true") !== rule.appliesWhenCel) {
          throw forbidden(
            "Only a human user can remove, disable, or narrow an existing required or human-reviewed standing rule",
            { code: "human_gate_invariant" },
          );
        }
      }
    }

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
        .select()
        .from(requirements)
        .where(and(eq(requirements.companyId, companyId), inArray(requirements.id, reqIds)));
      if (foundReqs.length !== reqIds.length) {
        throw notFound("One or more referenced requirements were not found in this company");
      }
      for (const req of foundReqs) {
        await assertActorCanReadRequirementOwnerInTx(tx, companyId, req, actor);
        await assertPredicateReferencedResourcesReadableInTx({
          tx,
          companyId,
          predicate: req.predicate,
          subjectDatabaseIds: [database.id],
          actor,
        });
      }

      const respIds = [
        ...new Set(input.rules.map((r) => r.responsibilityId).filter((v): v is string => Boolean(v))),
      ];
      if (respIds.length > 0) {
        const foundResps = await tx
          .select({ id: responsibilities.id })
          .from(responsibilities)
          .where(and(eq(responsibilities.companyId, companyId), inArray(responsibilities.id, respIds)));
        if (foundResps.length !== respIds.length) {
          throw notFound("One or more referenced responsibilities were not found in this company");
        }
        for (const respId of respIds) {
          await assertResponsibilityCoordinationAccessInTx({
            tx,
            responsibilityId: respId,
            companyId,
            actor,
            action: "read",
          });
        }
      }

      await validateCelPropertyKeysForDatabaseInTx({
        tx,
        companyId,
        databaseId: database.id,
        expressions: input.rules.map((r) => r.appliesWhenCel),
      });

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

export async function getRequirement(
  db: Db,
  companyId: string,
  requirementId: string,
  actor?: RecordServiceActor,
): Promise<RequirementDto> {
  const [row] = await db
    .select()
    .from(requirements)
    .where(and(eq(requirements.companyId, companyId), eq(requirements.id, requirementId)))
    .limit(1);
  if (!row) throw notFound("Requirement not found");
  await assertActorCanReadRequirementOwnerInTx(db, companyId, row, actor);
  const hydrated = await hydrateRequirementDtosInTx(db, companyId, [row], actor);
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
  actor?: RecordServiceActor,
): Promise<RequirementDto[]> {
  if (filters.databaseId) {
    const dbRow = await resolveDatabaseOrThrow(db, companyId, filters.databaseId, {
      includeArchived: true,
    });
    await assertDatabasePermission(db, dbRow, actor, "read");
  }
  if (filters.responsibilityId) {
    await assertResponsibilityCoordinationAccessInTx({
      tx: db,
      responsibilityId: filters.responsibilityId,
      companyId,
      actor,
      action: "read",
    });
  }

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

  const rawRows = await db
    .select()
    .from(requirements)
    .where(and(...clauses))
    .orderBy(asc(requirements.createdAt));

  const localRecIds = [
    ...new Set(rawRows.map((r) => r.localRecordId).filter((id): id is string => Boolean(id))),
  ];
  const localRecRows =
    localRecIds.length > 0
      ? await db
          .select({ id: records.id, databaseId: records.databaseId })
          .from(records)
          .where(and(eq(records.companyId, companyId), inArray(records.id, localRecIds)))
      : [];
  const localRecDbById = new Map(localRecRows.map((r) => [r.id, r.databaseId]));

  const candidateDbIds = [
    ...new Set([
      ...rawRows.map((r) => r.ownerDatabaseId).filter((id): id is string => Boolean(id)),
      ...localRecRows.map((r) => r.databaseId),
    ]),
  ];
  const readableDbIds = await filterReadableDatabaseIdsInTx(db, companyId, candidateDbIds, actor);

  const distinctRespIds = [
    ...new Set(
      rawRows.map((r) => r.ownerResponsibilityId).filter((id): id is string => Boolean(id)),
    ),
  ];
  const readableRespIds = await filterReadableResponsibilityIdsInTx(
    db,
    companyId,
    distinctRespIds,
    actor,
  );

  const rows = rawRows.filter((r) => {
    if (r.ownerDatabaseId && !readableDbIds.has(r.ownerDatabaseId)) return false;
    if (r.ownerResponsibilityId && !readableRespIds.has(r.ownerResponsibilityId)) return false;
    if (r.localRecordId) {
      const recDbId = localRecDbById.get(r.localRecordId);
      if (!recDbId || !readableDbIds.has(recDbId)) return false;
    }
    return true;
  });

  const hydrated = await hydrateRequirementDtosInTx(db, companyId, rows);
  return rows.map((r) => hydrated.get(r.id)!);
}
