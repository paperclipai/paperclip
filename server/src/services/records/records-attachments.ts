import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import {
  assets,
  recordAttachments,
  recordDatabasePermissions,
  recordDatabases,
  records,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  classifyRecordAttachmentMediaKind,
  normalizeRecordAttachmentMetadata,
  type CompanyRecordDetail,
  type RecordAttachmentMetadata,
  type RecordHydratedAttachment,
  type UploadRecordAttachmentResponse,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound, unprocessable } from "../../errors.js";
import { canActorReadAssetContent } from "../asset-content-access.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  evaluateEffectivePermissions,
  isUuid,
  loadDatabasePermissionRows,
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import { findRecordWithDatabaseByIdOrThrow } from "./records-crud.js";
import {
  loadBatchHydratedAttachments,
  mapHydratedRecordAttachment,
} from "./records-batch-hydrate-loaders.js";
import {
  hydrateCompanyRecordDetailInTx,
  loadActiveColumnsForDatabase,
} from "./records-hydrate.js";
import {
  flushCoordinationUnblocksAfterRecordTx,
  onRecordPatchedInTx,
} from "../coordination/index.js";
import { appendRecordChangeInTx } from "./records-history.js";

type AssetSelectRow = typeof assets.$inferSelect;

function assetNamespace(objectKey: string): string {
  const parts = objectKey.split("/");
  return (parts[1] === "assets" ? parts[2] : parts[1]) ?? "";
}

export { mapHydratedRecordAttachment };

export async function loadHydratedAttachmentsForRecordsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordRows: readonly Pick<CompanyRecordRow, "id" | "values">[];
  activeColumns: readonly RecordColumnRow[];
}): Promise<{
  attachmentsByRecordId: Map<string, Record<string, RecordHydratedAttachment[]>>;
  allAttachmentsByRecordId: Map<string, RecordHydratedAttachment[]>;
}> {
  const { tx, companyId, recordRows, activeColumns } = params;
  const databaseId = activeColumns[0]?.databaseId ?? "";
  return loadBatchHydratedAttachments({
    tx,
    companyId,
    recordRows: recordRows.map((row) => ({ id: row.id, databaseId, values: row.values })),
    rawColsByDbId: new Map([[databaseId, activeColumns]]),
  });
}

function validateAcceptConstraint(
  col: Pick<RecordColumnRow, "id" | "key" | "name" | "config">,
  asset: Pick<AssetSelectRow, "contentType">,
  fieldPath: string,
) {
  const accept = col.config?.accept ?? "all";
  if (accept === "all") return;
  const kind = classifyRecordAttachmentMediaKind(asset.contentType);
  if (
    (accept === "images" && kind !== "image") ||
    (accept === "videos" && kind !== "video") ||
    (accept === "documents" && kind !== "document")
  ) {
    throw new RecordPropertiesValidationError([
      {
        path: fieldPath,
        columnKey: col.key,
        columnId: col.id,
        code: "invalid_type",
        message: `Column "${col.name}" (${col.key}) only accepts ${accept}`,
      },
    ]);
  }
}

export async function validateAndSyncRecordFileColumnsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  recordId: string;
  activeColumns: readonly RecordColumnRow[];
  touchedValues: Readonly<Record<string, unknown>>;
  finalValues: Readonly<Record<string, unknown>>;
  clearedColumnIds?: readonly string[];
  actor?: RecordServiceActor;
}): Promise<void> {
  const {
    tx,
    companyId,
    database,
    recordId,
    activeColumns,
    touchedValues,
    finalValues,
    clearedColumnIds = [],
    actor,
  } = params;

  const fileCols = activeColumns.filter((c) => c.kind === "files");
  if (fileCols.length === 0) return;

  const clearedSet = new Set(clearedColumnIds);
  const modifiedCols = fileCols.filter(
    (col) =>
      Object.prototype.hasOwnProperty.call(touchedValues, col.id) ||
      clearedSet.has(col.id),
  );
  if (modifiedCols.length === 0) return;

  const referencedIds = new Set<string>();
  for (const col of modifiedCols) {
    const raw = finalValues[col.id];
    const list = Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === "string")
      : [];
    for (const id of list) {
      referencedIds.add(id);
    }
  }

  const assetById = new Map<string, AssetSelectRow>();
  if (referencedIds.size > 0) {
    const foundAssets = await tx
      .select()
      .from(assets)
      .where(
        and(eq(assets.companyId, companyId), inArray(assets.id, [...referencedIds])),
      );
    for (const a of foundAssets) {
      assetById.set(a.id, a);
    }

    // Prevent cross-boundary exfiltration of private record-database or private runner/case assets
    if (actor) {
      const existingRecBindings = await tx
        .select({
          assetId: recordAttachments.assetId,
          database: recordDatabases,
        })
        .from(recordAttachments)
        .innerJoin(recordDatabases, eq(recordDatabases.id, recordAttachments.databaseId))
        .where(
          and(
            eq(recordAttachments.companyId, companyId),
            inArray(recordAttachments.assetId, [...referencedIds]),
          ),
        );

      const boundDbIds = [
        ...new Set(existingRecBindings.map((b) => b.database.id)),
      ];
      const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
      if (boundDbIds.length > 0) {
        const permRows = await tx
          .select()
          .from(recordDatabasePermissions)
          .where(
            and(
              eq(recordDatabasePermissions.companyId, companyId),
              inArray(recordDatabasePermissions.databaseId, boundDbIds),
            ),
          );
        for (const p of permRows) {
          const list = permsByDbId.get(p.databaseId) ?? [];
          list.push(p);
          permsByDbId.set(p.databaseId, list);
        }
      }

      const bindingsByAsset = new Map<string, RecordDatabaseRow[]>();
      for (const b of existingRecBindings) {
        const list = bindingsByAsset.get(b.assetId) ?? [];
        list.push(b.database);
        bindingsByAsset.set(b.assetId, list);
      }

      const authActor = toAuthorizationActorForRecords(actor, companyId);
      for (const asset of foundAssets) {
        const ns = assetNamespace(asset.objectKey);
        if (ns === "runner-api" || ns === "cases") {
          throw forbidden(`Asset "${asset.id}" cannot be linked to a record`);
        }
        const boundDbs = bindingsByAsset.get(asset.id) ?? [];
        if (boundDbs.length > 0) {
          const canReadAny = boundDbs.some(
            (dbRow) =>
              evaluateEffectivePermissions(
                actor,
                dbRow,
                permsByDbId.get(dbRow.id) ?? [],
              ).read,
          );
          if (!canReadAny) {
            throw forbidden(`Permission denied for asset "${asset.id}"`);
          }
        } else if (ns === "records") {
          const isCreator =
            (actor.userId && asset.createdByUserId === actor.userId) ||
            (actor.agentId && asset.createdByAgentId === actor.agentId) ||
            Boolean(actor.isLocalImplicit) ||
            Boolean(actor.isInstanceAdmin);
          if (!isCreator) {
            throw forbidden(`Permission denied for asset "${asset.id}"`);
          }
        }
        if (!(await canActorReadAssetContent(tx as Db, authActor, asset))) {
          throw forbidden(`Permission denied for asset "${asset.id}"`);
        }
      }
    }
  }

  const existingRows = await tx
    .select({
      id: recordAttachments.id,
      columnId: recordAttachments.columnId,
      assetId: recordAttachments.assetId,
      metadata: recordAttachments.metadata,
      createdByUserId: recordAttachments.createdByUserId,
      createdByAgentId: recordAttachments.createdByAgentId,
      createdAt: recordAttachments.createdAt,
    })
    .from(recordAttachments)
    .where(
      and(
        eq(recordAttachments.companyId, companyId),
        eq(recordAttachments.recordId, recordId),
        inArray(
          recordAttachments.columnId,
          modifiedCols.map((c) => c.id),
        ),
      ),
    );
  const existingByColAndAsset = new Map<string, (typeof existingRows)[number]>();
  for (const existingRow of existingRows) {
    if (!existingRow.columnId) continue;
    existingByColAndAsset.set(`${existingRow.columnId}:${existingRow.assetId}`, existingRow);
  }

  const now = new Date();
  for (const col of modifiedCols) {
    const raw = finalValues[col.id];
    const ids = Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === "string")
      : [];

    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      const asset = assetById.get(id);
      if (!asset) {
        throw new RecordPropertiesValidationError([
          {
            path: `properties.${col.key}[${i}]`,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Asset "${id}" does not belong to this company`,
          },
        ]);
      }
      validateAcceptConstraint(col, asset, `properties.${col.key}[${i}]`);
    }

    await tx
      .delete(recordAttachments)
      .where(
        and(
          eq(recordAttachments.companyId, companyId),
          eq(recordAttachments.recordId, recordId),
          eq(recordAttachments.columnId, col.id),
        ),
      );

    if (ids.length > 0) {
      await tx.insert(recordAttachments).values(
        ids.map((assetId, position) => {
          const prev = existingByColAndAsset.get(`${col.id}:${assetId}`);
          return {
            ...(prev ? { id: prev.id } : {}),
            companyId,
            databaseId: database.id,
            recordId,
            columnId: col.id,
            assetId,
            position,
            metadata: prev ? normalizeRecordAttachmentMetadata(prev.metadata) : {},
            createdByUserId: prev ? prev.createdByUserId : (actor?.userId ?? null),
            createdByAgentId: prev ? prev.createdByAgentId : (actor?.agentId ?? null),
            createdAt: prev ? prev.createdAt : now,
          };
        }),
      );
    }
  }
}

export async function assertCanUploadToRecord(params: {
  db: Db;
  companyId: string;
  recordId: string;
  contentType: string;
  columnRef?: string | null;
  expectedGeneration?: number;
  actor?: RecordServiceActor;
}): Promise<void> {
  const {
    db,
    companyId,
    recordId,
    contentType,
    columnRef,
    expectedGeneration,
    actor,
  } = params;
  const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
    db,
    companyId,
    recordId,
  );
  await assertDatabasePermission(db, databaseRow, actor, "update");

  const activeColumns = await loadActiveColumnsForDatabase(
    db,
    companyId,
    databaseRow.id,
  );

  if (
    expectedGeneration !== undefined &&
    recordRow.generation !== expectedGeneration
  ) {
    const currentDetail = await hydrateCompanyRecordDetailInTx({
      tx: db,
      companyId,
      database: databaseRow,
      recordRow,
      activeColumns,
      actor,
    });
    throw new RecordGenerationConflictError(currentDetail);
  }

  const trimmedColRef = columnRef ? decodeRefParam(columnRef).trim() : "";
  if (!trimmedColRef) return;

  const col = activeColumns.find(
    (c) =>
      (isUuid(trimmedColRef) && c.id === trimmedColRef) ||
      c.key === trimmedColRef.toLowerCase(),
  );
  if (!col) {
    throw badRequest(
      `Unknown active column "${trimmedColRef}" in database "${databaseRow.path}"`,
    );
  }
  if (col.kind !== "files") {
    throw unprocessable(
      `Column "${col.name}" (${col.key}) has kind "${col.kind}"; only "files" columns accept file uploads`,
    );
  }
  validateAcceptConstraint(col, { contentType }, `properties.${col.key}`);
}

export async function attachUploadedAssetToRecord(params: {
  db: Db;
  companyId: string;
  recordId: string;
  assetRow: AssetSelectRow;
  columnRef?: string | null;
  metadata?: RecordAttachmentMetadata;
  expectedGeneration?: number;
  actor?: RecordServiceActor;
}): Promise<UploadRecordAttachmentResponse> {
  const { db, companyId, recordId, assetRow, columnRef, metadata, expectedGeneration, actor } =
    params;
  const normalizedMetadata =
    metadata !== undefined ? normalizeRecordAttachmentMetadata(metadata) : undefined;

  const newlySatisfiedIds: string[] = [];
  const res = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const prelim = await findRecordWithDatabaseByIdOrThrow(tx, companyId, recordId);
    await assertDatabasePermission(tx, prelim.databaseRow, actor, "update");
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { forUpdate: true },
    );
    const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);

    const activeColumns = await loadActiveColumnsForDatabase(
      tx,
      companyId,
      databaseRow.id,
    );

    if (
      expectedGeneration !== undefined &&
      recordRow.generation !== expectedGeneration
    ) {
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }

    const now = new Date();
    const trimmedColRef = columnRef ? decodeRefParam(columnRef).trim() : "";

    if (!trimmedColRef) {
      // Inline Markdown page attachment (`columnId = null`)
      const inlineMetadata = normalizedMetadata ?? {};
      const [insertedBinding] = await tx
        .insert(recordAttachments)
        .values({
          companyId,
          databaseId: databaseRow.id,
          recordId: recordRow.id,
          columnId: null,
          assetId: assetRow.id,
          position: 0,
          metadata: inlineMetadata,
          createdByUserId: actor?.userId ?? null,
          createdByAgentId: actor?.agentId ?? null,
          createdAt: now,
        })
        .returning();

      const [updatedInlineRow] = await tx
        .update(records)
        .set({
          generation: recordRow.generation + 1,
          updatedByUserId: actor?.userId ?? null,
          updatedByAgentId: actor?.agentId ?? null,
          updatedAt: now,
        })
        .where(
          and(
            eq(records.id, recordRow.id),
            eq(records.generation, recordRow.generation),
          ),
        )
        .returning();

      if (!updatedInlineRow) {
        const [freshRow] = await tx
          .select()
          .from(records)
          .where(eq(records.id, recordRow.id))
          .limit(1);
        const currentDetail = await hydrateCompanyRecordDetailInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow: freshRow ?? recordRow,
          activeColumns,
          actor,
        });
        throw new RecordGenerationConflictError(currentDetail);
      }

      await appendRecordChangeInTx({
        tx,
        companyId,
        databaseId: databaseRow.id,
        recordId: updatedInlineRow.id,
        generation: updatedInlineRow.generation,
        eventKind: "attachments_changed",
        changes: [
          {
            field: "attachments",
            colId: null,
            colKey: null,
            colName: null,
            added: [
              {
                assetId: assetRow.id,
                filename: assetRow.originalFilename ?? "attachment",
                ...(Object.keys(inlineMetadata).length > 0 ? { metadata: inlineMetadata } : {}),
              },
            ],
            removed: [],
          },
        ],
        actor,
        createdAt: now,
      });

      const inlineCoord = await onRecordPatchedInTx({
        tx,
        companyId,
        database: databaseRow,
        beforeRow: recordRow,
        afterRow: updatedInlineRow,
        activeColumns,
        afterDocMeta: "unchanged",
      });
      newlySatisfiedIds.push(...inlineCoord.newlySatisfiedRecordRequirementIds);

      const detail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow: updatedInlineRow,
        activeColumns,
        actor,
        permissionRows,
      });

      return {
        attachment: mapHydratedRecordAttachment({
          id: insertedBinding!.id,
          asset: assetRow,
          columnId: null,
          metadata: insertedBinding!.metadata,
          createdAt: insertedBinding!.createdAt,
        }),
        record: detail,
      };
    }

    const col = activeColumns.find(
      (c) =>
        (isUuid(trimmedColRef) && c.id === trimmedColRef) ||
        c.key === trimmedColRef.toLowerCase(),
    );
    if (!col) {
      throw badRequest(
        `Unknown active column "${trimmedColRef}" in database "${databaseRow.path}"`,
      );
    }
    if (col.kind !== "files") {
      throw unprocessable(
        `Column "${col.name}" (${col.key}) has kind "${col.kind}"; only "files" columns accept file uploads`,
      );
    }

    validateAcceptConstraint(col, assetRow, `properties.${col.key}`);

    const prevValues = recordRow.values ?? {};
    const prevRaw = prevValues[col.id];
    const prevIds = Array.isArray(prevRaw)
      ? prevRaw.filter((v): v is string => typeof v === "string")
      : typeof prevRaw === "string" && prevRaw
        ? [prevRaw]
        : [];

    const nextIds =
      col.config?.multiple === false
        ? [assetRow.id]
        : prevIds.includes(assetRow.id)
          ? prevIds
          : [...prevIds, assetRow.id];

    const existingColumnAttachments = await tx
      .select({
        id: recordAttachments.id,
        assetId: recordAttachments.assetId,
        metadata: recordAttachments.metadata,
        createdByUserId: recordAttachments.createdByUserId,
        createdByAgentId: recordAttachments.createdByAgentId,
        createdAt: recordAttachments.createdAt,
      })
      .from(recordAttachments)
      .where(
        and(
          eq(recordAttachments.companyId, companyId),
          eq(recordAttachments.recordId, recordRow.id),
          eq(recordAttachments.columnId, col.id),
        ),
      );
    const existingByAssetId = new Map<string, (typeof existingColumnAttachments)[number]>();
    for (const row of existingColumnAttachments) {
      existingByAssetId.set(row.assetId, row);
    }

    await tx
      .delete(recordAttachments)
      .where(
        and(
          eq(recordAttachments.companyId, companyId),
          eq(recordAttachments.recordId, recordRow.id),
          eq(recordAttachments.columnId, col.id),
        ),
      );

    const insertedBindings = await tx
      .insert(recordAttachments)
      .values(
        nextIds.map((id, idx) => {
          const prev = existingByAssetId.get(id);
          const prevMeta = prev ? normalizeRecordAttachmentMetadata(prev.metadata) : {};
          return {
            ...(prev ? { id: prev.id } : {}),
            companyId,
            databaseId: databaseRow.id,
            recordId: recordRow.id,
            columnId: col.id,
            assetId: id,
            position: idx,
            metadata:
              id === assetRow.id
                ? (normalizedMetadata ?? prevMeta)
                : prevMeta,
            createdByUserId: prev ? prev.createdByUserId : (actor?.userId ?? null),
            createdByAgentId: prev ? prev.createdByAgentId : (actor?.agentId ?? null),
            createdAt: prev ? prev.createdAt : now,
          };
        }),
      )
      .returning();

    const [updatedRow] = await tx
      .update(records)
      .set({
        values: {
          ...prevValues,
          [col.id]: nextIds,
        },
        generation: recordRow.generation + 1,
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        updatedAt: now,
      })
      .where(
        and(
          eq(records.id, recordRow.id),
          eq(records.generation, recordRow.generation),
        ),
      )
      .returning();

    if (!updatedRow) {
      const [freshRow] = await tx
        .select()
        .from(records)
        .where(eq(records.id, recordRow.id))
        .limit(1);
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow: freshRow ?? recordRow,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }

    const matchedBinding =
      insertedBindings.find((b) => b.assetId === assetRow.id) ??
      insertedBindings[insertedBindings.length - 1]!;

    const matchedMetadata = normalizeRecordAttachmentMetadata(matchedBinding.metadata);

    await appendRecordChangeInTx({
      tx,
      companyId,
      databaseId: databaseRow.id,
      recordId: updatedRow.id,
      generation: updatedRow.generation,
      eventKind: "attachments_changed",
      changes: [
        {
          field: "attachments",
          colId: col.id,
          colKey: col.key,
          colName: col.name,
          added: [
            {
              assetId: assetRow.id,
              filename: assetRow.originalFilename ?? "attachment",
              ...(Object.keys(matchedMetadata).length > 0 ? { metadata: matchedMetadata } : {}),
            },
          ],
          removed: [],
        },
      ],
      actor,
      createdAt: now,
    });

    const colCoord = await onRecordPatchedInTx({
      tx,
      companyId,
      database: databaseRow,
      beforeRow: recordRow,
      afterRow: updatedRow,
      activeColumns,
      afterDocMeta: "unchanged",
    });
    newlySatisfiedIds.push(...colCoord.newlySatisfiedRecordRequirementIds);

    const detail = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database: databaseRow,
      recordRow: updatedRow,
      activeColumns,
      actor,
      permissionRows,
    });

    return {
      attachment: mapHydratedRecordAttachment({
        id: matchedBinding.id,
        asset: assetRow,
        columnId: col.id,
        metadata: matchedMetadata,
        createdAt: matchedBinding.createdAt,
      }),
      record: detail,
    };
  });
  await flushCoordinationUnblocksAfterRecordTx({
    db,
    companyId,
    newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
  });
  return res;
}

export async function removeAttachmentFromRecord(params: {
  db: Db;
  companyId: string;
  recordId: string;
  assetId: string;
  columnRef?: string | null;
  expectedGeneration?: number;
  actor?: RecordServiceActor;
}): Promise<CompanyRecordDetail> {
  const { db, companyId, recordId, assetId, columnRef, expectedGeneration, actor } =
    params;

  const newlySatisfiedIds: string[] = [];
  const res = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const prelim = await findRecordWithDatabaseByIdOrThrow(tx, companyId, recordId);
    await assertDatabasePermission(tx, prelim.databaseRow, actor, "update");
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { forUpdate: true },
    );
    const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);

    const activeColumns = await loadActiveColumnsForDatabase(
      tx,
      companyId,
      databaseRow.id,
    );

    if (
      expectedGeneration !== undefined &&
      recordRow.generation !== expectedGeneration
    ) {
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }

    const decodedAssetId = decodeRefParam(assetId).trim().toLowerCase();
    const trimmedColRef = columnRef ? decodeRefParam(columnRef).trim() : "";

    let targetFileCols = activeColumns.filter((c) => c.kind === "files");
    if (trimmedColRef) {
      const matched = activeColumns.find(
        (c) =>
          (isUuid(trimmedColRef) && c.id === trimmedColRef) ||
          c.key === trimmedColRef.toLowerCase(),
      );
      if (!matched || matched.kind !== "files") {
        throw badRequest(`Unknown active "files" column "${trimmedColRef}"`);
      }
      targetFileCols = [matched];
    }

    const nextValues: Record<string, unknown> = { ...(recordRow.values ?? {}) };
    let valuesChanged = false;

    for (const col of targetFileCols) {
      const raw = nextValues[col.id];
      const ids = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : typeof raw === "string" && raw
          ? [raw]
          : [];
      const filtered = ids.filter((id) => id.toLowerCase() !== decodedAssetId);
      if (filtered.length !== ids.length) {
        if (col.required && filtered.length === 0) {
          throw new RecordPropertiesValidationError([
            {
              path: `properties.${col.key}`,
              columnKey: col.key,
              columnId: col.id,
              code: "required",
              message: `Column "${col.name}" (${col.key}) is required and cannot be left empty`,
            },
          ]);
        }
        valuesChanged = true;
        if (filtered.length === 0) {
          delete nextValues[col.id];
        } else {
          nextValues[col.id] = filtered;
        }
      }
      await tx
        .delete(recordAttachments)
        .where(
          and(
            eq(recordAttachments.companyId, companyId),
            eq(recordAttachments.recordId, recordRow.id),
            eq(recordAttachments.columnId, col.id),
            eq(recordAttachments.assetId, decodedAssetId),
          ),
        );
    }

    let inlineRemoved = false;
    if (!trimmedColRef) {
      const deletedInline = await tx
        .delete(recordAttachments)
        .where(
          and(
            eq(recordAttachments.companyId, companyId),
            eq(recordAttachments.recordId, recordRow.id),
            isNull(recordAttachments.columnId),
            eq(recordAttachments.assetId, decodedAssetId),
          ),
        )
        .returning({ id: recordAttachments.id });
      inlineRemoved = deletedInline.length > 0;
    }

    let finalRow = recordRow;
    if (valuesChanged || inlineRemoved) {
      const now = new Date();
      const [saved] = await tx
        .update(records)
        .set({
          values: nextValues,
          generation: recordRow.generation + 1,
          updatedByUserId: actor?.userId ?? null,
          updatedByAgentId: actor?.agentId ?? null,
          updatedAt: now,
        })
        .where(
          and(
            eq(records.id, recordRow.id),
            eq(records.generation, recordRow.generation),
          ),
        )
        .returning();
      if (!saved) {
        const [freshRow] = await tx
          .select()
          .from(records)
          .where(eq(records.id, recordRow.id))
          .limit(1);
        const currentDetail = await hydrateCompanyRecordDetailInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow: freshRow ?? recordRow,
          activeColumns,
          actor,
        });
        throw new RecordGenerationConflictError(currentDetail);
      }
      finalRow = saved;
      const [removedAsset] = await tx
        .select({ originalFilename: assets.originalFilename })
        .from(assets)
        .where(and(eq(assets.companyId, companyId), eq(assets.id, decodedAssetId)))
        .limit(1);
      const removedCol = trimmedColRef ? targetFileCols[0] ?? null : null;
      await appendRecordChangeInTx({
        tx,
        companyId,
        databaseId: databaseRow.id,
        recordId: finalRow.id,
        generation: finalRow.generation,
        eventKind: "attachments_changed",
        changes: [
          {
            field: "attachments",
            colId: removedCol?.id ?? null,
            colKey: removedCol?.key ?? null,
            colName: removedCol?.name ?? null,
            added: [],
            removed: [
              {
                assetId: decodedAssetId,
                filename: removedAsset?.originalFilename ?? "attachment",
              },
            ],
          },
        ],
        actor,
        createdAt: now,
      });
      const removeCoord = await onRecordPatchedInTx({
        tx,
        companyId,
        database: databaseRow,
        beforeRow: recordRow,
        afterRow: finalRow,
        activeColumns,
        afterDocMeta: "unchanged",
      });
      newlySatisfiedIds.push(...removeCoord.newlySatisfiedRecordRequirementIds);
    }

    return hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database: databaseRow,
      recordRow: finalRow,
      activeColumns,
      actor,
      permissionRows,
    });
  });
  await flushCoordinationUnblocksAfterRecordTx({
    db,
    companyId,
    newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
  });
  return res;
}

export { updateAttachmentMetadata } from "./records-attachment-metadata.js";
