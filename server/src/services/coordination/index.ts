import type { CompanyRecordRow, Db, RecordColumnRow, RecordDatabaseRow } from "@paperclipai/db";
import type { IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import type { DbOrTx } from "../records/common.js";
import {
  buildCanonicalRecordViewFromParts,
  loadCanonicalRecordViewInTx,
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

  await assertRecordMutationAllowedByRequirementsInTx({
    tx,
    companyId,
    recordId: recordRow.id,
    beforeView: null,
    afterView,
    activeColumns,
  });

  const depRes = await reconcileDependentsForEntityInTx({
    tx,
    companyId,
    recordId: recordRow.id,
    databaseId: database.id,
  });

  await bufferMatchingRecordEventTriggersInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: recordRow.id,
    eventType: "created",
    beforeView: null,
    afterView,
  });

  return depRes;
}

export async function onRecordPatchedInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path">;
  beforeRow: CompanyRecordRow;
  beforeDocMeta?: { latestBody: string; latestRevisionNumber: number } | null;
  afterRow: CompanyRecordRow;
  activeColumns: readonly RecordColumnRow[];
}): Promise<{ newlySatisfiedRecordRequirementIds: string[] }> {
  const { tx, companyId, database, beforeRow, beforeDocMeta, afterRow, activeColumns } = params;
  const beforeView = buildCanonicalRecordViewFromParts({
    recordRow: beforeRow,
    databasePath: database.path,
    activeColumns,
    documentMeta: beforeDocMeta ?? null,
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

  if (afterRow.archivedAt === null) {
    await applyDatabaseAutoAttachRulesInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: afterRow.id,
      canonicalView: afterView,
    });

    await assertRecordMutationAllowedByRequirementsInTx({
      tx,
      companyId,
      recordId: afterRow.id,
      beforeView,
      afterView,
      activeColumns,
    });
  }

  const depRes = await reconcileDependentsForEntityInTx({
    tx,
    companyId,
    recordId: afterRow.id,
    databaseId: database.id,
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
    afterView,
  });

  return depRes;
}

export async function flushCoordinationUnblocksAfterRecordTx(params: {
  db: Db;
  companyId: string;
  newlySatisfiedRecordRequirementIds: readonly string[];
  heartbeat?: IssueAssignmentWakeupDeps;
  checkIssueReady: (issueId: string) => Promise<boolean>;
}): Promise<void> {
  if (params.newlySatisfiedRecordRequirementIds.length === 0) return;
  await wakeTasksUnblockedByRequirements({
    db: params.db,
    companyId: params.companyId,
    satisfiedRecordRequirementIds: params.newlySatisfiedRecordRequirementIds,
    heartbeat: params.heartbeat,
    checkIssueReady: params.checkIssueReady,
  });
}
