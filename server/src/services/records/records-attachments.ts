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
  type CompanyRecordDetail,
  type RecordHydratedAttachment,
  type UploadRecordAttachmentResponse,
} from "@paperclipai/shared";
import { badRequest, forbidden, unprocessable } from "../../errors.js";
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

export function mapHydratedRecordAttachment(params: {
  id: string;
  asset: Pick<
    AssetSelectRow,
    "id" | "originalFilename" | "contentType" | "byteSize" | "createdAt"
  >;
  columnId: string | null;
  createdAt?: Date;
}): RecordHydratedAttachment {
  const { id, asset, columnId } = params;
  return {
    id,
    assetId: asset.id,
    columnId,
    filename: asset.originalFilename || asset.id,
    contentType: asset.contentType,
    byteSize: asset.byteSize,
    mediaKind: classifyRecordAttachmentMediaKind(asset.contentType),
    contentPath: `/api/assets/${asset.id}/content`,
    createdAt: (params.createdAt ?? asset.createdAt).toISOString(),
  };
}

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
  const attachmentsByRecordId = new Map<
    string,
    Record<string, RecordHydratedAttachment[]>
  >();
  const allAttachmentsByRecordId = new Map<string, RecordHydratedAttachment[]>();

  for (const row of recordRows) {
    attachmentsByRecordId.set(row.id, {});
    allAttachmentsByRecordId.set(row.id, []);
  }

  if (recordRows.length === 0) {
    return { attachmentsByRecordId, allAttachmentsByRecordId };
  }

  const recordIds = recordRows.map((r) => r.id);
  const fileCols = activeColumns.filter((c) => c.kind === "files");

  const boundRows = await tx
    .select({
      attachment: recordAttachments,
      asset: assets,
    })
    .from(recordAttachments)
    .innerJoin(
      assets,
      and(eq(assets.id, recordAttachments.assetId), eq(assets.companyId, companyId)),
    )
    .where(
      and(
        eq(recordAttachments.companyId, companyId),
        inArray(recordAttachments.recordId, recordIds),
      ),
    )
    .orderBy(asc(recordAttachments.position), asc(recordAttachments.createdAt));

  const assetById = new Map<string, AssetSelectRow>();
  const bindingByRecordColAsset = new Map<string, typeof recordAttachments.$inferSelect>();

  for (const { attachment, asset } of boundRows) {
    assetById.set(asset.id, asset);
    const key = `${attachment.recordId}:${attachment.columnId ?? "__doc__"}:${asset.id}`;
    bindingByRecordColAsset.set(key, attachment);
  }

  // Also load any asset UUIDs referenced in `values[filesCol.id]` that don't yet have a preloaded asset row
  const missingAssetIds = new Set<string>();
  for (const row of recordRows) {
    const rawVals = row.values ?? {};
    for (const col of fileCols) {
      const raw = rawVals[col.id];
      const ids = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : typeof raw === "string" && raw
          ? [raw]
          : [];
      for (const id of ids) {
        if (isUuid(id) && !assetById.has(id)) {
          missingAssetIds.add(id);
        }
      }
    }
  }

  if (missingAssetIds.size > 0) {
    const extraAssets = await tx
      .select()
      .from(assets)
      .where(
        and(
          eq(assets.companyId, companyId),
          inArray(assets.id, [...missingAssetIds]),
        ),
      );
    for (const extra of extraAssets) {
      assetById.set(extra.id, extra);
    }
  }

  for (const row of recordRows) {
    const byCol = attachmentsByRecordId.get(row.id)!;
    const allForRec = allAttachmentsByRecordId.get(row.id)!;
    const seenInAll = new Set<string>();
    const rawVals = row.values ?? {};

    for (const col of fileCols) {
      const raw = rawVals[col.id];
      const orderedIds = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : typeof raw === "string" && raw
          ? [raw]
          : [];
      const items: RecordHydratedAttachment[] = [];
      for (const assetId of orderedIds) {
        const asset = assetById.get(assetId);
        if (!asset) continue;
        const binding = bindingByRecordColAsset.get(`${row.id}:${col.id}:${asset.id}`);
        const mapped = mapHydratedRecordAttachment({
          id: binding?.id ?? asset.id,
          asset,
          columnId: col.id,
          createdAt: binding?.createdAt ?? asset.createdAt,
        });
        items.push(mapped);
        const dedupeKey = `${col.id}:${asset.id}`;
        if (!seenInAll.has(dedupeKey)) {
          seenInAll.add(dedupeKey);
          allForRec.push(mapped);
        }
      }
      byCol[col.id] = items;
    }

    // Append inline document/page attachments (`columnId === null`)
    for (const { attachment, asset } of boundRows) {
      if (attachment.recordId !== row.id || attachment.columnId !== null) continue;
      const dedupeKey = `__doc__:${asset.id}`;
      if (seenInAll.has(dedupeKey)) continue;
      seenInAll.add(dedupeKey);
      allForRec.push(
        mapHydratedRecordAttachment({
          id: attachment.id,
          asset,
          columnId: null,
          createdAt: attachment.createdAt,
        }),
      );
    }
  }

  return { attachmentsByRecordId, allAttachmentsByRecordId };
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
        ids.map((assetId, position) => ({
          companyId,
          databaseId: database.id,
          recordId,
          columnId: col.id,
          assetId,
          position,
          createdByUserId: actor?.userId ?? null,
          createdByAgentId: actor?.agentId ?? null,
          createdAt: now,
        })),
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
  expectedGeneration?: number;
  actor?: RecordServiceActor;
}): Promise<UploadRecordAttachmentResponse> {
  const { db, companyId, recordId, assetRow, columnRef, expectedGeneration, actor } =
    params;

  const newlySatisfiedIds: string[] = [];
  const res = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { forUpdate: true },
    );
    const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);
    await assertDatabasePermission(tx, databaseRow, actor, "update", permissionRows);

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
      const [insertedBinding] = await tx
        .insert(recordAttachments)
        .values({
          companyId,
          databaseId: databaseRow.id,
          recordId: recordRow.id,
          columnId: null,
          assetId: assetRow.id,
          position: 0,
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
        nextIds.map((id, idx) => ({
          companyId,
          databaseId: databaseRow.id,
          recordId: recordRow.id,
          columnId: col.id,
          assetId: id,
          position: idx,
          createdByUserId: actor?.userId ?? null,
          createdByAgentId: actor?.agentId ?? null,
          createdAt: now,
        })),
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
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { forUpdate: true },
    );
    const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);
    await assertDatabasePermission(tx, databaseRow, actor, "update", permissionRows);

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
