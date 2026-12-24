import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  agents,
  coordinationDependencyEdges,
  documents,
  heartbeatRuns,
  issueRelations,
  issueRequirementLinks,
  issues,
  projects,
  recordDatabases,
  recordIssueLinks,
  recordRequirements,
  records,
  requirements,
  responsibilities,
  responsibilityDatabaseLinks,
  responsibilityLinks,
  type Db,
} from "@paperclipai/db";
import {
  isUuidLike,
  type CreateCoordinatedTasksInput,
  type CreateCoordinatedTasksResponse,
  type CreatedCoordinatedTaskResult,
  type FrontierPendingReviewSummary,
  type FrontierTaskSummary,
  type InspectWorkFrontierQueryInput,
  type InspectWorkFrontierResponse,
  type IssueStatus,
  type WorkFrontierItem,
} from "@paperclipai/shared";
import { forbidden, notFound } from "../../errors.js";
import { readObject } from "../../lib/objects.js";
import { issueReadSqlCondition } from "../authorization.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { normalizeIssueExecutionPolicy } from "../issue-execution-policy.js";
import { issueService } from "../issues.js";
import {
  assertDatabasePermission,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import { shouldRedactQuarantinedRecordForActor } from "../records/trust-policy.js";
import { buildLowTrustSourceTrust, LOW_TRUST_QUARANTINED_BODY } from "../source-trust.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import { assertBatchKeysAcyclic, assertResolvedIssueGraphAcyclicInTx } from "./canonical-record.js";
import {
  assertCoordinatedTaskItemAuthorizedInTx,
  assertResponsibilityCoordinationAccessInTx,
  filterReadableDatabaseIdsInTx,
  lockRecordRequirementsForDedupInTx,
} from "./responsibility-access.js";
import { refreshRecordRequirementCacheInTx } from "./evaluation.js";

const TERMINAL_ISSUE_STATUSES = ["done", "cancelled"] as const;

export async function inspectWorkFrontier(
  db: Db,
  companyId: string,
  query: InspectWorkFrontierQueryInput,
  actor?: RecordServiceActor,
): Promise<InspectWorkFrontierResponse> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;

    let resolvedDbId: string | null = null;
    let resolvedDbPath: string | null = null;

    if (query.database) {
      const dbRow = await resolveDatabaseOrThrow(tx, companyId, query.database);
      await assertDatabasePermission(tx, dbRow, actor, "read");
      resolvedDbId = dbRow.id;
      resolvedDbPath = dbRow.path;
    }

    if (query.responsibilityId) {
      await assertResponsibilityCoordinationAccessInTx({
        tx,
        responsibilityId: query.responsibilityId,
        companyId,
        actor,
        action: "read",
      });
    }

    if (query.recordId) {
      const [rec] = await tx
        .select({ id: records.id, databaseId: records.databaseId })
        .from(records)
        .where(and(eq(records.companyId, companyId), eq(records.id, query.recordId)))
        .limit(1);
      if (!rec) throw notFound("Record not found");
      const recDbRow = await resolveDatabaseOrThrow(tx, companyId, rec.databaseId, {
        includeArchived: true,
      });
      await assertDatabasePermission(tx, recDbRow, actor, "read");
      if (!resolvedDbId) {
        resolvedDbId = recDbRow.id;
        resolvedDbPath = recDbRow.path;
      }
    }

    let scopedDatabaseIds: string[] | null = null;
    if (query.recordId) {
      scopedDatabaseIds = resolvedDbId ? [resolvedDbId] : null;
    } else if (resolvedDbId) {
      scopedDatabaseIds = [resolvedDbId];
    } else if (query.responsibilityId) {
      const dbLinks = await tx
        .select({ databaseId: responsibilityDatabaseLinks.databaseId })
        .from(responsibilityDatabaseLinks)
        .where(
          and(
            eq(responsibilityDatabaseLinks.companyId, companyId),
            eq(responsibilityDatabaseLinks.responsibilityId, query.responsibilityId),
          ),
        );
      scopedDatabaseIds = dbLinks.map((l) => l.databaseId);
    }

    const rrClauses = [
      eq(recordRequirements.companyId, companyId),
      isNull(records.archivedAt),
      isNull(requirements.archivedAt),
    ];

    if (query.recordId) {
      rrClauses.push(eq(recordRequirements.recordId, query.recordId));
    } else if (query.responsibilityId && !resolvedDbId) {
      if (scopedDatabaseIds && scopedDatabaseIds.length > 0) {
        rrClauses.push(
          or(
            inArray(records.databaseId, scopedDatabaseIds),
            eq(requirements.ownerResponsibilityId, query.responsibilityId),
          )!,
        );
      } else {
        rrClauses.push(eq(requirements.ownerResponsibilityId, query.responsibilityId));
      }
    } else if (scopedDatabaseIds) {
      if (scopedDatabaseIds.length === 0) {
        rrClauses.push(eq(records.databaseId, "00000000-0000-0000-0000-000000000000"));
      } else {
        rrClauses.push(inArray(records.databaseId, scopedDatabaseIds));
      }
    }

    const candidateDbRows = await tx
      .selectDistinct({ dbId: records.databaseId })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .innerJoin(records, eq(records.id, recordRequirements.recordId))
      .where(and(...rrClauses));

    const readablePairDbIds = await filterReadableDatabaseIdsInTx(
      tx,
      companyId,
      candidateDbRows.map((p) => p.dbId),
      actor,
    );

    if (readablePairDbIds.size > 0) {
      rrClauses.push(inArray(records.databaseId, [...readablePairDbIds]));
    }

    const fetchedPairs =
      readablePairDbIds.size > 0
        ? await tx
            .select({
              rr: recordRequirements,
              req: requirements,
              recId: records.id,
              recKey: records.recordKey,
              recTitle: records.title,
              recDocId: records.documentId,
              recSourceTrust: records.sourceTrust,
              dbId: recordDatabases.id,
              dbPath: recordDatabases.path,
            })
            .from(recordRequirements)
            .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
            .innerJoin(records, eq(records.id, recordRequirements.recordId))
            .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
            .where(and(...rrClauses))
            .orderBy(asc(recordRequirements.position), asc(recordRequirements.createdAt))
            .limit(501)
        : [];

    const isTruncated = fetchedPairs.length > 500;
    const rawPairs = isTruncated ? fetchedPairs.slice(0, 500) : fetchedPairs;

    // Live-refresh outcomes so dynamic predicates and stale reviews are exact
    const evaluatedRows: Array<{
      rr: typeof recordRequirements.$inferSelect;
      req: typeof requirements.$inferSelect;
      recId: string;
      recKey: string | null;
      recTitle: string;
      recDocId: string | null;
      recSourceTrust: typeof records.$inferSelect.sourceTrust;
      dbId: string;
      dbPath: string;
    }> = [];

    for (const pair of rawPairs) {
      const refreshed = await refreshRecordRequirementCacheInTx({
        tx,
        companyId,
        recordRequirement: pair.rr,
        requirement: pair.req,
      });
      evaluatedRows.push({
        ...pair,
        rr: refreshed.updatedRow,
      });
    }

    const rrIds = evaluatedRows.map((r) => r.rr.id);
    const rrById = new Map(evaluatedRows.map((r) => [r.rr.id, r]));

    // Load requirement->requirement dependency edges for horizonDepth & unblocks counts
    const reqEdges =
      rrIds.length > 0
        ? await tx
            .select({
              dependentId: coordinationDependencyEdges.dependentRecordRequirementId,
              upstreamId: coordinationDependencyEdges.watchRecordRequirementId,
            })
            .from(coordinationDependencyEdges)
            .where(
              and(
                eq(coordinationDependencyEdges.companyId, companyId),
                eq(coordinationDependencyEdges.watchKind, "record_requirement"),
                or(
                  inArray(coordinationDependencyEdges.dependentRecordRequirementId, rrIds),
                  inArray(coordinationDependencyEdges.watchRecordRequirementId, rrIds),
                ),
              ),
            )
        : [];

    const upstreamByRrId = new Map<string, string[]>();
    const downstreamByRrId = new Map<string, string[]>();
    for (const edge of reqEdges) {
      if (!edge.upstreamId) continue;
      const ups = upstreamByRrId.get(edge.dependentId) ?? [];
      ups.push(edge.upstreamId);
      upstreamByRrId.set(edge.dependentId, ups);

      const downs = downstreamByRrId.get(edge.upstreamId) ?? [];
      downs.push(edge.dependentId);
      downstreamByRrId.set(edge.upstreamId, downs);
    }

    const issueReadCond = actor
      ? await issueReadSqlCondition(tx as unknown as Db, toAuthorizationActorForRecords(actor, companyId))
      : null;

    // Load issue_requirement_links
    const issueReqRows =
      rrIds.length > 0
        ? await tx
            .select({
              recordRequirementId: issueRequirementLinks.recordRequirementId,
              role: issueRequirementLinks.role,
              issueId: issues.id,
              status: issues.status,
            })
            .from(issueRequirementLinks)
            .innerJoin(issues, eq(issues.id, issueRequirementLinks.issueId))
            .where(and(eq(issueRequirementLinks.companyId, companyId), inArray(issueRequirementLinks.recordRequirementId, rrIds)))
        : [];
    const readableLinkedIssueIds =
      issueReadCond && issueReqRows.length > 0
        ? new Set(
            (
              await tx
                .select({ id: issues.id })
                .from(issues)
                .where(
                  and(
                    eq(issues.companyId, companyId),
                    inArray(issues.id, [...new Set(issueReqRows.map((r) => r.issueId))]),
                    issueReadCond,
                  ),
                )
            ).map((r) => r.id),
          )
        : null;

    const openFulfillsByRrId = new Map<string, string[]>();
    const blockedTasksByRrId = new Map<string, string[]>();
    for (const row of issueReqRows) {
      if (TERMINAL_ISSUE_STATUSES.includes(row.status as (typeof TERMINAL_ISSUE_STATUSES)[number])) continue;
      if (row.role === "fulfills") {
        const list = openFulfillsByRrId.get(row.recordRequirementId) ?? [];
        list.push(row.issueId);
        openFulfillsByRrId.set(row.recordRequirementId, list);
      } else if (row.role === "blocked_by" && (!readableLinkedIssueIds || readableLinkedIssueIds.has(row.issueId))) {
        const list = blockedTasksByRrId.get(row.recordRequirementId) ?? [];
        list.push(row.issueId);
        blockedTasksByRrId.set(row.recordRequirementId, list);
      }
    }

    // Memoized 1-indexed topological horizonDepth over unmet upstream record_requirements
    // (1 = immediate executable frontier with zero unmet prerequisites; 2 = 1 hop behind, etc.)
    const depthMemo = new Map<string, number>();
    const visiting = new Set<string>();
    const computeHorizonDepth = (rrId: string): number => {
      if (depthMemo.has(rrId)) return depthMemo.get(rrId)!;
      if (visiting.has(rrId)) return 1;
      visiting.add(rrId);
      const upstreams = upstreamByRrId.get(rrId) ?? [];
      let maxUpstream = 0;
      for (const upId of upstreams) {
        const upEntry = rrById.get(upId);
        if (upEntry && upEntry.rr.cachedOutcome === "unmet") {
          const d = computeHorizonDepth(upId);
          if (d > maxUpstream) maxUpstream = d;
        }
      }
      visiting.delete(rrId);
      const depth = maxUpstream + 1;
      depthMemo.set(rrId, depth);
      return depth;
    };

    const docIds = [
      ...new Set(evaluatedRows.map((r) => r.recDocId).filter((v): v is string => Boolean(v))),
    ];
    const docRevisions =
      docIds.length > 0
        ? await tx
            .select({
              id: documents.id,
              latestRevisionNumber: documents.latestRevisionNumber,
            })
            .from(documents)
            .where(and(eq(documents.companyId, companyId), inArray(documents.id, docIds)))
        : [];
    const docRevById = new Map(docRevisions.map((d) => [d.id, d.latestRevisionNumber]));

    const unaddressedFrontier: WorkFrontierItem[] = [];
    const deeperHorizonTitles: string[] = [];
    const pendingReviews: FrontierPendingReviewSummary[] = [];

    let resolvedRequirements = 0;
    let unmetRequirements = 0;

    for (const item of evaluatedRows) {
      const { rr, req } = item;
      const redactRecord = shouldRedactQuarantinedRecordForActor(item.recSourceTrust, actor);
      const displayRecordTitle = redactRecord ? LOW_TRUST_QUARANTINED_BODY : item.recTitle;
      const displayRecordKey = redactRecord ? null : item.recKey;
      if (rr.cachedOutcome === "unmet") {
        unmetRequirements += 1;
      } else {
        resolvedRequirements += 1;
      }

      const effectivePhase =
        req.kind === "quality"
          ? rr.reviewPhase === "approved" && rr.cachedIsStaleReview
            ? "stale"
            : (rr.reviewPhase ?? "not_requested")
          : (rr.reviewPhase ?? null);

      if (
        rr.reviewPhase === "pending_review" &&
        rr.cachedOutcome === "unmet" &&
        !rr.overrideOutcome
      ) {
        pendingReviews.push({
          recordRequirementId: rr.id,
          requirementId: req.id,
          requirementTitle: req.title,
          recordId: item.recId,
          recordTitle: displayRecordTitle,
          databaseId: item.dbId,
          databasePath: item.dbPath,
          reviewerKind: req.reviewConfig?.reviewerKind ?? "human",
          reviewerUserId: req.reviewConfig?.reviewerUserId ?? null,
          reviewerAgentId: req.reviewConfig?.reviewerAgentId ?? null,
          approvalId: rr.approvalId ?? null,
          bodyRevision: item.recDocId ? (docRevById.get(item.recDocId) ?? null) : null,
          requestedAt: (rr.reviewRequestedAt ?? rr.updatedAt).toISOString(),
          requestedByAgentId: rr.reviewRequestedByAgentId ?? null,
          requestedByUserId: rr.reviewRequestedByUserId ?? null,
          note: redactRecord
            ? rr.lastReviewNote
              ? LOW_TRUST_QUARANTINED_BODY
              : null
            : (rr.lastReviewNote ?? null),
          unblocksTaskIds: blockedTasksByRrId.get(rr.id) ?? [],
          unblocksRequirementCount: (downstreamByRrId.get(rr.id) ?? []).length,
        });
        continue;
      }

      if (rr.cachedOutcome !== "unmet") continue;

      const openTasks = openFulfillsByRrId.get(rr.id) ?? [];
      if (openTasks.length > 0) continue;

      const horizonDepth = computeHorizonDepth(rr.id);
      if (query.depth !== "all" && horizonDepth > query.depth) {
        deeperHorizonTitles.push(`${req.title} (${displayRecordTitle})`);
        continue;
      }

      unaddressedFrontier.push({
        recordRequirementId: rr.id,
        requirementId: req.id,
        requirementKey: req.key,
        requirementTitle: req.title,
        kind: req.kind,
        strength: req.strength,
        recordId: item.recId,
        recordKey: displayRecordKey,
        recordTitle: displayRecordTitle,
        databaseId: item.dbId,
        databasePath: item.dbPath,
        outcome: rr.cachedOutcome,
        reviewPhase: effectivePhase,
        isStaleReview: rr.cachedIsStaleReview,
        reason: redactRecord
          ? rr.cachedReason
            ? LOW_TRUST_QUARANTINED_BODY
            : ""
          : (rr.cachedReason ?? ""),
        lastReviewNote: redactRecord
          ? rr.lastReviewNote
            ? LOW_TRUST_QUARANTINED_BODY
            : null
          : (rr.lastReviewNote ?? null),
        horizonDepth,
        upstreamRecordRequirementIds: upstreamByRrId.get(rr.id) ?? [],
        openFulfillingTaskIds: openTasks,
      });
    }

    // Collect open tasks in scope
    const candidateIssueIds = new Set<string>();
    const scopedRecordIds = [...new Set(evaluatedRows.map((r) => r.recId))];
    if (query.recordId && !scopedRecordIds.includes(query.recordId)) {
      scopedRecordIds.push(query.recordId);
    }

    if (scopedRecordIds.length > 0) {
      const recTaskLinks = await tx
        .select({ issueId: recordIssueLinks.issueId })
        .from(recordIssueLinks)
        .where(
          and(
            eq(recordIssueLinks.companyId, companyId),
            inArray(recordIssueLinks.recordId, scopedRecordIds),
          ),
        );
      recTaskLinks.forEach((l) => candidateIssueIds.add(l.issueId));
    }

    if (query.responsibilityId) {
      const respTaskLinks = await tx
        .select({ issueId: responsibilityLinks.issueId })
        .from(responsibilityLinks)
        .where(
          and(
            eq(responsibilityLinks.companyId, companyId),
            eq(responsibilityLinks.responsibilityId, query.responsibilityId),
          ),
        );
      respTaskLinks.forEach((l) => {
        if (l.issueId) candidateIssueIds.add(l.issueId);
      });
    }

    for (const row of issueReqRows) {
      candidateIssueIds.add(row.issueId);
    }

    const activeWork: FrontierTaskSummary[] = [];
    const blockedWork: FrontierTaskSummary[] = [];

    if (candidateIssueIds.size > 0) {
      const openIssues = await tx
        .select({
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          updatedAt: issues.updatedAt,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            inArray(issues.id, [...candidateIssueIds]),
            notInArray(issues.status, [...TERMINAL_ISSUE_STATUSES]),
            isNull(issues.conversationAgentId),
            ...(issueReadCond ? [issueReadCond] : []),
          ),
        )
        .orderBy(desc(issues.updatedAt))
        .limit(100);

      const openIds = openIssues.map((i) => i.id);
      if (openIds.length > 0) {
        const [linkedRecRows, issueBlockerRows, reqBlockerRows] = await Promise.all([
          tx
            .select({
              issueId: recordIssueLinks.issueId,
              recordId: records.id,
              recordTitle: records.title,
              sourceTrust: records.sourceTrust,
              databaseId: records.databaseId,
            })
            .from(recordIssueLinks)
            .innerJoin(records, eq(records.id, recordIssueLinks.recordId))
            .where(and(eq(recordIssueLinks.companyId, companyId), inArray(recordIssueLinks.issueId, openIds))),
          tx
            .select({
              issueId: issueRelations.relatedIssueId,
              blockerId: issues.id,
              blockerIdentifier: issues.identifier,
              blockerTitle: issues.title,
              blockerStatus: issues.status,
            })
            .from(issueRelations)
            .innerJoin(issues, eq(issues.id, issueRelations.issueId))
            .where(
              and(
                eq(issueRelations.companyId, companyId),
                eq(issueRelations.type, "blocks"),
                inArray(issueRelations.relatedIssueId, openIds),
              ),
            ),
          tx
            .select({
              issueId: issueRequirementLinks.issueId,
              reqTitle: requirements.title,
              recTitle: records.title,
              sourceTrust: records.sourceTrust,
              databaseId: records.databaseId,
              outcome: recordRequirements.cachedOutcome,
            })
            .from(issueRequirementLinks)
            .innerJoin(recordRequirements, eq(recordRequirements.id, issueRequirementLinks.recordRequirementId))
            .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
            .innerJoin(records, eq(records.id, recordRequirements.recordId))
            .where(
              and(
                eq(issueRequirementLinks.companyId, companyId),
                eq(issueRequirementLinks.role, "blocked_by"),
                inArray(issueRequirementLinks.issueId, openIds),
              ),
            ),
        ]);

        const [readableTaskDbIds, readableBlockerRows] = await Promise.all([
          filterReadableDatabaseIdsInTx(
            tx,
            companyId,
            [...linkedRecRows.map((r) => r.databaseId), ...reqBlockerRows.map((r) => r.databaseId)],
            actor,
          ),
          issueReadCond && issueBlockerRows.length > 0
            ? tx
                .select({ id: issues.id })
                .from(issues)
                .where(
                  and(
                    eq(issues.companyId, companyId),
                    inArray(issues.id, [...new Set(issueBlockerRows.map((b) => b.blockerId))]),
                    issueReadCond,
                  ),
                )
            : Promise.resolve(null),
        ]);
        const readableBlockerIds = readableBlockerRows ? new Set(readableBlockerRows.map((r) => r.id)) : null;

        const recsByIssue = new Map<string, Array<{ id: string; title: string }>>();
        for (const r of linkedRecRows) {
          if (!readableTaskDbIds.has(r.databaseId)) continue;
          const list = recsByIssue.get(r.issueId) ?? [];
          const displayTitle = shouldRedactQuarantinedRecordForActor(r.sourceTrust, actor)
            ? LOW_TRUST_QUARANTINED_BODY
            : r.recordTitle;
          list.push({ id: r.recordId, title: displayTitle });
          recsByIssue.set(r.issueId, list);
        }

        const waitingByIssue = new Map<string, string[]>();
        for (const b of issueBlockerRows) {
          if (b.blockerStatus !== "done") {
            const list = waitingByIssue.get(b.issueId) ?? [];
            const label =
              !readableBlockerIds || readableBlockerIds.has(b.blockerId)
                ? `Waiting on ${b.blockerIdentifier ?? b.blockerTitle}`
                : "Waiting on prerequisite task";
            list.push(label);
            waitingByIssue.set(b.issueId, list);
          }
        }
        for (const rb of reqBlockerRows) {
          if (rb.outcome === "unmet") {
            const list = waitingByIssue.get(rb.issueId) ?? [];
            const displayRecTitle = shouldRedactQuarantinedRecordForActor(rb.sourceTrust, actor)
              ? LOW_TRUST_QUARANTINED_BODY
              : rb.recTitle;
            const label = readableTaskDbIds.has(rb.databaseId)
              ? `Waiting on ${rb.reqTitle} (${displayRecTitle})`
              : "Waiting on prerequisite requirement";
            list.push(label);
            waitingByIssue.set(rb.issueId, list);
          }
        }

        for (const iss of openIssues) {
          const linkedRecs = recsByIssue.get(iss.id) ?? [];
          const waitingReasons = waitingByIssue.get(iss.id) ?? [];
          const isBlocked = waitingReasons.length > 0 || iss.status === "blocked";
          const summary: FrontierTaskSummary = {
            id: iss.id,
            identifier: iss.identifier ?? null,
            title: iss.title,
            status: iss.status as IssueStatus,
            assigneeAgentId: iss.assigneeAgentId ?? null,
            updatedAt: iss.updatedAt.toISOString(),
            linkedRecordIds: linkedRecs.map((r) => r.id),
            linkedRecordTitles: linkedRecs.map((r) => r.title),
            waitingReasons,
            isBlocked,
          };
          if (isBlocked) {
            blockedWork.push(summary);
          } else {
            activeWork.push(summary);
          }
        }
      }
    }

    let totalRequirements = evaluatedRows.length;
    if (isTruncated) {
      const [counts] = await tx
        .select({
          total: sql<number>`count(*)::int`,
          unmet: sql<number>`count(*) filter (where ${recordRequirements.cachedOutcome} = 'unmet')::int`,
        })
        .from(recordRequirements)
        .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
        .innerJoin(records, eq(records.id, recordRequirements.recordId))
        .where(and(...rrClauses));
      totalRequirements = counts?.total ?? evaluatedRows.length;
      unmetRequirements = counts?.unmet ?? unmetRequirements;
      resolvedRequirements = Math.max(0, totalRequirements - unmetRequirements);
    }

    const isConverged =
      !isTruncated &&
      unmetRequirements === 0 &&
      pendingReviews.length === 0 &&
      activeWork.length === 0 &&
      blockedWork.length === 0;

    return {
      scope: {
        responsibilityId: query.responsibilityId ?? null,
        databaseId: resolvedDbId,
        databasePath: resolvedDbPath,
        recordId: query.recordId ?? null,
        depth: query.depth,
      },
      unaddressedFrontier,
      pendingReviews,
      activeWork,
      blockedWork,
      planChecklistSummary: {
        totalRequirements,
        resolvedRequirements,
        unmetRequirements,
      },
      deeperHorizons: {
        count: deeperHorizonTitles.length,
        titles: deeperHorizonTitles.slice(0, 12),
      },
      isTruncated,
      isConverged,
    };
  });
}

export async function createCoordinatedTasks(
  db: Db,
  companyId: string,
  input: CreateCoordinatedTasksInput,
  actor?: RecordServiceActor,
  deps?: { heartbeat?: IssueAssignmentWakeupDeps },
): Promise<CreateCoordinatedTasksResponse> {
  assertBatchKeysAcyclic(input.tasks);
  const issuesSvc = issueService(db);

  const createdResults = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const allDedupRequirementIds = input.tasks.flatMap((t) =>
      t.dedupeOnOpenFulfillment !== false && t.fulfillsRecordRequirementIds?.length
        ? t.fulfillsRecordRequirementIds
        : [],
    );
    await lockRecordRequirementsForDedupInTx(tx as unknown as DbOrTx, companyId, allDedupRequirementIds);
    const actorIssueReadCond = actor
      ? await issueReadSqlCondition(tx, toAuthorizationActorForRecords(actor, companyId))
      : undefined;

    const keyToIssueId = new Map<string, string>();
    const dbCache = new Map();
    const projectPolicyCache = new Map<
      string,
      { companyId: string; executionWorkspacePolicy: unknown } | null
    >();
    const agentTrustActor =
      actor?.actorType === "agent" && actor.agentId
        ? await (async () => {
            const [agentRow, runRow] = await Promise.all([
              tx
                .select({ companyId: agents.companyId, permissions: agents.permissions })
                .from(agents)
                .where(and(eq(agents.companyId, companyId), eq(agents.id, actor.agentId!)))
                .limit(1)
                .then((rows) => rows[0] ?? null),
              actor.runId && isUuidLike(actor.runId)
                ? tx
                    .select({
                      companyId: heartbeatRuns.companyId,
                      agentId: heartbeatRuns.agentId,
                      contextSnapshot: heartbeatRuns.contextSnapshot,
                    })
                    .from(heartbeatRuns)
                    .where(
                      and(
                        eq(heartbeatRuns.companyId, companyId),
                        eq(heartbeatRuns.id, actor.runId),
                        eq(heartbeatRuns.agentId, actor.agentId!),
                      ),
                    )
                    .limit(1)
                    .then((rows) => rows[0] ?? null)
                : Promise.resolve(null),
            ]);
            const runExecutionPolicy = readObject(runRow?.contextSnapshot)?.executionPolicy;
            return {
              agentId: actor.agentId!,
              runId: actor.runId ?? null,
              agent: agentRow,
              run: runRow
                ? { companyId: runRow.companyId, executionPolicy: runExecutionPolicy }
                : null,
            };
          })()
        : null;
    const results: Array<{
      result: CreatedCoordinatedTaskResult;
      blockedByKeys: string[];
      shouldWake: boolean;
    }> = [];

    for (const item of input.tasks) {
      const { effectiveProjectId } = await assertCoordinatedTaskItemAuthorizedInTx({
        tx: tx as unknown as DbOrTx,
        companyId,
        item,
        actor,
        dbCache,
      });

      if (item.dedupeOnOpenFulfillment !== false && item.fulfillsRecordRequirementIds?.length) {
        const targetFulfills = [...new Set(item.fulfillsRecordRequirementIds)];
        const existingLinks = await tx
          .select({
            issueId: issues.id,
            identifier: issues.identifier,
            title: issues.title,
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            recordRequirementId: issueRequirementLinks.recordRequirementId,
          })
          .from(issueRequirementLinks)
          .innerJoin(issues, eq(issues.id, issueRequirementLinks.issueId))
          .where(
            and(
              eq(issueRequirementLinks.companyId, companyId),
              eq(issueRequirementLinks.role, "fulfills"),
              inArray(issueRequirementLinks.recordRequirementId, targetFulfills),
              notInArray(issues.status, [...TERMINAL_ISSUE_STATUSES]),
              actorIssueReadCond,
            ),
          );

        const coveredByIssue = new Map<
          string,
          {
            issue: {
              id: string;
              identifier: string | null;
              title: string;
              status: string;
              assigneeAgentId: string | null;
            };
            rrIds: Set<string>;
          }
        >();
        for (const link of existingLinks) {
          const entry = coveredByIssue.get(link.issueId) ?? {
            issue: {
              id: link.issueId,
              identifier: link.identifier ?? null,
              title: link.title,
              status: link.status,
              assigneeAgentId: link.assigneeAgentId ?? null,
            },
            rrIds: new Set<string>(),
          };
          entry.rrIds.add(link.recordRequirementId);
          coveredByIssue.set(link.issueId, entry);
        }

        const matchedOpen = [...coveredByIssue.values()].find((entry) =>
          targetFulfills.every((id) => entry.rrIds.has(id)),
        );
        if (matchedOpen) {
          if (item.key) keyToIssueId.set(item.key, matchedOpen.issue.id);
          const readiness = await issuesSvc.getDependencyReadiness(matchedOpen.issue.id, tx);
          results.push({
            result: {
              key: item.key ?? null,
              issueId: matchedOpen.issue.id,
              identifier: matchedOpen.issue.identifier,
              title: matchedOpen.issue.title,
              status: matchedOpen.issue.status as IssueStatus,
              assigneeAgentId: matchedOpen.issue.assigneeAgentId,
              deduplicated: true,
              isWaitingOnPrerequisites: !readiness.isDependencyReady,
            },
            blockedByKeys: item.blockedByKeys ?? [],
            shouldWake: false,
          });
          continue;
        }
      }

      let trustCreateFields:
        | {
            id?: string;
            executionPolicy?: ReturnType<typeof normalizeIssueExecutionPolicy>;
            sourceTrust?: ReturnType<typeof buildLowTrustSourceTrust>;
          }
        | undefined;
      if (agentTrustActor) {
        let projectRow: { companyId: string; executionWorkspacePolicy: unknown } | null = null;
        if (effectiveProjectId) {
          if (projectPolicyCache.has(effectiveProjectId)) {
            projectRow = projectPolicyCache.get(effectiveProjectId) ?? null;
          } else {
            projectRow =
              (
                await tx
                  .select({
                    companyId: projects.companyId,
                    executionWorkspacePolicy: projects.executionWorkspacePolicy,
                  })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.companyId, companyId),
                      eq(projects.id, effectiveProjectId),
                    ),
                  )
                  .limit(1)
              )[0] ?? null;
            projectPolicyCache.set(effectiveProjectId, projectRow);
          }
        }
        const trust = resolveCoreTrustPreset({
          companyId,
          agent: agentTrustActor.agent,
          project: projectRow,
          run: agentTrustActor.run,
        });
        if (trust.kind === "denied") {
          throw forbidden(trust.detail);
        }
        if (trust.kind === "low_trust_review") {
          const issueId = randomUUID();
          trustCreateFields = {
            id: issueId,
            executionPolicy: normalizeIssueExecutionPolicy({
              authorizationPolicy: { trustPreset: trust.preset, trustBoundary: trust.boundary },
            }),
            sourceTrust: buildLowTrustSourceTrust({
              issueId,
              runId: agentTrustActor.runId,
              agentId: agentTrustActor.agentId,
            }),
          };
        }
      }

      const createdIssue = await issuesSvc.create(
        companyId,
        {
          ...(trustCreateFields ?? {}),
          title: item.title,
          description: item.description ?? null,
          status: item.status ?? "todo",
          priority: item.priority ?? "medium",
          assigneeAgentId: item.assigneeAgentId ?? null,
          projectId: effectiveProjectId,
          parentId: item.parentId ?? null,
          blockedByIssueIds: item.blockedByIssueIds,
          createdByAgentId: actor?.agentId ?? null,
          createdByUserId: actor?.userId ?? null,
          actorRunId: actor?.runId ?? null,
        },
        tx as never,
      );

      if (item.key) {
        keyToIssueId.set(item.key, createdIssue.id);
      }

      const now = new Date();

      if (item.records?.length) {
        await tx
          .insert(recordIssueLinks)
          .values(
            item.records.map((rec) => ({
              companyId,
              recordId: rec.recordId,
              issueId: createdIssue.id,
              relationship: rec.relationship ?? "work",
              createdByUserId: actor?.userId ?? null,
              createdByAgentId: actor?.agentId ?? null,
              createdAt: now,
            })),
          )
          .onConflictDoNothing({
            target: [recordIssueLinks.recordId, recordIssueLinks.issueId],
          });
      }

      if (item.responsibilityId) {
        await tx
          .insert(responsibilityLinks)
          .values({
            companyId,
            responsibilityId: item.responsibilityId,
            issueId: createdIssue.id,
            createdAt: now,
          })
          .onConflictDoNothing();
      }

      if (item.fulfillsRecordRequirementIds?.length) {
        await tx
          .insert(issueRequirementLinks)
          .values(
            [...new Set(item.fulfillsRecordRequirementIds)].map((rrId) => ({
              companyId,
              issueId: createdIssue.id,
              recordRequirementId: rrId,
              role: "fulfills" as const,
              createdByUserId: actor?.userId ?? null,
              createdByAgentId: actor?.agentId ?? null,
              createdAt: now,
            })),
          )
          .onConflictDoNothing({
            target: [
              issueRequirementLinks.issueId,
              issueRequirementLinks.recordRequirementId,
              issueRequirementLinks.role,
            ],
          });
      }

      if (item.blockedByRecordRequirementIds?.length) {
        await tx
          .insert(issueRequirementLinks)
          .values(
            [...new Set(item.blockedByRecordRequirementIds)].map((rrId) => ({
              companyId,
              issueId: createdIssue.id,
              recordRequirementId: rrId,
              role: "blocked_by" as const,
              createdByUserId: actor?.userId ?? null,
              createdByAgentId: actor?.agentId ?? null,
              createdAt: now,
            })),
          )
          .onConflictDoNothing({
            target: [
              issueRequirementLinks.issueId,
              issueRequirementLinks.recordRequirementId,
              issueRequirementLinks.role,
            ],
          });
      }

      results.push({
        result: {
          key: item.key ?? null,
          issueId: createdIssue.id,
          identifier: createdIssue.identifier ?? null,
          title: createdIssue.title,
          status: createdIssue.status as IssueStatus,
          assigneeAgentId: createdIssue.assigneeAgentId ?? null,
          deduplicated: false,
          isWaitingOnPrerequisites: false,
        },
        blockedByKeys: item.blockedByKeys ?? [],
        shouldWake: Boolean(createdIssue.assigneeAgentId),
      });
    }

    // Wire cross-batch `blockedByKeys` edges now that every batch key has an issueId
    const proposedEdges: Array<{ blockerId: string; blockedId: string }> = [];
    for (const entry of results) {
      for (const k of entry.blockedByKeys) {
        const blockerId = keyToIssueId.get(k);
        if (blockerId) {
          proposedEdges.push({ blockerId, blockedId: entry.result.issueId });
        }
      }
    }
    await assertResolvedIssueGraphAcyclicInTx(tx as unknown as DbOrTx, companyId, proposedEdges);

    const now = new Date();
    if (proposedEdges.length > 0) {
      await tx
        .insert(issueRelations)
        .values(
          proposedEdges.map((edge) => ({
            companyId,
            issueId: edge.blockerId,
            relatedIssueId: edge.blockedId,
            type: "blocks" as const,
            createdByAgentId: actor?.agentId ?? null,
            createdByUserId: actor?.userId ?? null,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing({
          target: [
            issueRelations.companyId,
            issueRelations.issueId,
            issueRelations.relatedIssueId,
            issueRelations.type,
          ],
        });
    }

    // Final readiness check inside transaction
    for (const entry of results) {
      const readiness = await issuesSvc.getDependencyReadiness(entry.result.issueId, tx);
      entry.result.isWaitingOnPrerequisites = !readiness.isDependencyReady;
      if (!readiness.isDependencyReady) {
        entry.shouldWake = false;
      }
    }

    return results;
  });

  // Queue wakeups only for ready, newly created assigned tasks
  if (deps?.heartbeat) {
    for (const entry of createdResults) {
      if (!entry.shouldWake || !entry.result.assigneeAgentId) continue;
      await queueIssueAssignmentWakeup({
        heartbeat: deps.heartbeat,
        issue: {
          id: entry.result.issueId,
          assigneeAgentId: entry.result.assigneeAgentId,
          status: entry.result.status,
        },
        reason: "issue_assigned",
        mutation: "create",
        contextSource: "coordination.create_tasks",
        requestedByActorType: actor?.actorType ?? "system",
        requestedByActorId: actor?.actorId ?? null,
      });
    }
  }

  return {
    tasks: createdResults.map((r) => r.result),
  };
}
