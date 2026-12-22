import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import {
  assets,
  recordAttachments,
  recordDatabasePermissions,
  recordDatabases,
  recordRelations,
  records,
  type CompanyRecordRow,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  classifyRecordAttachmentMediaKind,
  type RecordHydratedAttachment,
  type RecordHydratedRelationItem,
  type RecordPermissionAction,
} from "@paperclipai/shared";
import {
  evaluateEffectivePermissions,
  isUuid,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import { LOW_TRUST_QUARANTINED_BODY } from "../source-trust.js";
import { shouldRedactQuarantinedRecordForActor } from "./trust-policy.js";

type AssetSelectRow = typeof assets.$inferSelect;
type RunBounded = <T>(task: () => Promise<T>) => Promise<T>;
const runImmediate: RunBounded = (task) => task();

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

export async function loadBatchHydratedRelations(params: {
  tx: DbOrTx;
  companyId: string;
  recordRows: readonly Pick<CompanyRecordRow, "id" | "databaseId">[];
  rawColsByDbId: ReadonlyMap<string, readonly RecordColumnRow[]>;
  effectivePermsByDbId?: ReadonlyMap<string, Record<RecordPermissionAction, boolean>>;
  actor?: RecordServiceActor;
  runBounded?: RunBounded;
}): Promise<Map<string, Record<string, RecordHydratedRelationItem[]>>> {
  const {
    tx,
    companyId,
    recordRows,
    rawColsByDbId,
    effectivePermsByDbId = new Map(),
    actor,
    runBounded = runImmediate,
  } = params;
  const result = new Map<string, Record<string, RecordHydratedRelationItem[]>>();
  const recordDbIdByRecordId = new Map<string, string>();
  const relationColsByDbId = new Map<string, RecordColumnRow[]>();
  const forwardColIds = new Set<string>();
  const forwardColDbById = new Map<string, string>();
  const reverseByCanonicalAndDb = new Map<string, RecordColumnRow[]>();
  const reverseCanonicalIds = new Set<string>();

  for (const row of recordRows) {
    result.set(row.id, {});
    recordDbIdByRecordId.set(row.id, row.databaseId);
    if (!relationColsByDbId.has(row.databaseId)) {
      const dbRelCols = (rawColsByDbId.get(row.databaseId) ?? []).filter(
        (col) => col.kind === "relation",
      );
      relationColsByDbId.set(row.databaseId, dbRelCols);
      for (const col of dbRelCols) {
        if (col.isCanonicalEdgeOwner) {
          forwardColIds.add(col.id);
          forwardColDbById.set(col.id, row.databaseId);
        } else if (col.pairedColumnId) {
          reverseCanonicalIds.add(col.pairedColumnId);
          const key = `${col.pairedColumnId}:${row.databaseId}`;
          const list = reverseByCanonicalAndDb.get(key) ?? [];
          list.push(col);
          reverseByCanonicalAndDb.set(key, list);
        }
      }
    }
  }

  const recordIds = recordRows.map((row) => row.id);
  if (recordIds.length === 0 || (forwardColIds.size === 0 && reverseCanonicalIds.size === 0)) {
    for (const row of recordRows) {
      const byCol = result.get(row.id)!;
      for (const col of relationColsByDbId.get(row.databaseId) ?? []) {
        byCol[col.id] ??= [];
      }
    }
    return result;
  }

  const [forwardRows, reverseRows] = await Promise.all([
    forwardColIds.size > 0
      ? runBounded(() =>
          tx
            .select({
              canonicalColumnId: recordRelations.canonicalColumnId,
              fromRecordId: recordRelations.fromRecordId,
              toRecordId: records.id,
              toRecordKey: records.recordKey,
              toTitle: records.title,
              toSourceTrust: records.sourceTrust,
              toDatabaseId: records.databaseId,
              toDatabasePath: recordDatabases.path,
              toDatabaseAccessMode: recordDatabases.accessMode,
              toDatabaseCreatedByUserId: recordDatabases.createdByUserId,
            })
            .from(recordRelations)
            .innerJoin(
              records,
              and(eq(records.id, recordRelations.toRecordId), isNull(records.archivedAt)),
            )
            .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
            .where(
              and(
                eq(recordRelations.companyId, companyId),
                inArray(recordRelations.canonicalColumnId, [...forwardColIds]),
                inArray(recordRelations.fromRecordId, recordIds),
              ),
            )
            .orderBy(asc(recordRelations.fromPosition), asc(recordRelations.createdAt)),
        )
      : Promise.resolve([]),
    reverseCanonicalIds.size > 0
      ? runBounded(() =>
          tx
            .select({
              canonicalColumnId: recordRelations.canonicalColumnId,
              toRecordId: recordRelations.toRecordId,
              fromRecordId: records.id,
              fromRecordKey: records.recordKey,
              fromTitle: records.title,
              fromSourceTrust: records.sourceTrust,
              fromDatabaseId: records.databaseId,
              fromDatabasePath: recordDatabases.path,
              fromDatabaseAccessMode: recordDatabases.accessMode,
              fromDatabaseCreatedByUserId: recordDatabases.createdByUserId,
            })
            .from(recordRelations)
            .innerJoin(
              records,
              and(eq(records.id, recordRelations.fromRecordId), isNull(records.archivedAt)),
            )
            .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
            .where(
              and(
                eq(recordRelations.companyId, companyId),
                inArray(recordRelations.canonicalColumnId, [...reverseCanonicalIds]),
                inArray(recordRelations.toRecordId, recordIds),
              ),
            )
            .orderBy(asc(recordRelations.toPosition), asc(recordRelations.createdAt)),
        )
      : Promise.resolve([]),
  ]);

  interface RawEdgeTarget {
    sourceRecordId: string;
    columnIds: string[];
    targetId: string;
    targetRecordKey: string | null;
    targetTitle: string;
    targetSourceTrust: CompanyRecordRow["sourceTrust"];
    targetDatabaseId: string;
    targetDatabasePath: string;
    targetDatabaseAccessMode: RecordDatabaseRow["accessMode"];
    targetDatabaseCreatedByUserId: string | null;
  }

  const rawTargets: RawEdgeTarget[] = [];
  for (const row of forwardRows) {
    const sourceDbId = recordDbIdByRecordId.get(row.fromRecordId);
    if (!sourceDbId || forwardColDbById.get(row.canonicalColumnId) !== sourceDbId) continue;
    rawTargets.push({
      sourceRecordId: row.fromRecordId,
      columnIds: [row.canonicalColumnId],
      targetId: row.toRecordId,
      targetRecordKey: row.toRecordKey ?? null,
      targetTitle: row.toTitle,
      targetSourceTrust: row.toSourceTrust ?? null,
      targetDatabaseId: row.toDatabaseId,
      targetDatabasePath: row.toDatabasePath,
      targetDatabaseAccessMode: row.toDatabaseAccessMode,
      targetDatabaseCreatedByUserId: row.toDatabaseCreatedByUserId ?? null,
    });
  }

  for (const row of reverseRows) {
    const sourceDbId = recordDbIdByRecordId.get(row.toRecordId);
    if (!sourceDbId) continue;
    const mappedCols = reverseByCanonicalAndDb.get(`${row.canonicalColumnId}:${sourceDbId}`) ?? [];
    if (mappedCols.length === 0) continue;
    rawTargets.push({
      sourceRecordId: row.toRecordId,
      columnIds: mappedCols.map((col) => col.id),
      targetId: row.fromRecordId,
      targetRecordKey: row.fromRecordKey ?? null,
      targetTitle: row.fromTitle,
      targetSourceTrust: row.fromSourceTrust ?? null,
      targetDatabaseId: row.fromDatabaseId,
      targetDatabasePath: row.fromDatabasePath,
      targetDatabaseAccessMode: row.fromDatabaseAccessMode,
      targetDatabaseCreatedByUserId: row.fromDatabaseCreatedByUserId ?? null,
    });
  }

  const unreadableDbIds = new Set<string>();
  if (actor && rawTargets.length > 0) {
    const unknownTargetDbs = new Map<
      string,
      { accessMode: RecordDatabaseRow["accessMode"]; createdByUserId: string | null }
    >();
    for (const edge of rawTargets) {
      const known = effectivePermsByDbId.get(edge.targetDatabaseId);
      if (known) {
        if (!known.read) unreadableDbIds.add(edge.targetDatabaseId);
        continue;
      }
      unknownTargetDbs.set(edge.targetDatabaseId, {
        accessMode: edge.targetDatabaseAccessMode,
        createdByUserId: edge.targetDatabaseCreatedByUserId,
      });
    }

    if (unknownTargetDbs.size > 0) {
      const targetDbIds = [...unknownTargetDbs.keys()];
      const permRows = await runBounded(() =>
        tx
          .select()
          .from(recordDatabasePermissions)
          .where(
            and(
              eq(recordDatabasePermissions.companyId, companyId),
              inArray(recordDatabasePermissions.databaseId, targetDbIds),
            ),
          ),
      );
      const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
      for (const permRow of permRows) {
        const list = permsByDbId.get(permRow.databaseId) ?? [];
        list.push(permRow);
        permsByDbId.set(permRow.databaseId, list);
      }
      for (const [dbId, dbMeta] of unknownTargetDbs.entries()) {
        const canRead = evaluateEffectivePermissions(actor, dbMeta, permsByDbId.get(dbId) ?? []).read;
        if (!canRead) unreadableDbIds.add(dbId);
      }
    }
  }

  for (const edge of rawTargets) {
    const byCol = result.get(edge.sourceRecordId);
    if (!byCol) continue;
    const isRedacted = unreadableDbIds.has(edge.targetDatabaseId);
    const item: RecordHydratedRelationItem = isRedacted
      ? {
          id: edge.targetId,
          recordKey: null,
          title: "Private record",
          databaseId: edge.targetDatabaseId,
          redacted: true,
        }
      : (() => {
          const isTargetQuarantined = shouldRedactQuarantinedRecordForActor(
            edge.targetSourceTrust,
            actor,
          );
          return {
            id: edge.targetId,
            recordKey: isTargetQuarantined ? null : edge.targetRecordKey,
            title: isTargetQuarantined ? LOW_TRUST_QUARANTINED_BODY : edge.targetTitle,
            databaseId: edge.targetDatabaseId,
            databasePath: edge.targetDatabasePath,
          };
        })();
    for (const colId of edge.columnIds) {
      const list = byCol[colId] ?? [];
      list.push(item);
      byCol[colId] = list;
    }
  }

  for (const row of recordRows) {
    const byCol = result.get(row.id)!;
    for (const col of relationColsByDbId.get(row.databaseId) ?? []) {
      byCol[col.id] ??= [];
    }
  }

  return result;
}

export async function loadBatchHydratedAttachments(params: {
  tx: DbOrTx;
  companyId: string;
  recordRows: readonly Pick<CompanyRecordRow, "id" | "databaseId" | "values">[];
  rawColsByDbId: ReadonlyMap<string, readonly RecordColumnRow[]>;
  runBounded?: RunBounded;
}): Promise<{
  attachmentsByRecordId: Map<string, Record<string, RecordHydratedAttachment[]>>;
  allAttachmentsByRecordId: Map<string, RecordHydratedAttachment[]>;
}> {
  const { tx, companyId, recordRows, rawColsByDbId, runBounded = runImmediate } = params;
  const attachmentsByRecordId = new Map<string, Record<string, RecordHydratedAttachment[]>>();
  const allAttachmentsByRecordId = new Map<string, RecordHydratedAttachment[]>();

  for (const row of recordRows) {
    attachmentsByRecordId.set(row.id, {});
    allAttachmentsByRecordId.set(row.id, []);
  }

  if (recordRows.length === 0) {
    return { attachmentsByRecordId, allAttachmentsByRecordId };
  }

  const recordIds = recordRows.map((row) => row.id);
  const boundRows = await runBounded(() =>
    tx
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
      .orderBy(asc(recordAttachments.position), asc(recordAttachments.createdAt)),
  );

  const assetById = new Map<string, AssetSelectRow>();
  const bindingByRecordColAsset = new Map<string, typeof recordAttachments.$inferSelect>();
  const docBoundRowsByRecordId = new Map<
    string,
    Array<{ attachment: typeof recordAttachments.$inferSelect; asset: AssetSelectRow }>
  >();

  for (const entry of boundRows) {
    const { attachment, asset } = entry;
    assetById.set(asset.id, asset);
    const key = `${attachment.recordId}:${attachment.columnId ?? "__doc__"}:${asset.id}`;
    bindingByRecordColAsset.set(key, attachment);
    if (attachment.columnId === null) {
      const list = docBoundRowsByRecordId.get(attachment.recordId) ?? [];
      list.push(entry);
      docBoundRowsByRecordId.set(attachment.recordId, list);
    }
  }

  const fileColsByDbId = new Map<string, RecordColumnRow[]>();
  const missingAssetIds = new Set<string>();
  for (const row of recordRows) {
    let fileCols = fileColsByDbId.get(row.databaseId);
    if (!fileCols) {
      fileCols = (rawColsByDbId.get(row.databaseId) ?? []).filter((col) => col.kind === "files");
      fileColsByDbId.set(row.databaseId, fileCols);
    }
    const rawVals = row.values ?? {};
    for (const col of fileCols) {
      const raw = rawVals[col.id];
      const ids = Array.isArray(raw)
        ? raw.filter((value): value is string => typeof value === "string")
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
    const extraAssets = await runBounded(() =>
      tx
        .select()
        .from(assets)
        .where(and(eq(assets.companyId, companyId), inArray(assets.id, [...missingAssetIds]))),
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
    const fileCols = fileColsByDbId.get(row.databaseId) ?? [];

    for (const col of fileCols) {
      const raw = rawVals[col.id];
      const orderedIds = Array.isArray(raw)
        ? raw.filter((value): value is string => typeof value === "string")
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

    for (const { attachment, asset } of docBoundRowsByRecordId.get(row.id) ?? []) {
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
