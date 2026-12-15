import { and, eq, inArray } from "drizzle-orm";
import {
  documents,
  issueRelations,
  issueRequirementLinks,
  issues,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type { CanonicalRecordView, CreateCoordinatedTasksInput } from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import {
  queueIssueAssignmentWakeup,
  type IssueAssignmentWakeupDeps,
} from "../issue-assignment-wakeup.js";
import { issueService } from "../issues.js";
import type { DbOrTx } from "../records/common.js";
import {
  buildCanonicalRecordViewFromParts,
  loadCanonicalRecordViewInTx,
  loadOneHopRelationsInTx,
} from "./canonical-record.js";
import {
  assertRecordMutationAllowedByRequirementsInTx,
  reconcileDependentsForEntityInTx,
  RecordRequirementBlockedError,
} from "./evaluation.js";
import { bufferMatchingRecordEventTriggersInTx } from "./event-triggers.js";
import { applyDatabaseAutoAttachRulesInTx } from "./requirements.js";

export * from "./canonical-record.js";
export * from "./evaluation.js";
export * from "./event-triggers.js";
export * from "./frontier.js";
export * from "./requirements.js";
export * from "./responsibility-overview.js";
export * from "./reviews.js";

export { RecordRequirementBlockedError };

export async function onRecordCreatedInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path">;
  recordRow: CompanyRecordRow;
  activeColumns: readonly RecordColumnRow[];
}): Promise<{ newlySatisfiedRecordRequirementIds: string[] }> {
  const { tx, companyId, database, recordRow, activeColumns } = params;
  const loaded = await loadCanonicalRecordViewInTx(tx, companyId, recordRow.id, {
    includeArchived: true,
  });
  const afterView =
    loaded?.view ??
    buildCanonicalRecordViewFromParts({
      recordRow,
      databasePath: database.path,
      activeColumns,
    });

  await applyDatabaseAutoAttachRulesInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: recordRow.id,
    canonicalView: afterView,
  });

  const hasRelationCols = activeColumns.some((c) => c.kind === "relation");
  const afterRelations = hasRelationCols
    ? await loadOneHopRelationsInTx(tx, companyId, recordRow.id, activeColumns)
    : {};

  const selfChanges = await assertRecordMutationAllowedByRequirementsInTx({
    tx,
    companyId,
    recordId: recordRow.id,
    beforeView: null,
    afterRelations,
    afterView,
    activeColumns,
  });

  const depRes = await reconcileDependentsForEntityInTx({
    tx,
    companyId,
    recordId: recordRow.id,
    databaseId: database.id,
    recordRequirementIds: selfChanges.changedRecordRequirementIds,
  });

  await bufferMatchingRecordEventTriggersInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: recordRow.id,
    eventType: "created",
    beforeView: null,
    afterRelations,
    afterView,
  });

  return {
    newlySatisfiedRecordRequirementIds: [
      ...new Set([
        ...selfChanges.newlySatisfiedRecordRequirementIds,
        ...depRes.newlySatisfiedRecordRequirementIds,
      ]),
    ],
  };
}

export async function onRecordPatchedInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path">;
  beforeRow: CompanyRecordRow;
  beforeDocMeta?: { latestBody: string; latestRevisionNumber: number } | null;
  beforeRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
  afterRow: CompanyRecordRow;
  activeColumns: readonly RecordColumnRow[];
}): Promise<{ newlySatisfiedRecordRequirementIds: string[] }> {
  const {
    tx,
    companyId,
    database,
    beforeRow,
    beforeDocMeta,
    beforeRelations,
    afterRow,
    activeColumns,
  } = params;
  const resolvedBeforeDocMeta =
    beforeDocMeta !== undefined
      ? beforeDocMeta
      : beforeRow.documentId
        ? await tx
            .select({
              latestBody: documents.latestBody,
              latestRevisionNumber: documents.latestRevisionNumber,
            })
            .from(documents)
            .where(
              and(
                eq(documents.companyId, companyId),
                eq(documents.id, beforeRow.documentId),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : null;
  const beforeView = buildCanonicalRecordViewFromParts({
    recordRow: beforeRow,
    databasePath: database.path,
    activeColumns,
    documentMeta: resolvedBeforeDocMeta,
  });

  const loadedAfter = await loadCanonicalRecordViewInTx(tx, companyId, afterRow.id, {
    includeArchived: true,
  });
  const afterView =
    loadedAfter?.view ??
    buildCanonicalRecordViewFromParts({
      recordRow: afterRow,
      databasePath: database.path,
      activeColumns,
    });

  const hasRelationCols = activeColumns.some((c) => c.kind === "relation");
  const afterRelations = hasRelationCols
    ? await loadOneHopRelationsInTx(tx, companyId, afterRow.id, activeColumns)
    : {};

  let selfSatisfied: string[] = [];
  let selfChanged: string[] = [];
  if (afterRow.archivedAt === null) {
    await applyDatabaseAutoAttachRulesInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: afterRow.id,
      canonicalView: afterView,
    });

    const selfRes = await assertRecordMutationAllowedByRequirementsInTx({
      tx,
      companyId,
      recordId: afterRow.id,
      beforeView,
      beforeRelations,
      afterRelations,
      afterView,
      activeColumns,
    });
    selfSatisfied = selfRes.newlySatisfiedRecordRequirementIds;
    selfChanged = selfRes.changedRecordRequirementIds;
  }

  const depRes = await reconcileDependentsForEntityInTx({
    tx,
    companyId,
    recordId: afterRow.id,
    databaseId: database.id,
    recordRequirementIds: selfChanged,
  });

  const eventType =
    beforeRow.archivedAt === null && afterRow.archivedAt !== null ? "archived" : "updated";

  await bufferMatchingRecordEventTriggersInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: afterRow.id,
    eventType,
    beforeView,
    beforeRelations: beforeRelations ?? afterRelations,
    afterRelations,
    afterView,
  });

  return {
    newlySatisfiedRecordRequirementIds: [
      ...new Set([...selfSatisfied, ...depRes.newlySatisfiedRecordRequirementIds]),
    ],
  };
}

export async function flushCoordinationUnblocksAfterRecordTx(params: {
  db: Db;
  companyId: string;
  newlySatisfiedRecordRequirementIds: readonly string[];
  heartbeat?: IssueAssignmentWakeupDeps;
  checkIssueReady?: (issueId: string) => Promise<boolean>;
}): Promise<void> {
  if (params.newlySatisfiedRecordRequirementIds.length === 0) return;
  const heartbeat =
    params.heartbeat ?? (await import("../heartbeat.js")).heartbeatService(params.db);
  const issuesSvc = params.checkIssueReady ? null : issueService(params.db);
  const checkIssueReady =
    params.checkIssueReady ??
    (async (issueId: string) =>
      (await issuesSvc!.getDependencyReadiness(issueId)).isDependencyReady);
  await wakeTasksUnblockedByRequirements({
    db: params.db,
    companyId: params.companyId,
    satisfiedRecordRequirementIds: params.newlySatisfiedRecordRequirementIds,
    heartbeat,
    checkIssueReady,
  });
}

export async function loadRecordDocumentMetaInTx(
  tx: DbOrTx,
  companyId: string,
  documentId: string | null,
): Promise<{ latestBody: string; latestRevisionNumber: number } | null> {
  if (!documentId) return null;
  const [row] = await tx
    .select({
      latestBody: documents.latestBody,
      latestRevisionNumber: documents.latestRevisionNumber,
    })
    .from(documents)
    .where(and(eq(documents.companyId, companyId), eq(documents.id, documentId)))
    .limit(1);
  return row ?? null;
}

export async function runRecordWriteWithCoordinationFlush<T>(
  db: Db,
  companyId: string,
  fn: (
    tx: DbOrTx,
    rawTx: Parameters<Parameters<Db["transaction"]>[0]>[0],
    newlySatisfiedIds: string[],
  ) => Promise<T>,
): Promise<T> {
  const newlySatisfiedIds: string[] = [];
  const result = await db.transaction(async (rawTx) =>
    fn(rawTx as unknown as DbOrTx, rawTx, newlySatisfiedIds),
  );
  await flushCoordinationUnblocksAfterRecordTx({
    db,
    companyId,
    newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
  });
  return result;
}

export function assertBatchKeysAcyclic(items: CreateCoordinatedTasksInput["tasks"]): void {
  const keyToDeps = new Map<string, string[]>();
  for (const item of items) {
    if (!item.key) continue;
    if (keyToDeps.has(item.key)) {
      throw badRequest(`Duplicate task key '${item.key}' in batch`, { code: "duplicate_task_key" });
    }
    keyToDeps.set(item.key, item.blockedByKeys ?? []);
  }
  for (const item of items) {
    for (const depKey of item.blockedByKeys ?? []) {
      if (!keyToDeps.has(depKey)) {
        throw badRequest(`Unknown blockedByKeys reference '${depKey}'`, {
          code: "unknown_blocked_by_key",
        });
      }
    }
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (key: string) => {
    const cur = state.get(key);
    if (cur === "done") return;
    if (cur === "visiting") {
      throw badRequest(`Dependency cycle detected in batch task keys involving '${key}'`, {
        code: "dependency_cycle_detected",
      });
    }
    state.set(key, "visiting");
    for (const dep of keyToDeps.get(key) ?? []) visit(dep);
    state.set(key, "done");
  };
  for (const key of keyToDeps.keys()) visit(key);
}

export function computeTopologicalSccs(
  activeNodeIds: ReadonlySet<string>,
  downstreamById: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  const indexById = new Map<string, number>();
  const lowlinkById = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccsReverseTopo: string[][] = [];
  let nextIndex = 0;
  const strongConnect = (v: string) => {
    indexById.set(v, nextIndex);
    lowlinkById.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of downstreamById.get(v) ?? []) {
      if (!activeNodeIds.has(w)) continue;
      if (!indexById.has(w)) {
        strongConnect(w);
        lowlinkById.set(v, Math.min(lowlinkById.get(v)!, lowlinkById.get(w)!));
      } else if (onStack.has(w)) {
        lowlinkById.set(v, Math.min(lowlinkById.get(v)!, indexById.get(w)!));
      }
    }
    if (lowlinkById.get(v) === indexById.get(v)) {
      const comp: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccsReverseTopo.push(comp);
    }
  };
  for (const id of activeNodeIds) {
    if (!indexById.has(id)) strongConnect(id);
  }
  return sccsReverseTopo.reverse();
}

export async function assertResolvedIssueGraphAcyclicInTx(
  tx: DbOrTx,
  companyId: string,
  proposedEdges: ReadonlyArray<{ blockerId: string; blockedId: string }>,
): Promise<void> {
  if (proposedEdges.length === 0) return;
  for (const edge of proposedEdges) {
    if (edge.blockerId === edge.blockedId) {
      throw badRequest(
        "Dependency cycle detected across resolved tasks (self-dependency after deduplication)",
        { code: "dependency_cycle_detected" },
      );
    }
  }
  const existingEdges = await tx
    .select({ blockerId: issueRelations.issueId, blockedId: issueRelations.relatedIssueId })
    .from(issueRelations)
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));

  const blockersByBlocked = new Map<string, Set<string>>();
  const addEdge = (blockerId: string, blockedId: string) => {
    let set = blockersByBlocked.get(blockedId);
    if (!set) {
      set = new Set<string>();
      blockersByBlocked.set(blockedId, set);
    }
    set.add(blockerId);
  };
  for (const e of existingEdges) addEdge(e.blockerId, e.blockedId);
  for (const e of proposedEdges) addEdge(e.blockerId, e.blockedId);

  const state = new Map<string, "visiting" | "done">();
  const visit = (issueId: string) => {
    const cur = state.get(issueId);
    if (cur === "done") return;
    if (cur === "visiting") {
      throw badRequest("Dependency cycle detected across resolved tasks", {
        code: "dependency_cycle_detected",
      });
    }
    state.set(issueId, "visiting");
    for (const blockerId of blockersByBlocked.get(issueId) ?? []) visit(blockerId);
    state.set(issueId, "done");
  };
  const candidateRoots = new Set<string>();
  for (const e of proposedEdges) {
    candidateRoots.add(e.blockedId);
    candidateRoots.add(e.blockerId);
  }
  for (const issueId of candidateRoots) visit(issueId);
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
