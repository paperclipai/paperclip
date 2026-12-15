import { and, eq } from "drizzle-orm";
import {
  documents,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type { CanonicalRecordView, CreateCoordinatedTasksInput } from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import type { IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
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
  wakeTasksUnblockedByRequirements,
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
