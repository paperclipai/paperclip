import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  issues,
  recordDatabasePermissions,
  type Db,
  type RecordDatabasePermissionRow,
} from "@paperclipai/db";
import type {
  CompanyRecordDetail,
  CreateCompanyRecordInput,
  CreateRecordColumnInput,
  CreateRecordDatabaseInput,
  CreateRecordViewInput,
  GetRecordDatabaseQueryInput,
  IssueLinkedRecordSummary,
  LinkRecordIssueInput,
  ListCompanyRecordsQueryInput,
  ListRecordDatabasesQueryInput,
  ModifyRecordRelationsInput,
  PutRecordDatabasePermissionsInput,
  PutRecordDocumentBodyInput,
  QueryCompanyRecordsInput,
  RenameRecordDatabaseFolderInput,
  UpdateCompanyRecordInput,
  UpdateRecordColumnInput,
  UpdateRecordDatabaseInput,
  UpdateRecordViewInput,
  UpsertCompanyRecordInput,
} from "@paperclipai/shared";
import { notFound } from "../errors.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  evaluateEffectivePermissions,
  getPermissionsForDatabase,
  isUuid,
  putPermissionsForDatabase,
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  resolveRecordServiceActor,
  type DbOrTx,
  type RecordServiceActor,
} from "./records/common.js";
import {
  createViewForDatabase,
  deleteViewForDatabase,
  listViewsForDatabase,
  updateViewForDatabase,
} from "./records/columns.js";
import {
  addColumnToDatabase,
  createDatabase,
  getDatabase,
  listDatabases,
  renameFolder,
  resolveDatabaseOrThrow,
  updateColumnOnDatabase,
  updateDatabase,
} from "./records/databases.js";
import {
  createRecord,
  findRecordWithDatabaseByIdOrThrow,
  getRecordByDatabaseRef,
  getRecordById,
  putRecordDocumentBody,
  updateRecord,
  upsertRecord,
} from "./records/records-crud.js";
import {
  linkIssueToRecordInTx,
  listLinkedRecordsForIssueInTx,
  unlinkIssueFromRecordInTx,
} from "./records/records-hydrate.js";
import { listRecords, queryRecords } from "./records/records-query.js";
import { modifyRecordRelationsInTx } from "./records/records-relations.js";
import {
  assertCanUploadToRecord,
  attachUploadedAssetToRecord,
  removeAttachmentFromRecord,
} from "./records/records-attachments.js";

export {
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  resolveRecordServiceActor,
  evaluateEffectivePermissions,
  type RecordServiceActor,
};

export function recordsService(db: Db) {
  return {
    // Databases & Lazy Folders
    listDatabases: (
      companyId: string,
      query: ListRecordDatabasesQueryInput,
      actor?: RecordServiceActor,
    ) => listDatabases(db, companyId, query, actor),

    createDatabase: (
      companyId: string,
      input: CreateRecordDatabaseInput,
      actor?: RecordServiceActor,
    ) => createDatabase(db, companyId, input, actor),

    getDatabase: (
      companyId: string,
      dbRef: string,
      query?: Partial<GetRecordDatabaseQueryInput>,
      actor?: RecordServiceActor,
    ) => getDatabase(db, companyId, dbRef, query, actor),

    updateDatabase: (
      companyId: string,
      dbRef: string,
      input: UpdateRecordDatabaseInput,
      actor?: RecordServiceActor,
    ) => updateDatabase(db, companyId, dbRef, input, actor),

    renameFolder: (
      companyId: string,
      input: RenameRecordDatabaseFolderInput,
      actor?: RecordServiceActor,
    ) => renameFolder(db, companyId, input, actor),

    // Live Schema Evolution & Bidirectional Relations
    addColumn: (
      companyId: string,
      dbRef: string,
      input: CreateRecordColumnInput,
      actor?: RecordServiceActor,
    ) => addColumnToDatabase(db, companyId, dbRef, input, actor),

    updateColumn: (
      companyId: string,
      dbRef: string,
      colRef: string,
      input: UpdateRecordColumnInput,
      actor?: RecordServiceActor,
    ) => updateColumnOnDatabase(db, companyId, dbRef, colRef, input, actor),

    // Views
    listViews: async (companyId: string, dbRef: string, actor?: RecordServiceActor) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return listViewsForDatabase(db, database, actor);
    },

    createView: async (
      companyId: string,
      dbRef: string,
      input: CreateRecordViewInput,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return createViewForDatabase(db, database, input, actor);
    },

    updateView: async (
      companyId: string,
      dbRef: string,
      viewId: string,
      input: UpdateRecordViewInput,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return updateViewForDatabase(db, database, viewId, input, actor);
    },

    deleteView: async (
      companyId: string,
      dbRef: string,
      viewId: string,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return deleteViewForDatabase(db, database, viewId, actor);
    },

    // Permissions
    getPermissions: async (companyId: string, dbRef: string, actor?: RecordServiceActor) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return getPermissionsForDatabase(db, database, actor);
    },

    putPermissions: async (
      companyId: string,
      dbRef: string,
      input: PutRecordDatabasePermissionsInput,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return putPermissionsForDatabase(db, database, input, actor);
    },

    assertPermission: async (
      companyId: string,
      dbRef: string,
      actor: RecordServiceActor | undefined,
      action: import("@paperclipai/shared").RecordPermissionAction,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return assertDatabasePermission(db, database, actor, action);
    },

    // Records, Query, Upsert, Document Body
    listRecords: (
      companyId: string,
      dbRef: string,
      query: ListCompanyRecordsQueryInput,
      actor?: RecordServiceActor,
    ) => listRecords(db, companyId, dbRef, query, actor),

    queryRecords: (
      companyId: string,
      dbRef: string,
      input: QueryCompanyRecordsInput,
      actor?: RecordServiceActor,
    ) => queryRecords(db, companyId, dbRef, input, actor),

    createRecord: (
      companyId: string,
      dbRef: string,
      input: CreateCompanyRecordInput,
      actor?: RecordServiceActor,
    ) => createRecord(db, companyId, dbRef, input, actor),

    upsertRecord: (
      companyId: string,
      dbRef: string,
      input: UpsertCompanyRecordInput,
      actor?: RecordServiceActor,
    ) => upsertRecord(db, companyId, dbRef, input, actor),

    getRecordByDatabaseRef: (
      companyId: string,
      dbRef: string,
      recordRef: string,
      actor?: RecordServiceActor,
    ) => getRecordByDatabaseRef(db, companyId, dbRef, recordRef, actor),

    getRecordById: (companyId: string, recordId: string, actor?: RecordServiceActor) =>
      getRecordById(db, companyId, recordId, actor),

    updateRecord: (
      companyId: string,
      recordId: string,
      input: UpdateCompanyRecordInput,
      actor?: RecordServiceActor,
    ) => updateRecord(db, companyId, recordId, input, actor),

    putRecordDocumentBody: (
      companyId: string,
      recordId: string,
      input: PutRecordDocumentBodyInput,
      actor?: RecordServiceActor,
    ) => putRecordDocumentBody(db, companyId, recordId, input, actor),

    assertCanUploadToRecord: (params: {
      companyId: string;
      recordId: string;
      contentType: string;
      columnRef?: string | null;
      expectedGeneration?: number;
      actor?: RecordServiceActor;
    }) => assertCanUploadToRecord({ db, ...params }),

    attachAssetToRecord: (params: {
      companyId: string;
      recordId: string;
      assetRow: Parameters<typeof attachUploadedAssetToRecord>[0]["assetRow"];
      columnRef?: string | null;
      expectedGeneration?: number;
      actor?: RecordServiceActor;
    }) => attachUploadedAssetToRecord({ db, ...params }),

    removeAttachmentFromRecord: (params: {
      companyId: string;
      recordId: string;
      assetId: string;
      columnRef?: string | null;
      expectedGeneration?: number;
      actor?: RecordServiceActor;
    }) => removeAttachmentFromRecord({ db, ...params }),

    // Bidirectional Relations & Issue Links
    addRecordRelations: (
      companyId: string,
      recordId: string,
      input: ModifyRecordRelationsInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> =>
      db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
        );
        return modifyRecordRelationsInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          input,
          action: "add",
          actor,
        });
      }),

    removeRecordRelations: (
      companyId: string,
      recordId: string,
      input: ModifyRecordRelationsInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> =>
      db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
        );
        return modifyRecordRelationsInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          input,
          action: "remove",
          actor,
        });
      }),

    linkRecordIssue: (
      companyId: string,
      recordId: string,
      input: LinkRecordIssueInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> =>
      db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
        );
        return linkIssueToRecordInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          input,
          actor,
        });
      }),

    unlinkRecordIssue: (
      companyId: string,
      recordId: string,
      issueIdOrIdentifier: string,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> =>
      db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
        );
        return unlinkIssueFromRecordInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          issueRef: issueIdOrIdentifier,
          actor,
        });
      }),

    resolveIssueForRecordsLookup: async (
      issueIdOrIdentifier: string,
      candidateCompanyIds?: readonly string[] | null,
    ): Promise<{ id: string; companyId: string; identifier: string | null } | null> => {
      const decoded = decodeRefParam(issueIdOrIdentifier);
      if (!decoded) return null;

      if (isUuid(decoded)) {
        const [found] = await db
          .select({
            id: issues.id,
            companyId: issues.companyId,
            identifier: issues.identifier,
          })
          .from(issues)
          .where(and(eq(issues.id, decoded), isNull(issues.hiddenAt)))
          .limit(1);
        return found ?? null;
      }

      if (candidateCompanyIds && candidateCompanyIds.length === 0) {
        return null;
      }

      const conditions = [
        sql`upper(${issues.identifier}) = ${decoded.toUpperCase()}`,
        isNull(issues.hiddenAt),
        ...(candidateCompanyIds ? [inArray(issues.companyId, [...candidateCompanyIds])] : []),
      ];
      const [found] = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
        })
        .from(issues)
        .where(and(...conditions))
        .limit(1);
      return found ?? null;
    },

    listRecordsForIssue: async (
      companyId: string,
      issueId: string,
      actor?: RecordServiceActor,
    ): Promise<{ records: IssueLinkedRecordSummary[] }> => {
      let permByDbId: Map<string, RecordDatabasePermissionRow[]> | undefined;
      if (actor) {
        permByDbId = new Map();
        const permRows = await db
          .select()
          .from(recordDatabasePermissions)
          .where(eq(recordDatabasePermissions.companyId, companyId));
        for (const row of permRows) {
          const list = permByDbId.get(row.databaseId) ?? [];
          list.push(row);
          permByDbId.set(row.databaseId, list);
        }
      }

      return listLinkedRecordsForIssueInTx({
        tx: db,
        companyId,
        issueId,
        actor,
        permissionRowsByDbId: permByDbId,
      });
    },
  };
}
